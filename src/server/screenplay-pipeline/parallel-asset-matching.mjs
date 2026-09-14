import { BUNDLED_SCREENPLAY_PROMPT_ROOT, readScreenplayAgentPrompt } from './agent-prompt-resource.mjs';
import { readEvidenceContext } from './key-evidence.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { independentNarrativeEvents } from './episode-narrative.mjs';
import { buildRelatedMatchTasks } from './matching-case-plan.mjs';
import { buildAssociationDirectory, coveragePages, planResolutionRequests, compileResolutionPacket,
  estimateResolutionRequest, RESOLUTION_REQUEST_TARGET_BYTES } from './resolution-plan.mjs';
import { resolutionOutputSchema, validateResolutionResult, finalExternalComparisons } from './resolution-contracts.mjs';
import { runResolutionRequests } from './resolution-requests.mjs';
import { compactMatchingInput } from './matching-input.mjs';
import { finalReviewInput, FINAL_REVIEW_PROMPT } from './matching-final-review.mjs';

export { buildRelatedMatchTasks } from './matching-case-plan.mjs';
export { parallelMatchSchema, validateMatch } from './matching-validation.mjs';

const edgeKey = edge => JSON.stringify([edge.leftCandidateId, edge.rightCandidateId].sort());
const stop = (code, message) => { throw Object.assign(new Error(message), { code, retriesExhausted: true, outcomeUnknown: false }); };
const unique = values => [...new Set(values)];
const needsCoverageSource = result => result.status === 'needs_context' && result.requestedContexts.length > 0;
const operationsWithRationale = (outputs, byId) => outputs.flatMap(({ result, validation }) => {
  const external = finalExternalComparisons(result, validation);
  return result.operations.map(operation => {
    const notes = external.filter(edge => operation.candidateIds.some(id =>
      id === edge.leftCandidateId || id === edge.rightCandidateId)).map(edge => {
      const peer = operation.candidateIds.includes(edge.leftCandidateId) ? edge.rightCandidateId : edge.leftCandidateId;
      const candidate = byId.get(peer);
      return `待人工核对与“${candidate?.proposedName ?? candidate?.entity?.name ?? peer}”（${peer}）的关系：${edge.reason}`;
    });
    const reviewReasons = unique([...operation.reviewReasons, ...(notes.length ? ['identity'] : [])]);
    const rationale = [reviewReasons.length ? result.reason.trim() : '', ...notes].filter(Boolean).join('\n');
    return { ...operation, reviewReasons, ...(rationale ? { reviewRationale: rationale } : {}) };
  });
});

export async function runParallelAssetMatching({ invocation, runTurn, control = {}, snapshot = null,
  document = null, maximumConcurrentTasks = 12, readCheckpoint = async () => null,
  writeCheckpoint = async () => {}, prompt = null, coveragePrompt = null, runtimeConfig = null, onProgress = async () => {} }) {
  // Even callers without a disk store must use the same in-run result/receipt ledger.
  const memory = new Map();
  const read = async key => memory.has(key) ? structuredClone(memory.get(key)) : readCheckpoint(key);
  const write = async (key, value) => { await writeCheckpoint(key, value); memory.set(key, structuredClone(value)); };
  prompt ??= await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'entity_visual_merge' });
  coveragePrompt ??= await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'association_coverage' });
  const candidates = invocation.episodeCandidateResults.flatMap(result => result.candidates);
  const byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  const narrativeEvents = independentNarrativeEvents(invocation.episodeCandidateResults);
  const sceneIds = document?.episodes.flatMap(episode => episode.scenes.map(scene => `${episode.episodeIndex}:${scene.sceneIndex}`)) ?? [];
  const binding = { inputFingerprint: invocation.inputFingerprint, rules: invocation.rules };
  const modelConfig = runtimeConfig ? { model: runtimeConfig.model ?? null, reasoningEffort: runtimeConfig.reasoningEffort ?? null } : null;
  const basis = jsonSha256({ protocol: 'evidence-scoped-resolution-v4', source: invocation.sourceFingerprint,
    candidates, narrativeEvents, rules: invocation.rules, prompt, coveragePrompt, modelConfig, snapshot });
  const stateKey = `${basis}-stage`;
  let state = await read(stateKey) ?? { protocolVersion: 2, basis, wave: 0, edges: [], contexts: {},
    focusIds: candidates.map(candidate => candidate.candidateId), coverage: {}, metrics: {
      candidateCount: candidates.length, taskCount: 0, requestCount: 0, inputBytes: 0, maximumRequestBytes: 0,
      contextReads: 0, semanticWaves: 0, estimateMethod: 'UTF-8 serialized working input plus 300 bytes per candidate output',
      sourcePresentations: {} } };
  if (state.basis !== basis || state.protocolVersion !== 2 || state.wave < 0 || state.wave > 2) {
    stop('MATCHING_STAGE_STATE_INVALID', '消解快照或语义轮次记录无效');
  }
  let writingState = Promise.resolve();
  const saveState = () => {
    writingState = writingState.then(() => write(stateKey, structuredClone(state)));
    return writingState;
  };
  if (state.completed && state.decisions?.every(decision => decision.validation)) {
    if (state.snapshotId !== jsonSha256({ basis, edges: state.edges, contexts: state.contexts, eventContexts: state.eventContexts ?? {} })) {
      stop('MATCHING_STAGE_STATE_INVALID', '已完成消解快照与依赖不一致');
    }
    const results = await Promise.all(state.decisions.map(async decision => {
      const result = await read(decision.resultKey);
      if (!result) stop('MATCHING_STAGE_STATE_INVALID', '已完成消解缺少原答卷，不能创建替代调用');
      const validation = { ...decision.validation, invocation: binding };
      return { result: validateResolutionResult(result, validation), validation };
    }));
    const operations = operationsWithRationale(results, byId);
    const ids = operations.flatMap(op => op.candidateIds);
    if (ids.length !== candidates.length || new Set(ids).size !== candidates.length || ids.some(id => !byId.has(id))) {
      stop('MATCHING_STAGE_STATE_INVALID', '已完成消解的候选覆盖不完整');
    }
    return { operations, metrics: state.metrics };
  }
  const familyKeys = (kind, members) => members.map(member => jsonSha256({ protocol: 2, kind,
    source: invocation.sourceFingerprint, candidateId: member.candidateId }));
  const makeTask = (kind, members, input, index) => {
    const taskId = `${kind}-${jsonSha256({ members: members.map(member => member.candidateId).sort(),
      events: (input.events ?? []).map(event => event.eventId) }).slice(0, 16)}`;
    const resultKey = jsonSha256({ protocol: 2, kind, input, prompt: kind === 'coverage' ? coveragePrompt : prompt,
      rules: invocation.rules, source: invocation.sourceFingerprint, modelConfig, snapshot,
      directory: index.directory.map(({ clueIds, ...entry }) => entry) });
    return { taskId, resultKey, familyKeys: [...familyKeys(kind, members), ...(input.events ?? []).map(event =>
      jsonSha256({ protocol: 2, kind, source: invocation.sourceFingerprint, eventId: event.eventId }))], input,
      validation: { kind, taskId, invocation: binding, members: members.map(({ candidateId, category, entity }) => ({
        candidateId, category, entity: { subjectKind: entity?.subjectKind ?? null } })),
        ...(input.finalReview ? { finalReview: true } : {}),
        ...(input.reviewHints?.length ? { reviewHints: true } : {}),
        input: { historicalEntities: input.historicalEntities ?? [], historicalVisuals: input.historicalVisuals ?? [] },
        directoryIds: index.directory.map(entry => entry.candidateId), currentDirectoryIds: candidates.map(candidate => candidate.candidateId),
        clueIds: (input.clues ?? []).map(clue => clue.clueId),
        focus: input.focus ?? [], eventIds: (input.events ?? []).map(event => event.eventId), sceneIds } };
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
      onProgress: progress => onProgress({ matching: { stage: kind, pass: state.wave + 1,
        finalReview: tasks.some(task => task.validation.finalReview), ...progress } }),
      validateResult: validateResolutionResult, runTurn, maximumConcurrentTasks,
      control: { ...control, runFence: invocation.runFence },
      makeInvocation: members => ({ ...(kind === 'coverage' ? { taskId: members[0].taskId, ...members[0].input }
        : compileResolutionPacket(members, index)),
        phase: kind === 'coverage' ? 'association_coverage' : 'identity_resolution',
        prompt: (kind === 'coverage' ? coveragePrompt : prompt) + (members.some(task => task.validation.finalReview) ? FINAL_REVIEW_PROMPT : ''), runtimeConfig: modelConfig,
        inputFingerprint: invocation.inputFingerprint, rulesFingerprint: invocation.rules.fingerprint,
        outputSchema: resolutionOutputSchema(binding, members.flatMap(task => task.validation.members),
          { finalReview: members.every(task => task.validation.finalReview) }) }),
      onRequest: async (input, members, { requestKey }) => {
        state.requestKeys ??= [];
        if (state.requestKeys.includes(requestKey)) return;
        state.requestKeys.push(requestKey);
        const { prompt: instructions, outputSchema, runtimeConfig: config, ...data } = input;
        const wire = data.texts && data.evidence ? compactMatchingInput(data) : data;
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
    for (const { result: output, task } of outputs) for (const edge of output.associations.filter(edge =>
      !finalExternalComparisons(output, task.validation).includes(edge))) {
      const previous = result.get(edgeKey(edge));
      if (!previous || edge.clueIds.some(id => !previous.clueIds.includes(id))) added.push(edge);
      result.set(edgeKey(edge), previous ? { ...previous, clueIds: unique([...previous.clueIds, ...edge.clueIds]),
        reason: unique([...previous.reason.split('\n'), ...edge.reason.split('\n')]).join('\n') } : edge);
    }
    return { edges: [...result.values()], added };
  };
  const closeQuestions = async (outputs, index, kind) => {
    const unresolved = outputs.filter(({ result }) => kind === 'coverage' ? needsCoverageSource(result) : result.status === 'needs_context');
    if (!unresolved.length) return outputs;
    const tasks = unresolved.map(({ task, result }) => makeTask(kind,
      task.validation.members.map(member => byId.get(member.candidateId)), finalReviewInput(task, result, document), index));
    const closed = await execute(tasks, index, kind);
    const replacements = new Map(closed.map(output => [output.task.taskId, output]));
    return outputs.map(output => replacements.get(output.task.taskId) ?? output);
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
    const coverageTasks = coveragePages(index, state.focusIds, undefined, state.coveragePlan.eventIds).map(input => makeTask('coverage',
      input.focus.map(item => byId.get(item.candidateId)), input, index));
    let coverage = await execute(coverageTasks, index, 'coverage');
    if (state.wave >= 2 || state.reviewClosure) coverage = await closeQuestions(coverage, index, 'coverage');
    // Final coverage evidence and specific unresolved questions must reach the
    // identity model; the host does not manufacture pending asset operations.
    const reviewHints = coverage.filter(({ result }) => result.status === 'source_insufficient').map(({ result, task }) => ({
      candidateIds: result.reviewCandidateIds ?? task.validation.members.map(member => member.candidateId),
      reason: result.reason, clues: task.input.clues, eventIds: task.validation.eventIds }));
    for (const { task } of coverage.filter(({ task }) => task.validation.finalReview)) {
      for (const clue of task.input.clues) if (!index.clues.some(item => item.clueId === clue.clueId)) index.clues.push(clue);
    }
    for (const { result, task } of coverage) for (const focus of task.input.focus) {
      state.coverage[focus.candidateId] = { resultKey: task.resultKey, handledClueIds: focus.clueIds, status: result.status };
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
          ...(reviewHints.some(hint => hint.candidateIds.some(id => ids.has(id))) ? {
            reviewHints: reviewHints.filter(hint => hint.candidateIds.some(id => ids.has(id))) } : {}),
          associations: state.edges.filter(edge => ids.has(edge.leftCandidateId) || ids.has(edge.rightCandidateId)),
          additionalContext: [...new Map(group.members.flatMap(member => state.contexts[member.candidateId] ?? [])
            .map(context => [jsonSha256(context), context])).values()] };
        return makeTask('resolution', group.members, input, index);
      });
      decisions = await execute(tasks, index, 'resolution');
      // First incorporate any newly discovered comparisons, then adjudicate
      // the resulting group once with the full requested source.
      const outsideGroup = decisions.some(({ result, task }) => result.associations.some(edge =>
        [edge.leftCandidateId, edge.rightCandidateId].some(id => byId.has(id)
          && !task.validation.members.some(member => member.candidateId === id))));
      if ((state.wave >= 2 || state.reviewClosure) && !outsideGroup) decisions = await closeQuestions(decisions, index, 'resolution');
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
      await onProgress({ matching: { stage: 'finalizing', pass: state.wave + 1 } });
      if (candidates.some(candidate => !state.coverage[candidate.candidateId])) stop('MATCHING_COVERAGE_INCOMPLETE', '关联覆盖尚未完成');
      if (index.events.some(event => !state.eventCoverage[event.eventId])) stop('MATCHING_COVERAGE_INCOMPLETE', '剧情身份线索尚未覆盖');
      const operations = operationsWithRationale(decisions.map(({ result, task }) => ({ result, validation: task.validation })), byId);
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
      return { operations, metrics: state.metrics };
    }
    if (state.wave >= 2 || state.reviewClosure) {
      // Freeze the expanded comparison before final adjudication. On replay the
      // normal answers and completed final reviews keep their exact receipts.
      state = { ...state, edges: expansion.edges, reviewClosure: true };
      if (!externalEdges.length) stop('MATCHING_FINAL_REVIEW_INCOMPLETE', '最后核对仍有未完成比较，请检查答卷');
      // New edges are finite; unchanged comparisons replay from their ledger.
      await saveState();
      continue;
    }
    await onProgress({ matching: { stage: 'context', pass: state.wave + 1, contextRequests: pending.length } });
    const affected = new Set(externalEdges.flatMap(edge => [edge.leftCandidateId, edge.rightCandidateId]).filter(id => byId.has(id)));
    const contexts = structuredClone(state.contexts);
    const eventContexts = structuredClone(state.eventContexts ?? {});
    let newMaterial = false;
    for (const { result, task } of pending) {
      for (const request of result.requestedContexts) {
        const context = readEvidenceContext({ document, ...request });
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
    if (!newMaterial && !externalEdges.length) {
      state.reviewClosure = true;
      await saveState();
      continue;
    }
    // Newly linked candidates invalidate their entire comparison/identity scope,
    // including an earlier A=B conclusion when a new C/B counterexample arrives.
    const expandedGroups = buildRelatedMatchTasks(candidates, snapshot, narrativeEvents, expansion.edges);
    for (const group of expandedGroups) if (group.members.some(member => affected.has(member.candidateId))) {
      for (const member of group.members) affected.add(member.candidateId);
    }
    state = { ...state, contexts, eventContexts, edges: expansion.edges, wave: state.wave + 1, focusIds: unique([...affected]) };
    state.metrics.semanticWaves = state.wave;
    await saveState();
  }
}
