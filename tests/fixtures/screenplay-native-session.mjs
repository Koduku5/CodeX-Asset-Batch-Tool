// Public execution seam for persistence/ordering tests, not a model-quality test.
import { createHash } from 'node:crypto';
import { protagonistFixture } from './directory-protagonists.mjs';
export const nativeSessionFixture = (outputForTask, onTask = () => {}) => async input => {
  if (input.phase === 'protagonists') return protagonistFixture(input);
  const results = [];
  for (const task of input.tasks.filter(task => task.execute !== false)) {
    onTask(task);
    const response = { category: task.category, threadId: `category-${input.episodeIndex}-${task.category}`,
      ...(typeof task.prompt === 'string' ? { promptSha256: createHash('sha256').update(task.prompt).digest('hex') } : {}),
      turnId: `turn-${task.category}-${task.attempt ?? 1}`, toolCalls: [], output: {
        episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...await outputForTask(task, input)
      } };
    if (task.category === 'people' && task.outputSchema?.properties?.entities?.items?.properties?.identityFacts) {
      for (const entity of response.output.entities ?? []) { entity.identityFacts ??= []; entity.relationships ??= []; }
    }
    await input.onChildResult(response); results.push(response);
  }
  return { results };
};
