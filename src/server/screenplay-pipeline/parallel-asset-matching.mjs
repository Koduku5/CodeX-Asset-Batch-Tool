import { BUNDLED_SCREENPLAY_PROMPT_ROOT, readScreenplayAgentPrompt } from './agent-prompt-resource.mjs';
import { readEvidenceContext } from './key-evidence.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { independentNarrativeEvents } from './episode-narrative.mjs';
import { buildRelatedMatchTasks } from './matching-case-plan.mjs';
import { buildAssociationDirectory, coveragePages, planResolutionRequests, compileResolutionPacket,
  estimateResolutionRequest, RESOLUTION_REQUEST_TARGET_BYTES, compactCoverageInput } from './resolution-plan.mjs';
import { resolutionOutputSchema, validateResolutionResult } from './resolution-contracts.mjs';
import { reconcileResolutionFamilies, runResolutionRequests } from './resolution-requests.mjs';
import { compactMatchingInput, compactCoverageWireInput } from './matching-input.mjs';
import { recordCoverageResults, unresolvedCoverage, applyCoverageObligations, queryProof } from './resolution-coverage.mjs';

export { buildRelatedMatchTasks } from './matching-case-plan.mjs';
export { parallelMatchSchema, validateMatch } from './matching-validation.mjs';

const edgeKey = edge => JSON.stringify([edge.leftCandidateId, edge.rightCandidateId].sort());
const stop = (code, message) => { throw Object.assign(new Error(message), { code, retriesExhausted: true, outcomeUnknown: false }); };
const unique = values => [...new Set(values)];
const needsCoverageSource = result => result.status === 'needs_context' && (result.requestedContexts.length > 0
  || result.candidateRepairRequests.length > 0 || result.retrievalRequests.length > 0);

// Prompt/model changes invalidate answers, not immutable source already loaded
// in this run. Retain its semantic work, pruning only owners no longer present.
const retainedSourceMaterial = (previous, candidates, narrativeEvents, snapshot) => {
  const ids = new Set(candidates.map(candidate => candidate.candidateId));
  const eventIds = new Set(narrativeEvents.map(event => event.eventId));
  const queryIds = new Set([...ids, ...eventIds]);
  const directoryIds = new Set([...ids, ...(snapshot?.entities ?? []).map(entity => `history:${entity.entityId}`)]);
  const owned = (value, allowed) => Object.fromEntries(Object.entries(value ?? {}).filter(([id]) => allowed.has(id)));
  const keepOwners = item => ({ ...item, candidateIds: item.candidateIds.filter(id => ids.has(id)) });
  return { contexts: owned(previous?.contexts, ids), eventContexts: owned(previous?.eventContexts, eventIds),
    edges: (previous?.edges ?? []).filter(edge => directoryIds.has(edge.leftCandidateId) && directoryIds.has(edge.rightCandidateId)),
    clueDispositions: Object.fromEntries(Object.entries(previous?.clueDispositions ?? {})
      .map(([id, item]) => [id, keepOwners(item)]).filter(([, item]) => item.candidateIds.length)),
    queryWaves: owned(previous?.queryWaves, queryIds),
    enhancedIds: (previous?.enhancedIds ?? []).filter(id => ids.has(id)),
    searchPhrasesByCandidate: owned(previous?.searchPhrasesByCandidate, queryIds),
    unavailableSources: (previous?.unavailableSources ?? []).map(keepOwners).filter(item => item.candidateIds.length) };
};

export async function runParallelAssetMatching({ invocation, runTurn, control = {}, snapshot = null,
  document = null, maximumConcurrentTasks = 12, readCheckpoint = async () => null,
  writeCheckpoint = async () => {}, prompt = null, coveragePrompt = null, runtimeConfig = null,
  readHistoricalContext = null, repairCandidates = null }) {
  invocation = { ...invocation, episodeCandidateResults: structuredClone(invocation.episodeCandidateResults) };
  // Even callers without a disk store must use the same in-run result/receipt ledger.
  const memory = new Map();
  const read = async key => memory.has(key) ? structuredClone(memory.get(key)) : readCheckpoint(key);
  const write = async (key, value) => { await writeCheckpoint(key, value); memory.set(key, structuredClone(value)); };
  prompt ??= await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'entity_visual_merge' });
  coveragePrompt ??= await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'association_coverage' });
  let candidates = invocation.episodeCandidateResults.flatMap(result => result.candidates);
  let byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  let narrativeEvents = independentNarrativeEvents(invocation.episodeCandidateResults);
  const sceneIds = document?.episodes.flatMap(episode => episode.scenes.map(scene => `${episode.episodeIndex}:${scene.sceneIndex}`)) ?? [];
  const binding = { inputFingerprint: invocation.inputFingerprint, rules: invocation.rules };
  const modelConfig = runtimeConfig ? { model: runtimeConfig.model ?? null, reasoningEffort: runtimeConfig.reasoningEffort ?? null } : null;
  const basisFor = () => jsonSha256({ protocol: 'evidence-scoped-resolution-v5', source: invocation.sourceFingerprint,
    candidates, narrativeEvents, rules: invocation.rules, prompt, coveragePrompt, modelConfig, snapshot });
  let basis = basisFor();
  const stateKey = `${jsonSha256({ protocol: 'retrieval-run-v1', source: invocation.sourceFingerprint, runId: invocation.runFence?.runId ?? null })}-stage`;
  const priorState = await read(stateKey);
  if (priorState && priorState.protocolVersion !== 3) {
    stop('MATCHING_STAGE_STATE_INVALID', '消解记录不属于当前开发协议，请使用新的分析运行');
  }
  const suppliedCandidateHash = jsonSha256(invocation.episodeCandidateResults);
  if (priorState?.revisedCandidateResults && (priorState.candidateBases ?? []).includes(suppliedCandidateHash)) {
    invocation.episodeCandidateResults = structuredClone(priorState.revisedCandidateResults);
    candidates = invocation.episodeCandidateResults.flatMap(result => result.candidates);
    byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
    narrativeEvents = independentNarrativeEvents(invocation.episodeCandidateResults);
    basis = basisFor();
  }
  // A published episode revision may precede the matching checkpoint. Resume
  // its original durable operation before considering any changed input basis.
  let state = priorState?.basis === basis || priorState?.pendingExpansion ? priorState : { protocolVersion: 3, basis, wave: priorState?.wave ?? 0,
    ...retainedSourceMaterial(priorState, candidates, narrativeEvents, snapshot),
    failureFamilyIds: priorState?.failureFamilyIds ?? {},
    ...(priorState?.revisedCandidateResults ? { revisedCandidateResults: priorState.revisedCandidateResults,
      candidateBases: priorState.candidateBases } : {}),
    focusIds: candidates.map(candidate => candidate.candidateId), coverage: {}, metrics: {
      candidateCount: candidates.length, taskCount: 0, requestCount: 0, inputBytes: 0, maximumRequestBytes: 0,
      contextReads: 0, semanticWaves: priorState?.wave ?? 0, estimateMethod: 'UTF-8 serialized working input plus 300 bytes per candidate output',
      sourcePresentations: {} } };
  if ((!state.pendingExpansion && state.basis !== basis) || state.protocolVersion !== 3 || state.wave < 0 || state.wave > 2) {
    stop('MATCHING_STAGE_STATE_INVALID', '消解快照或语义轮次记录无效');
  }
  let writingState = Promise.resolve();
  const saveState = () => {
    writingState = writingState.then(() => write(stateKey, structuredClone(state)));
    return writingState;
  };
  const finishExpansion = async () => {
    const expansion = state.pendingExpansion;
    if (!expansion) return;
    if (expansion.wave !== state.wave + 1 || expansion.wave > 2) stop('MATCHING_STAGE_STATE_INVALID', '补证扣轮记录无效');
    invocation.episodeCandidateResults = structuredClone(expansion.episodeCandidateResults);
    state.candidateBases ??= [jsonSha256(invocation.episodeCandidateResults)];
    const affected = new Set(expansion.affectedIds);
    for (let position = expansion.nextRepair; position < expansion.repairs.length; position++) {
      if (!repairCandidates) stop('MATCHING_REPAIR_UNAVAILABLE', '候选需要局部返工，但提取修订入口尚不可用');
      const repaired = await repairCandidates({ ...expansion.repairs[position], episodeCandidateResults: invocation.episodeCandidateResults });
      invocation.episodeCandidateResults = structuredClone(repaired.episodeCandidateResults);
      const superseded = new Set(repaired.supersededCandidateIds ?? []);
      for (const id of superseded) { delete expansion.contexts[id]; delete state.coverage[id]; }
      // Keep the old component in the invalidation frontier before deleting edges.
      for (const group of expansion.oldGroups) if (group.some(id => superseded.has(id))) group.forEach(id => affected.add(id));
      expansion.edges = expansion.edges.filter(edge => !superseded.has(edge.leftCandidateId) && !superseded.has(edge.rightCandidateId));
      state.clueDispositions = Object.fromEntries(Object.entries(state.clueDispositions ?? {})
        .map(([id, item]) => [id, { ...item, candidateIds: item.candidateIds.filter(candidateId => !superseded.has(candidateId)) }])
        .filter(([, item]) => item.candidateIds.length));
      state.failureFamilyIds = { ...(state.failureFamilyIds ?? {}), ...(repaired.lineageByCandidateId ?? {}) };
      for (const id of repaired.changedCandidateIds ?? repaired.episodeCandidateResults.flatMap(result => result.candidates.map(item => item.candidateId))) affected.add(id);
      state.eventCoverage = {};
      state.revisedCandidateResults = structuredClone(invocation.episodeCandidateResults);
      state.candidateBases = unique([...state.candidateBases, jsonSha256(invocation.episodeCandidateResults)]);
      expansion.episodeCandidateResults = structuredClone(invocation.episodeCandidateResults);
      expansion.affectedIds = [...affected];
      expansion.nextRepair = position + 1;
      await saveState();
    }
    candidates = invocation.episodeCandidateResults.flatMap(result => result.candidates);
    byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
    narrativeEvents = independentNarrativeEvents(invocation.episodeCandidateResults);
    basis = basisFor();
    const groups = [...expansion.oldGroups,
      ...buildRelatedMatchTasks(candidates, snapshot, narrativeEvents, expansion.edges).map(group => group.members.map(member => member.candidateId))];
    let count;
    do {
      count = affected.size;
      for (const group of groups) if (group.some(id => affected.has(id))) group.forEach(id => affected.add(id));
    } while (affected.size !== count);
    const queryWaves = { ...(state.queryWaves ?? {}) };
    for (const id of affected) queryWaves[id] = expansion.wave;
    // Re-run every registered query locally when source/index material changes,
    // including zero-hit queries. Unaffected windows keep their previous size
    // and unchanged task proofs reuse their exact saved answers.
    state = { ...state, ...retainedSourceMaterial({ ...state, contexts: expansion.contexts,
      eventContexts: expansion.eventContexts, edges: expansion.edges, queryWaves }, candidates, narrativeEvents, snapshot),
      basis, wave: expansion.wave,
      focusIds: candidates.map(candidate => candidate.candidateId), eventCoverage: {}, pendingExpansion: null };
    state.metrics.semanticWaves = state.wave;
    await saveState();
  };
  await finishExpansion();
  const familyKeys = (kind, members) => unique(members.flatMap(member =>
    (member.failureFamilyIds ?? state.failureFamilyIds?.[member.candidateId] ?? [member.candidateId]).map(candidateId => jsonSha256({ protocol: 2, kind,
      source: invocation.sourceFingerprint, candidateId }))));
  await reconcileResolutionFamilies({ familyKeys: ['coverage', 'resolution'].flatMap(kind => [
    ...familyKeys(kind, candidates), ...narrativeEvents.map(event =>
      jsonSha256({ protocol: 2, kind, source: invocation.sourceFingerprint, eventId: event.eventId }))]),
    readCheckpoint: read, writeCheckpoint: write, validateResult: validateResolutionResult });
  if (state.completed && state.decisions?.every(decision => decision.validation)) {
    if (state.snapshotId !== jsonSha256({ basis, edges: state.edges, contexts: state.contexts, eventContexts: state.eventContexts ?? {} })) {
      stop('MATCHING_STAGE_STATE_INVALID', '已完成消解快照与依赖不一致');
    }
    const results = await Promise.all(state.decisions.map(async decision => {
      const result = await read(decision.resultKey);
      if (!result) stop('MATCHING_STAGE_STATE_INVALID', '已完成消解缺少原答卷，不能创建替代调用');
      return validateResolutionResult(result, { ...decision.validation, invocation: binding });
    }));
    const operations = applyCoverageObligations(results, state);
    const ids = operations.flatMap(op => op.candidateIds);
    if (ids.length !== candidates.length || new Set(ids).size !== candidates.length || ids.some(id => !byId.has(id))) {
      stop('MATCHING_STAGE_STATE_INVALID', '已完成消解的候选覆盖不完整');
    }
    return { operations, metrics: state.metrics, episodeCandidateResults: invocation.episodeCandidateResults };
  }
  const makeTask = (kind, members, input, index) => {
    const taskId = `${kind}-${jsonSha256({ members: members.map(member => member.candidateId).sort(),
      events: (input.events ?? []).map(event => event.eventId) }).slice(0, 16)}`;
    const resultKey = jsonSha256({ protocol: 3, kind, input: queryProof(input), prompt: kind === 'coverage' ? coveragePrompt : prompt,
      rules: invocation.rules, source: invocation.sourceFingerprint, modelConfig });
    return { taskId, resultKey, familyKeys: [...familyKeys(kind, members), ...(input.events ?? []).map(event =>
      jsonSha256({ protocol: 2, kind, source: invocation.sourceFingerprint, eventId: event.eventId }))], input,
      validation: { kind, taskId, invocation: binding, members: members.map(({ candidateId, category, entity }) => ({
        candidateId, category, entity: { subjectKind: entity?.subjectKind ?? null } })),
        input: { historicalEntities: input.historicalEntities ?? [], historicalVisuals: input.historicalVisuals ?? [] },
        directoryIds: index.directory.map(entry => entry.candidateId), currentDirectoryIds: candidates.map(candidate => candidate.candidateId),
        clueIds: (input.clues ?? []).map(clue => clue.clueId),
        focus: input.focus ?? [], eventIds: (input.events ?? []).map(event => event.eventId), sceneIds,
        sourceFingerprint: invocation.sourceFingerprint,
        evidenceIds: unique([...Object.keys(input.evidence ?? {}), ...Object.keys(input.historicalEvidence ?? {})]),
        candidateEpisodes: Object.fromEntries(candidates.map(candidate => [candidate.candidateId, candidate.episodeIndex])),
        historicalSourceFingerprints: unique(Object.values(input.historicalEvidence ?? snapshot?.evidence ?? {}).map(item => item.sourceFingerprint).filter(Boolean)),
        eventClueIds: unique((input.events ?? []).flatMap(event => event.clueIds)),
        unresolvedClueIds: (input.unresolvedClues ?? []).map(item => item.clueId) } };
  };
  const execute = async (tasks, index, kind) => {
    const packets = kind === 'coverage' ? tasks.map(task => [task]) : planResolutionRequests(tasks, undefined, index);
    state.plans ??= [];
    const planId = jsonSha256({ wave: state.wave, kind, tasks: tasks.map(task => task.resultKey) });
    if (!state.plans.some(plan => plan.planId === planId)) {
      state.plans.push({ planId, wave: state.wave, kind, tasks: tasks.map(task => ({ taskId: task.taskId,
        resultKey: task.resultKey, candidateIds: task.validation.members.map(member => member.candidateId),
        eventIds: task.validation.eventIds,
        ...(kind === 'resolution' ? {
          estimate: estimateResolutionRequest([task], index),
          comparisonEdges: task.input.associations,
          historicalEntityIds: task.input.historicalEntities.map(entity => entity.entityId),
          decomposition: task.validation.members.length === 1 ? 'single_candidate'
            : 'joint_unresolved_identity_constraints',
          exceedsSoftTarget: estimateResolutionRequest([task], index).totalBytes > RESOLUTION_REQUEST_TARGET_BYTES
        } : {}) })), requests: packets.map(packet => ({ taskIds: packet.map(task => task.taskId),
          ...(kind === 'resolution' ? { estimate: estimateResolutionRequest(packet, index) } : {}) })) });
      state.metrics.taskCount += tasks.length;
      await saveState();
    }
    const results = await runResolutionRequests({ packets, readCheckpoint: read, writeCheckpoint: write,
      validateResult: validateResolutionResult, runTurn, maximumConcurrentTasks,
      control: { ...control, runFence: invocation.runFence },
      makeInvocation: members => ({ ...(kind === 'coverage' ? { taskId: members[0].taskId, ...compactCoverageInput(members[0].input) }
        : compileResolutionPacket(members, index)),
        phase: kind === 'coverage' ? 'association_coverage' : 'identity_resolution',
        prompt: kind === 'coverage' ? coveragePrompt : prompt, runtimeConfig: modelConfig,
        inputFingerprint: invocation.inputFingerprint, sourceFingerprint: invocation.sourceFingerprint, rulesFingerprint: invocation.rules.fingerprint,
        outputSchema: resolutionOutputSchema(binding, members.flatMap(task => task.validation.members)) }),
      onRequest: async (input, members, { requestKey }) => {
        state.requestKeys ??= [];
        if (state.requestKeys.includes(requestKey)) return;
        state.requestKeys.push(requestKey);
        const { prompt: instructions, outputSchema, runtimeConfig: config, ...data } = input;
        const wire = data.phase === 'association_coverage' ? compactCoverageWireInput(data)
          : data.texts && data.evidence ? compactMatchingInput(data) : data;
        const size = Buffer.byteLength(JSON.stringify(wire));
        state.metrics.estimateMethod = 'Prepared requests: exact UTF-8 business input after source compaction; excludes model system instructions and schema; not tokens or confirmed remote calls';
        state.metrics.requestCount++; state.metrics.inputBytes += size;
        state.metrics.maximumRequestBytes = Math.max(state.metrics.maximumRequestBytes, size);
        state.metrics.sourceBytes ??= {};
        const values = [];
        const visit = value => {
          if (!value || typeof value !== 'object') return;
          if (typeof value.text === 'string') values.push(value.text);
          for (const entry of Object.values(value)) if (entry && typeof entry === 'object') visit(entry);
        };
        visit(wire);
        values.push(...Object.values(wire.texts ?? {}).filter(value => typeof value === 'string'), ...Object.values(wire.sourceFragments ?? {}));
        for (const value of values) {
          const key = jsonSha256(value);
          state.metrics.sourcePresentations[key] = (state.metrics.sourcePresentations[key] ?? 0) + 1;
          state.metrics.sourceBytes[key] = Buffer.byteLength(value);
        }
        state.metrics.repeatedSourceBytes = Object.entries(state.metrics.sourcePresentations)
          .reduce((total, [key, count]) => total + Math.max(0, count - 1) * (state.metrics.sourceBytes[key] ?? 0), 0);
        await saveState();
      } });
    const taskById = new Map(tasks.map(task => [task.taskId, task]));
    return results.map(result => ({ result: validateResolutionResult(result, taskById.get(result.taskId).validation),
      task: taskById.get(result.taskId) }));
  };
  const addEdges = (outputs, edges) => {
    const result = new Map(edges.map(edge => [edgeKey(edge), edge]));
    const added = [];
    for (const { result: output } of outputs) for (const edge of output.associations) {
      const previous = result.get(edgeKey(edge));
      if (!previous || edge.clueIds.some(id => !previous.clueIds.includes(id))) added.push(edge);
      result.set(edgeKey(edge), previous ? { ...previous, clueIds: unique([...previous.clueIds, ...edge.clueIds]),
        reason: unique([...previous.reason.split('\n'), ...edge.reason.split('\n')]).join('\n') } : edge);
    }
    return { edges: [...result.values()], added };
  };
  while (true) {
    await control.assertCanStart?.();
    const index = buildAssociationDirectory(candidates, state.contexts, narrativeEvents, state.eventContexts, snapshot);
    if (state.coveragePlan?.wave !== state.wave) {
      // Freeze this pass before dispatch. Its completed event ledger must not
      // change the request fingerprint when a later comparison is recovered.
      const existingPlans = (state.plans ?? []).filter(plan => plan.kind === 'coverage' && plan.wave === state.wave);
      state.coveragePlan = { wave: state.wave, eventIds: unique([
        ...existingPlans.flatMap(plan => plan.tasks.flatMap(task => task.eventIds ?? [])),
        ...index.events.filter(event => !state.eventCoverage?.[event.eventId]).map(event => event.eventId)
      ]) };
      await saveState();
    }
    const coverageTasks = coveragePages(index, state.focusIds, undefined, state.coveragePlan.eventIds,
      { wave: 0, waveByFocus: state.queryWaves ?? {}, enhancedIds: state.enhancedIds ?? [], searchPhrasesByCandidate: state.searchPhrasesByCandidate ?? {} }).map(input => makeTask('coverage',
      input.focus.map(item => byId.get(item.candidateId)), { ...input,
        unavailableSources: (state.unavailableSources ?? []).filter(item => input.directory.some(entry => item.candidateIds.includes(entry.candidateId))) }, index));
    state.retrievalLedger = { ...(state.retrievalLedger ?? {}), ...(index.retrievalLedger ?? {}) };
    state.indexRevision = index.retrievalIndex?.revisionId ?? index.revisionId ?? null;
    await saveState();
    const coverage = await execute(coverageTasks, index, 'coverage');
    recordCoverageResults(state, coverage);
    for (const { result, task } of coverage) for (const focus of task.input.focus) {
      state.coverage[focus.candidateId] = { resultKey: task.resultKey, handledClueIds: focus.clueIds, status: result.status, reason: result.reason,
        queryIds: (task.input.retrievalQueries ?? []).map(query => query.queryId) };
    }
    state.eventCoverage ??= {};
    for (const { result, task } of coverage.filter(({ result }) => !needsCoverageSource(result))) for (const eventId of result.handledEventIds) {
      state.eventCoverage[eventId] = { resultKey: task.resultKey, status: result.status };
    }
    const discovered = addEdges(coverage, state.edges);
    state.edges = discovered.edges;
    const groups = buildRelatedMatchTasks(candidates, snapshot, narrativeEvents, state.edges);
    let decisions = [];
    // A coverage request for missing source must be serviced before its comparisons.
    if (!coverage.some(({ result }) => needsCoverageSource(result))) {
      const tasks = groups.map(group => {
        const ids = new Set(group.members.map(member => member.candidateId));
        const edgeClues = new Set(state.edges.filter(edge => ids.has(edge.leftCandidateId) || ids.has(edge.rightCandidateId)).flatMap(edge => edge.clueIds));
        const input = { ...group.input, clues: index.clues.filter(clue => edgeClues.has(clue.clueId) || clue.candidateIds.some(id => ids.has(id))),
          associations: state.edges.filter(edge => ids.has(edge.leftCandidateId) || ids.has(edge.rightCandidateId)),
          unresolvedClues: unresolvedCoverage(state, [...ids]),
          unavailableSources: (state.unavailableSources ?? []).filter(item => item.candidateIds.some(id => ids.has(id))),
          additionalContext: [...new Map(group.members.flatMap(member => state.contexts[member.candidateId] ?? [])
            .map(context => [jsonSha256(context), context])).values()] };
        return makeTask('resolution', group.members, input, index);
      });
      decisions = await execute(tasks, index, 'resolution');
    }
    // An association-only coverage request is fulfilled by compiling the expanded
    // comparison immediately; no duplicate coverage call is necessary.
    const pending = [...coverage.filter(({ result }) => needsCoverageSource(result)),
      ...decisions.filter(({ result }) => result.status === 'needs_context')];
    const expansion = addEdges(decisions, state.edges);
    const externalEdges = [...(coverage.some(({ result }) => needsCoverageSource(result)) ? discovered.added : []),
      ...expansion.added.filter(edge => !groups.some(group =>
      group.members.some(member => member.candidateId === edge.leftCandidateId)
      && group.members.some(member => member.candidateId === edge.rightCandidateId)))];
    if (!pending.length && !externalEdges.length) {
      if (candidates.some(candidate => !state.coverage[candidate.candidateId])) stop('MATCHING_COVERAGE_INCOMPLETE', '关联覆盖尚未完成');
      if (index.events.some(event => !state.eventCoverage[event.eventId])) stop('MATCHING_COVERAGE_INCOMPLETE', '剧情身份线索尚未覆盖');
      const operations = applyCoverageObligations(decisions.map(({ result }) => result), state);
      const owners = new Map(operations.flatMap(op => op.candidateIds.map(id => [id, op])));
      if (owners.size !== candidates.length || operations.reduce((count, op) => count + op.candidateIds.length, 0) !== candidates.length) {
        stop('MATCHING_COVERAGE_INCOMPLETE', '消解结果未恰好覆盖每个候选');
      }
      for (const op of operations) {
        const anchor = owners.get(op.identityCandidateId);
        if (!anchor || anchor.identityCandidateId !== op.identityCandidateId || anchor.category !== op.category
          || (anchor.entityId || op.entityId) && anchor.entityId !== op.entityId) {
          stop('MATCHING_OWNERSHIP_CONFLICT', '消解仍有实体或视觉归属冲突，不能进入下游');
        }
      }
      state = { ...state, edges: expansion.edges, focusIds: [], completed: true,
        snapshotId: jsonSha256({ basis, edges: expansion.edges, contexts: state.contexts, eventContexts: state.eventContexts ?? {} }),
        decisions: decisions.map(({ task }) => ({ taskId: task.taskId, resultKey: task.resultKey,
          validation: task.validation,
          candidateIds: task.validation.members.map(member => member.candidateId) })) };
      state.metrics.pendingCount = operations.filter(op => op.decision === 'pending').length;
      state.metrics.semanticWaves = state.wave;
      await saveState();
      return { operations, metrics: state.metrics, episodeCandidateResults: invocation.episodeCandidateResults };
    }
    if (state.wave >= 2) stop('MATCHING_SEMANTIC_REWORK_EXHAUSTED', '两轮定向补证后仍有未处理比较或资料请求，消解已停止');
    const affected = new Set(externalEdges.flatMap(edge => [edge.leftCandidateId, edge.rightCandidateId]).filter(id => byId.has(id)));
    const contexts = structuredClone(state.contexts);
    const eventContexts = structuredClone(state.eventContexts ?? {});
    let newMaterial = false;
    for (const { result, task } of pending) {
      for (const request of result.requestedContexts) {
        let context;
        try {
          context = request.sourceKind === 'historical'
            ? await (readHistoricalContext ? readHistoricalContext(request) : Promise.reject(Object.assign(new Error('历史来源读取器未配置'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' })))
            : readEvidenceContext({ document, ...request });
        } catch (error) {
          if (error.code !== 'HISTORICAL_SOURCE_UNAVAILABLE') throw error;
          const missing = { ...request, reason: error.message };
          state.unavailableSources ??= [];
          if (!state.unavailableSources.some(previous => jsonSha256(previous) === jsonSha256(missing))) {
            state.unavailableSources.push(missing); request.candidateIds.forEach(id => affected.add(id)); newMaterial = true;
          }
          continue;
        }
        for (const eventId of task.validation.eventIds ?? []) {
          const supplied = eventContexts[eventId] ??= [];
          if (!supplied.some(previous => jsonSha256(previous) === jsonSha256(context))) {
            supplied.push(context); newMaterial = true;
          }
        }
        for (const member of request.candidateIds.map(id => byId.get(id))) {
          const supplied = contexts[member.candidateId] ??= [];
          if (!supplied.some(previous => jsonSha256(previous) === jsonSha256(context))) {
            supplied.push(context); affected.add(member.candidateId); newMaterial = true; state.metrics.contextReads++;
          }
        }
      }
    }
    for (const { result } of pending) for (const request of result.retrievalRequests) {
      state.enhancedIds = unique([...(state.enhancedIds ?? []), ...request.candidateIds]);
      state.searchPhrasesByCandidate ??= {};
      for (const id of request.candidateIds) {
        state.searchPhrasesByCandidate[id] = unique([...(state.searchPhrasesByCandidate[id] ?? []), ...request.searchPhrases]);
        affected.add(id);
      }
      newMaterial = true; // A larger registered window is progress, never a new semantic budget.
    }
    const repairBatches = new Map();
    for (const { result, task } of pending) for (const request of result.candidateRepairRequests) {
      const previous = repairBatches.get(request.episodeIndex);
      repairBatches.set(request.episodeIndex, { task, request: previous ? { ...request,
        candidateIds: unique([...previous.request.candidateIds, ...request.candidateIds]),
        clueIds: unique([...previous.request.clueIds, ...request.clueIds]),
        reason: unique([previous.request.reason, request.reason]).join('\n') } : request });
    }
    const repairs = [...repairBatches.values()].map(({ request, task }) => ({ ...request,
      repairId: jsonSha256({ family: familyKeys('resolution', request.candidateIds.map(id => byId.get(id))),
        request, wave: state.wave, source: invocation.sourceFingerprint }),
      sourceContexts: index.clues.filter(clue => request.clueIds.includes(clue.clueId) && clue.sourceFingerprint === invocation.sourceFingerprint),
      verifiedHistoricalContexts: index.clues.filter(clue => request.clueIds.includes(clue.clueId)
        && clue.sourceFingerprint !== invocation.sourceFingerprint).map(clue => ({ ...clue, sourceKind: 'historical' })),
      triggeringTaskId: task.taskId }));
    if (!newMaterial && !externalEdges.length && !repairs.length) stop('MATCHING_SEMANTIC_NO_PROGRESS', '消解重复申请相同资料且没有新增比较，已停止重复调用');
    // Persist the entire expansion before publishing any episode. Each callback
    // is resumed by its original operation ID, including after CURRENT moved.
    state.pendingExpansion = { wave: state.wave + 1, contexts, eventContexts, edges: expansion.edges,
      affectedIds: [...affected], oldGroups: groups.map(group => group.members.map(member => member.candidateId)),
      repairs, nextRepair: 0, episodeCandidateResults: structuredClone(invocation.episodeCandidateResults) };
    await saveState();
    await finishExpansion();
  }
}
