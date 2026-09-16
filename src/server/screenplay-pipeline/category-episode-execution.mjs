import { fail } from './contracts.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeCandidateContext, episodeCandidateOutputSchema, jsonSha256 } from './episode-candidate-schema.mjs';
import { readEpisodeExtractionState } from './episode-extraction-state.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { buildEpisodeAssetDirectory } from './episode-asset-directory.mjs';
import { compileEpisodeStructure } from './screenplay-structure-cues.mjs';
import { directoryWithSeries } from './directory-series-context.mjs';
import { assertEpisodeAssociationReferences } from './episode-association-repair.mjs';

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

// Revalidate a persisted semantic repair against the frozen source before
// spending another model attempt after a validator or prompt upgrade.
const recoverPersistedRepair = async ({ entry, state, episode, category, document, directory, snapshot, update }) => {
  if (entry?.status !== 'exhausted' || !entry.repair?.output) return false;
  const sourceIdentity = entry.repair.sourceIdentity;
  if (!sourceIdentity?.threadId || !sourceIdentity?.turnId) return false;
  try {
    const result = await runEpisodeCategoryTurn({
      operationId: state.operationId, document, episode, category, attempt: entry.attempts.length + 1,
      schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION, directoryRevision: directory?.revision ?? null,
      recordAttemptIdentity: async () => {},
      runCategoryTurn: async invocation => {
        const identity = { threadId: `${sourceIdentity.threadId}:deterministic-recovery`, turnId: `${sourceIdentity.turnId}:canonical` };
        await invocation.recordAttemptIdentity(identity);
        return { ...identity, output: structuredClone(entry.repair.output), toolCalls: [] };
      }
    });
    if (category === 'scenes') assertDeclaredScenes({ result, episode, document });
    buildEpisodeAssetDirectory({ episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
      candidates: result.candidates, checkpoints: [result.checkpoint], previousRevision: directory?.revision ?? null }, directory, snapshot);
    await update(episode.episodeIndex, value => {
      const target = value.categories.find(item => item.category === category);
      Object.assign(target, { status: 'succeeded', checkpoint: result.checkpoint, candidates: result.candidates,
        response: { category, threadId: sourceIdentity.threadId, turnId: sourceIdentity.turnId,
          output: structuredClone(entry.repair.output), toolCalls: [] }, instruction: null, repair: null });
      const last = target.attempts.at(-1);
      if (last) Object.assign(last, { status: 'succeeded', failure: null, recoveryKind: 'deterministic_canonicalization' });
      return value;
    });
    return true;
  } catch {
    return false;
  }
};

export const createCategoryEpisodeExecutor = ({ projectRoot, projectId, document, runEpisodeSession,
  authorize, recordInvocationIdentity, snapshot, update }) => async ({ episode, category, directory }) => {
  await authorize();
  let state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
  let entry = state?.categories.find(item => item.category === category);
  const alreadySaved = entry?.status === 'succeeded';
  if (entry?.status === 'exhausted'
    && await recoverPersistedRepair({ entry, state, episode, category, document, directory, snapshot, update })) {
    state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
    entry = state.categories.find(item => item.category === category);
  }
  if (entry?.status === 'exhausted') return { state, alreadySaved };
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
            if (failure.repairPaths?.length && response.output) target.repair = { output: structuredClone(response.output), paths: failure.repairPaths,
              sourceIdentity: { threadId: response.threadId, turnId: response.turnId }, message: failure.message,
              ...(failure.repairKind ? { kind: failure.repairKind } : {}) };
            value.lastFailure = { code: failure.code ?? 'EPISODE_CHILD_FAILED', message: failure.message };
          } else Object.assign(target, { status: 'succeeded', checkpoint: result.checkpoint, candidates: result.candidates,
            response, instruction: null, repair: null });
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
            ...(entry.repair ? { repair: entry.repair } : {}), outputSchema: episodeCandidateOutputSchema({ episodeIndex: episode.episodeIndex,
              category, sourceFingerprint: document.sourceFingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION }) }],
          authorizeDispatch: authorize, recordInvocationIdentity, onChildResult: settle,
          recordRequest: (key, request) => update(episode.episodeIndex, value => {
            value.session.requests ??= {}; value.session.requests[key] = request; return value;
          }) });
        for (const result of response.results ?? []) await settle(result);
        if (!(response.results?.length)) await settle({ error: { code: 'EPISODE_CHILD_MISSING', message: '分类未返回结果' } });
      } catch (error) {
        if (['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_FENCE_RETIRED'].includes(error.code)) throw error;
        if (error.outcomeUnknown) {
          state = await update(episode.episodeIndex, value => {
            value.categories.find(item => item.category === category).status = 'reconciling_outcome';
            value.lastFailure = { code: error.code ?? 'EPISODE_OUTCOME_UNKNOWN', message: error.message }; return value;
          });
          return { state, alreadySaved };
        }
        await settle({ error: { code: error.code ?? 'EPISODE_CHILD_FAILED', message: error.message } });
      }
      state = await readEpisodeExtractionState(projectRoot, episode.episodeIndex, document);
    }
  }
  return { state, alreadySaved };
};
