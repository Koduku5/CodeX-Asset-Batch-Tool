import { fail } from './contracts.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks, episodeCandidateContext, episodeCandidateOutputSchema, jsonSha256 } from './episode-candidate-schema.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, readEpisodeExtractionStates, writeEpisodeExtractionState, transitionEpisodeAggregateState } from './episode-extraction-state.mjs';
import { readEpisodeCandidateResults, writeEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { buildEpisodeAssetDirectory } from './episode-asset-directory.mjs';
import { compileEpisodeStructure } from './screenplay-structure-cues.mjs';
import { readDirectorySeriesSnapshot, directoryWithSeries } from './directory-series-context.mjs';
import { scheduledEpisodeOperationId } from './scheduler-coordinator-support.mjs';
import { assertEpisodeAssociationReferences } from './episode-association-repair.mjs';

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

const assertDeclaredScenes = ({ result, episode, document }) => {
  const missing = compileEpisodeStructure(episode, document.normalizedText).scenes.filter(scene => scene.location
    && !result.candidates.some(candidate => candidate.category === 'scenes'
      && candidate.occurrenceFacts.some(fact => fact.sceneIndex === scene.sceneIndex)
      && ([candidate.entity.name, candidate.proposedName, ...candidate.entity.aliases.map(alias => alias.name)]
        .some(name => name.replace(/【(?:内景|外景)】$/u, '').trim() === scene.location.trim())
        || [...candidate.entity.evidence, ...candidate.keyEvidence, ...candidate.occurrenceFacts]
          .some(fact => fact.sceneIndex === scene.sceneIndex && fact.text.includes(scene.location)))));
  if (missing.length) fail('EPISODE_DECLARED_SCENE_MISSING', `场次标题明确给出场景，但没有本场场景资产记录：${missing.map(scene => `${scene.sceneIndex} ${scene.location}`).join('；')}。请补齐，正文还可能出现其他空间。`);
};

// A semantic repair can be made invalid solely by a validator/prompt upgrade
// after the response was persisted.  Before asking the user to spend another
// model attempt, revalidate the saved repair output against the frozen source.
// This path is deliberately deterministic: it never invents evidence and it
// only promotes an exhausted lane when the normal canonicalization now passes.
const recoverPersistedRepair = async ({ entry, state, episode, category, document, directory, snapshot, update }) => {
  if (entry?.status !== 'exhausted' || !entry.repair?.output) return false;
  const sourceIdentity = entry.repair.sourceIdentity;
  if (!sourceIdentity?.threadId || !sourceIdentity?.turnId) return false;
  try {
    const result = await runEpisodeCategoryTurn({
      operationId: state.operationId,
      document,
      episode,
      category,
      attempt: entry.attempts.length + 1,
      schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION,
      directoryRevision: directory?.revision ?? null,
      recordAttemptIdentity: async () => {},
      runCategoryTurn: async invocation => {
        const identity = {
          threadId: `${sourceIdentity.threadId}:deterministic-recovery`,
          turnId: `${sourceIdentity.turnId}:canonical`
        };
        await invocation.recordAttemptIdentity(identity);
        return { ...identity, output: structuredClone(entry.repair.output), toolCalls: [] };
      }
    });
    if (category === 'scenes') assertDeclaredScenes({ result, episode, document });
    buildEpisodeAssetDirectory({ episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
      candidates: result.candidates, checkpoints: [result.checkpoint], previousRevision: directory?.revision ?? null }, directory, snapshot);
    await update(episode.episodeIndex, value => {
      const target = value.categories.find(item => item.category === category);
      Object.assign(target, {
        status: 'succeeded', checkpoint: result.checkpoint, candidates: result.candidates,
        response: { category, threadId: sourceIdentity.threadId, turnId: sourceIdentity.turnId,
          output: structuredClone(entry.repair.output), toolCalls: [] }, instruction: null, repair: null
      });
      const last = target.attempts.at(-1);
      if (last) {
        last.status = 'succeeded';
        last.failure = null;
        last.recoveryKind = 'deterministic_canonicalization';
      }
      return value;
    });
    return true;
  } catch {
    return false;
  }
};

export async function runCategoryPipelines({ projectRoot, projectId, document, runEpisodeSession,
  authorize = async () => {}, commit = operation => operation(), recordInvocationIdentity = async () => {}, maybeFault }) {
  const tasks = episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION);
  const snapshot = await readDirectorySeriesSnapshot(projectRoot, document.sourceFingerprint);
  const prior = await readEpisodeExtractionStates(projectRoot, document);
  if (prior.some(state => state.executionMode !== CATEGORY_PIPELINE_MODE || state.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION)) {
    fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '旧逐集任务保留原恢复方式，不能混入分类独立流水线');
  }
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
    state ??= { ...createEpisodeExtractionState({ document, episodeIndex,
      operationId: scheduledEpisodeOperationId(document, episodeIndex), schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION }),
      executionMode: CATEGORY_PIPELINE_MODE, reviewPending: false };
    state = operation(state);
    const blocked = state.categories.some(entry => entry.status === 'exhausted');
    const unknown = state.categories.some(entry => entry.status === 'reconciling_outcome');
    transitionEpisodeAggregateState(state, { status: blocked ? 'waiting_user_disposition' : unknown ? 'reconciling_outcome' : 'running',
      mergeReadiness: blocked ? 'waiting_user_disposition' : 'not_ready' });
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
            { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }), document);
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
        directedResults: [], parentReview: { kind: 'program_validation', findings: [], checkpoints,
          inputHash: jsonSha256(checkpoints), finalHash: jsonSha256(checkpoints),
          laneCheckpoints: state.categories.map(entry => entry.checkpoint) } };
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
          { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }), document);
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

  const runLane = async category => {
    let directory = resumeHeads.get(category) ?? null;
    for (const episode of document.episodes.slice(directory?.committedEpisodes ?? 0)) {
      if (publicationError) throw publicationError;
      await authorize();
      let state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
      let entry = state?.categories.find(item => item.category === category);
      const alreadySaved = entry?.status === 'succeeded';
      if (entry?.status === 'exhausted') {
        const recovered = await recoverPersistedRepair({ entry, state, episode, category, document, directory, snapshot, update });
        if (recovered) {
          state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
          entry = state.categories.find(item => item.category === category);
        }
      }
      if (entry?.status === 'exhausted' || ['cancelled', 'failed_confirmed'].includes(state?.status)) return;
      if (entry?.status !== 'succeeded') {
        state = await update(episode.episodeIndex, value => value);
        while (true) {
          entry = state.categories.find(item => item.category === category);
          if (entry.status === 'succeeded' || entry.status === 'exhausted') break;
          const operationId = state.operationId;
          const attempt = entry.executionFailures + 1;
          const handled = new Set();
          const settle = async response => {
            const current = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
            const saved = current.categories.find(item => item.category === category);
            if (saved.status === 'succeeded') return;
            const key = response.threadId && response.turnId ? `${response.threadId}:${response.turnId}` : jsonSha256(response);
            if (handled.has(key)) return;
            handled.add(key);
            const reused = response.threadId && saved.attempts.some(item => item.threadId === response.threadId && item.turnId === response.turnId);
            const validationStartedAt = new Date().toISOString();
            let result, failure;
            try {
              if (reused) fail('EPISODE_CATEGORY_IDENTITY_CONFLICT', '新的分类attempt重复返回旧请求身份');
              if (response.error) throw Object.assign(new Error(response.error.message), response.error);
              result = await runEpisodeCategoryTurn({ operationId, document, episode, category, attempt: saved.attempts.length + 1,
                schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION, directoryRevision: directory?.revision ?? null,
                recordAttemptIdentity: recordInvocationIdentity, runCategoryTurn: async invocation => {
                  await invocation.recordAttemptIdentity(response); return response;
                } });
              if (category === 'scenes') assertDeclaredScenes({ result, episode, document });
              assertEpisodeAssociationReferences(response.output, directoryWithSeries(directory, snapshot, document.sourceFingerprint));
              buildEpisodeAssetDirectory({ episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
                candidates: result.candidates, checkpoints: [result.checkpoint], previousRevision: directory?.revision ?? null }, directory, snapshot);
            } catch (error) { failure = error; }
            const validationCompletedAt = new Date().toISOString();
            state = await update(episode.episodeIndex, value => {
              const target = value.categories.find(item => item.category === category);
              if (failure) {
                target.executionFailures++;
                const configurationFailure = ['unsupported_value', 'INVALID_CODEX_RUNTIME_CONFIG', 'CODEX_RUNTIME_CONFIG_INVALID'].includes(failure.code);
                target.status = configurationFailure || failure.code === 'EPISODE_LOCAL_REPAIR_NEEDS_REVIEW' || target.executionFailures >= target.failureLimit ? 'exhausted' : 'pending';
                target.instruction = failure.message;
                if (failure.repairPaths?.length && response.output) target.repair = {
                  output: structuredClone(response.output), paths: failure.repairPaths,
                  sourceIdentity: { threadId: response.threadId, turnId: response.turnId },
                  message: failure.message, ...(failure.repairKind ? { kind: failure.repairKind } : {})
                };
                value.lastFailure = { code: failure.code ?? 'EPISODE_CHILD_FAILED', message: failure.message };
              } else {
                Object.assign(target, { status: 'succeeded', checkpoint: result.checkpoint, candidates: result.candidates,
                  response, instruction: null, repair: null });
              }
              if (!reused && response.threadId && response.turnId) target.attempts.push({ attempt: target.attempts.length + 1,
                threadId: response.threadId, turnId: response.turnId, status: failure ? 'failed' : 'succeeded',
                validation: { startedAt: validationStartedAt, completedAt: validationCompletedAt,
                  durationMs: Date.parse(validationCompletedAt) - Date.parse(validationStartedAt),
                  kind: response.repairReceipt ? 'local_repair' : 'extraction' },
                failure: failure ? { kind: 'boundary', code: failure.code ?? 'EPISODE_CHILD_FAILED', message: failure.message,
                  action: target.status === 'exhausted' ? 'retry_exhausted' : 'retry_new_thread' } : null });
              return value;
            });
          };
          try {
            await authorize();
            const response = await runEpisodeSession({ phase: 'extract', projectId, operationId, episodeIndex: episode.episodeIndex,
              sourceFingerprint: document.sourceFingerprint, directory: directoryWithSeries(directory, snapshot, document.sourceFingerprint),
              episode: { ...episodeCandidateContext({ episode, normalizedText: document.normalizedText }), structure: compileEpisodeStructure(episode, document.normalizedText) },
              session: state.session, tasks: [{ category, execute: true, attempt, instruction: entry.instruction,
                ...(entry.repair ? { repair: entry.repair } : {}),
                outputSchema: episodeCandidateOutputSchema({ episodeIndex: episode.episodeIndex, category,
                  sourceFingerprint: document.sourceFingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION }) }],
              retainedResults: [], authorizeDispatch: authorize, recordInvocationIdentity, onChildResult: settle,
              recordRequest: (key, request) => update(episode.episodeIndex, value => {
                value.session.requests ??= {}; value.session.requests[key] = request; return value;
              }) });
            for (const result of response.results ?? []) await settle(result);
            if (response.parentError || !(response.results?.length)) {
              await settle({ error: response.parentError ?? { code: 'EPISODE_CHILD_MISSING', message: '分类未返回结果' } });
            }
          } catch (error) {
            if (['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_FENCE_RETIRED'].includes(error.code)) throw error;
            if (error.outcomeUnknown) {
              await update(episode.episodeIndex, value => {
                value.categories.find(item => item.category === category).status = 'reconciling_outcome';
                value.lastFailure = { code: error.code ?? 'EPISODE_OUTCOME_UNKNOWN', message: error.message }; return value;
              });
              return;
            }
            await settle({ error: { code: error.code ?? 'EPISODE_CHILD_FAILED', message: error.message } });
          }
          state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
        }
        if (state.categories.find(item => item.category === category).status !== 'succeeded') return;
      }
      entry = state.categories.find(item => item.category === category);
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
