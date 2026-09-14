export const protagonistFixture = input => ({ results: [],
  protagonists: { status: input.taskData.entities.some(e => ['characters', 'extras'].includes(e.category)) && input.taskData.evidence.length ? 'assessed' : 'needs_review',
    selectedEntityIds: input.taskData.requiredSelection ?? input.taskData.entities.filter(e => ['characters', 'extras'].includes(e.category)).slice(0, 1).map(e => e.entityId),
    reason: '测试主角资料', evidenceIds: input.taskData.evidence.slice(0, 1).map(e => e.evidenceId), links: [] },
  protagonistIdentity: { threadId: 'protagonists', turnId: 'turn' } });
