import { protagonistFixture } from './directory-protagonists.mjs';
import { createHash } from 'node:crypto';

export const linkedEpisodeSessionFixture = (outputForTask, findingsForEpisode = () => []) => async input => {
  if (input.phase === 'protagonists') {
    const response = protagonistFixture(input);
    if (!input.taskData.requiredSelection && input.taskData.entities.some(entity => entity.name === '小明')) {
      response.protagonists.selectedEntityIds = [input.taskData.entities.find(entity => entity.name === '小明').entityId];
    }
    response.protagonists.links = input.taskData.entities.filter(entity => !response.protagonists.selectedEntityIds.includes(entity.entityId))
      .flatMap(entity => response.protagonists.selectedEntityIds.map(protagonistEntityId => ({ entityId: entity.entityId,
        protagonistEntityId, relation: 'none', evidenceIds: response.protagonists.evidenceIds })));
    return response;
  }
  if (input.phase === 'review') return { results: [], review: { findings: findingsForEpisode(input) },
    reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'check' }, parentError: null };
  if (input.phase === 'directed') return { results: [], directed: { findingId: input.finding.id, status: 'needs_review',
    reason: input.finding.instruction, patches: [], evidence: input.finding.evidence }, directedIdentity: { threadId: 'directed', turnId: 'check' } };
  const results = [];
  for (const task of input.tasks.filter(task => task.execute)) {
    const result = { category: task.category, threadId: `${task.category}-${input.episodeIndex}`, turnId: `attempt-${task.attempt}`, toolCalls: [],
      ...(typeof task.prompt === 'string' ? { promptSha256: createHash('sha256').update(task.prompt).digest('hex') } : {}),
      output: { episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...await outputForTask(task, input) } };
    await input.onChildResult(result); results.push(result);
  }
  return { results, parentError: null };
};
