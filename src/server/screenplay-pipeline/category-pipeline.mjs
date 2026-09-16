import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks, jsonSha256 } from './episode-candidate-schema.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, readEpisodeExtractionStates, writeEpisodeExtractionState, transitionEpisodeAggregateState } from './episode-extraction-state.mjs';
import { readEpisodeCandidateResults, writeEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { buildEpisodeAssetDirectory } from './episode-asset-directory.mjs';
import { readDirectorySeriesSnapshot } from './directory-series-context.mjs';
import { scheduledEpisodeOperationId } from './scheduler-coordinator-support.mjs';
import { createCategoryEpisodeExecutor } from './category-episode-execution.mjs';

export const CATEGORY_PIPELINE_MODE = 'category_lanes_v1';
const projectionCache = new Map();

// Each lane reads only its own prior episode. This prevents faster lanes from
// leaking later revelations into an earlier episode's extraction context.
export function buildCategoryDirectory(states, category, sourceFingerprint, snapshot = null) {
  let directory = null;
  for (const state of states) {
    if (state.episodeIndex !== (directory?.committedEpisodes ?? 0) + 1) break;
    const entry = state.categories.find(item => item.category === category);
    if (entry?.status !== 'succeeded') break;
    directory = buildEpisodeAssetDirectory({ episodeIndex: state.episodeIndex, sourceFingerprint,
      previousRevision: directory?.revision ?? null, candidates: entry.candidates, checkpoints: [entry.checkpoint] }, directory, snapshot);
  }
  return directory;
}

export function categoryPipelineProjection(states, document, snapshot = null) {
  if (!states.some(state => state.executionMode === CATEGORY_PIPELINE_MODE)) return null;
  const ordered = document.episodes.map(episode => states.find(state => state.episodeIndex === episode.episodeIndex)).filter(Boolean);
  return episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION).map(category => {
    const key = jsonSha256([document.sourceFingerprint, snapshot, category,
      ordered.map(state => [state.episodeIndex, state.categories.find(item => item.category === category)?.checkpoint ?? null])]);
    if (!projectionCache.has(key)) {
      projectionCache.set(key, buildCategoryDirectory(ordered, category, document.sourceFingerprint, snapshot));
      if (projectionCache.size > 24) projectionCache.delete(projectionCache.keys().next().value);
    }
    const directory = structuredClone(projectionCache.get(key));
    const nextIndex = (directory?.committedEpisodes ?? 0) + 1;
    const next = states.find(state => state.episodeIndex === nextIndex)?.categories.find(item => item.category === category);
    return { category, completedEpisodes: directory?.committedEpisodes ?? 0, totalEpisodes: document.episodes.length,
      status: next?.status ?? (nextIndex > document.episodes.length ? 'succeeded' : 'pending'),
      failure: next?.attempts.at(-1)?.failure ?? null, directory };
  });
}

export async function runCategoryPipelines({ projectRoot, projectId, document, runEpisodeSession,
  authorize = async () => {}, commit = operation => operation(), recordInvocationIdentity = async () => {}, maybeFault }) {
  const tasks = episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION);
  const snapshot = await readDirectorySeriesSnapshot(projectRoot, document.sourceFingerprint);
  const prior = await readEpisodeExtractionStates(projectRoot, document);
  const resumeHeads = new Map((categoryPipelineProjection(prior, document, snapshot) ?? [])
    .map(progress => [progress.category, progress.directory]));
  let writes = Promise.resolve();
  const serial = operation => {
    const next = writes.then(() => commit(operation));
    writes = next.catch(() => {});
    return next;
  };
  const update = (episodeIndex, operation) => serial(async () => {
    let state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
    state ??= createEpisodeExtractionState({ document, episodeIndex,
      operationId: scheduledEpisodeOperationId(document, episodeIndex) });
    state = operation(state);
    const blocked = state.categories.some(entry => entry.status === 'exhausted');
    const unknown = state.categories.some(entry => entry.status === 'reconciling_outcome');
    transitionEpisodeAggregateState(state, { status: blocked ? 'waiting_retry' : unknown ? 'reconciling_outcome' : 'running' });
    return writeEpisodeExtractionState(projectRoot, state, document);
  });

  // Publication is an ordered program projection, not an extraction barrier.
  // Lane checkpoints keep the actual directory revision they read; receipt
  // checkpoints bind the combined prior directory without rewriting lane data.
  // One frozen, verified head per scheduler admission. New receipts are
  // validated when published; a new admission revalidates the persisted chain.
  let receipts = null, publication = null, publicationRequested = false, publicationError = null;
  const publishAvailable = async () => {
    if (receipts === null) {
      await maybeFault?.('before_directory_chain_validation');
      receipts = await readEpisodeCandidateResults(projectRoot, document);
      for (const receipt of receipts) await serial(async () => {
        const state = await readEpisodeExtractionState(projectRoot, receipt.episodeIndex, document);
        if (state?.status !== 'succeeded' && state?.categories.every(entry => entry.status === 'succeeded')) {
          await writeEpisodeExtractionState(projectRoot, transitionEpisodeAggregateState(state,
            { status: 'succeeded' }), document);
        }
      });
    }
    let directory = receipts.at(-1)?.directory ?? null;
    for (const episode of document.episodes.slice(receipts.length)) {
      const state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
      if (!state || !state.categories.every(entry => entry.status === 'succeeded')) break;
      const checkpoints = state.categories.map(entry => ({ ...entry.checkpoint, directoryRevision: directory?.revision ?? null }));
      const receipt = { status: 'succeeded', operationId: state.operationId, episodeIndex: episode.episodeIndex,
        sourceFingerprint: document.sourceFingerprint, episode, checkpoints,
        candidates: state.categories.flatMap(entry => entry.candidates), previousRevision: directory?.revision ?? null,
        laneCheckpoints: state.categories.map(entry => entry.checkpoint) };
      receipt.directory = buildEpisodeAssetDirectory(receipt, directory, snapshot);
      await maybeFault?.('before_episode_publication');
      // Only the durable writes take the shared queue and run-fence guard.
      // Projection/full-chain validation and a slow publisher cannot monopolize lane writes.
      await serial(() => writeEpisodeCandidateResult(projectRoot, receipt, document));
      directory = receipt.directory;
      await maybeFault?.('after_episode_publication');
      await serial(async () => {
        const current = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
        await writeEpisodeExtractionState(projectRoot, transitionEpisodeAggregateState(current,
          { status: 'succeeded' }), document);
      });
      receipts.push(receipt);
    }
  };
  const publishReady = () => {
    publicationRequested = true;
    if (!publication && !publicationError) publication = (async () => {
      while (publicationRequested) {
        publicationRequested = false;
        await publishAvailable();
      }
    })().catch(error => { publicationError = error; }).finally(() => { publication = null; });
    return publication;
  };

  const runCategoryEpisode = createCategoryEpisodeExecutor({ projectRoot, projectId, document, runEpisodeSession,
    authorize, recordInvocationIdentity, snapshot, update });

  const runLane = async category => {
    let directory = resumeHeads.get(category) ?? null;
    for (const episode of document.episodes.slice(directory?.committedEpisodes ?? 0)) {
      if (publicationError) throw publicationError;
      const { state, alreadySaved } = await runCategoryEpisode({ episode, category, directory });
      if (state.categories.find(item => item.category === category).status !== 'succeeded') return;
      const entry = state.categories.find(item => item.category === category);
      directory = buildEpisodeAssetDirectory({ episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
        candidates: entry.candidates, checkpoints: [entry.checkpoint], previousRevision: directory?.revision ?? null }, directory, snapshot);
      await maybeFault?.('after_category_publication');
      if (!alreadySaved) publishReady();
    }
  };
  // Reconcile saved publication once on resume, not once per historical lane episode.
  await publishReady();
  if (publicationError) throw publicationError;
  const settled = await Promise.allSettled(tasks.map(runLane));
  // No publication task may outlive the scheduler admission (pause/cancel).
  await publication;
  await writes;
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  await publishReady();
  if (publicationError) throw publicationError;
  return categoryPipelineProjection(await readEpisodeExtractionStates(projectRoot, document), document, snapshot);
}
