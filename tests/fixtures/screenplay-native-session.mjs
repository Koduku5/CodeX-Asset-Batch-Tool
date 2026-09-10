// Public execution seam for persistence/ordering tests, not a model-quality test.
import { createHash } from 'node:crypto';
export const nativeSessionFixture = (outputForTask, onTask = () => {}) => async input => {
  const session = structuredClone(input.session);
  session.parentThreadId ??= `parent-${input.episodeIndex}${input.candidateRepair?.parentMode === 'derived'
    ? `-revision-${input.candidateRepair.repairId.slice(0, 12)}` : ''}`;
  session.turns.push({ threadId: session.parentThreadId, turnId: `parent-turn-${session.turns.length + 1}`, status: 'completed' });
  await input.recordSession(session);
  const results = [];
  for (const task of input.tasks.filter(task => task.execute)) {
    onTask(task);
    const response = { category: task.category, threadId: `${session.parentThreadId}-${task.category}`,
      ...(typeof task.prompt === 'string' ? { promptSha256: createHash('sha256').update(task.prompt).digest('hex') } : {}),
      turnId: `turn-${task.category}-${session.turns.length}`, toolCalls: [], output: {
        episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...await outputForTask(task, input)
      } };
    if (task.category === 'people' && task.outputSchema?.properties?.entities?.items?.properties?.identityFacts) {
      for (const entity of response.output.entities ?? []) { entity.identityFacts ??= []; entity.relationships ??= []; }
    }
    if (task.outputSchema?.properties?.entities?.items?.properties?.retrievalHints) {
      for (const entity of response.output.entities ?? []) entity.retrievalHints ??= [];
    }
    await input.recordInvocationIdentity({ threadId: response.threadId, turnId: response.turnId });
    await input.onChildResult(response); results.push(response);
  }
  return { session, results, review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
};
