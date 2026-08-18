// SDK contracts for the V3 asset pipeline.  Semantic and full-membership
// validation remains in the Python writer so these schemas never need to
// truncate a large family merely to fit an enum budget.

const text = (maxLength = 32767) => ({ type: 'string', minLength: 1, maxLength });
const id = () => ({ type: 'string', minLength: 1, maxLength: 240 });
const enumText = (values) => ({ type: 'string', enum: [...values] });
const idList = ({ minItems = 0, maxItems = 10000 } = {}) => ({
  type: 'array', minItems, maxItems, items: id(), uniqueItems: true
});
const evidence = (blockIds, { minItems = 1 } = {}) => ({
  type: 'array', minItems, maxItems: 100, items: enumText(blockIds), uniqueItems: true
});

export const v3EpisodeResultSchema = ({ episode, blockIds }) => {
  const fact = {
    type: 'object',
    properties: {
      factId: id(),
      kind: enumText([
        'identity', 'affiliation', 'role_status', 'relationship',
        'function_capability', 'world_rule', 'visual_state', 'visual_transition',
        'spatial_relation', 'negative_constraint'
      ]),
      subjectId: { type: 'string', maxLength: 240 },
      predicate: text(500), statement: text(), evidenceBlockIds: evidence(blockIds)
    },
    required: ['factId', 'kind', 'subjectId', 'predicate', 'statement', 'evidenceBlockIds'],
    additionalProperties: false
  };
  const claim = {
    type: 'object',
    properties: { name: text(500), role: enumText(['primary', 'alias']), evidenceBlockIds: evidence(blockIds) },
    required: ['name', 'role', 'evidenceBlockIds'], additionalProperties: false
  };
  const subject = {
    type: 'object',
    properties: {
      subjectId: id(), category: enumText(['characters', 'creatures', 'extras', 'scenes', 'props']),
      nameClaims: { type: 'array', minItems: 1, maxItems: 100, items: claim },
      identityFactIds: idList(), evidenceBlockIds: evidence(blockIds)
    },
    required: ['subjectId', 'category', 'nameClaims', 'identityFactIds', 'evidenceBlockIds'],
    additionalProperties: false
  };
  const appearance = {
    type: 'object',
    properties: {
      appearanceId: id(), subjectId: id(), presentationOrder: { type: 'integer', minimum: 1, maximum: 100000 },
      visualFactIds: idList(), evidenceBlockIds: evidence(blockIds),
      continuity: enumText(['continuous', 'time_jump', 'unknown']),
      formHint: enumText(['same', 'new', 'ambiguous', 'unspecified'])
    },
    required: ['appearanceId', 'subjectId', 'presentationOrder', 'visualFactIds', 'evidenceBlockIds', 'continuity', 'formHint'],
    additionalProperties: false
  };
  const exclusion = {
    type: 'object', properties: { item: text(500), reason: text(), evidenceBlockIds: evidence(blockIds) },
    required: ['item', 'reason', 'evidenceBlockIds'], additionalProperties: false
  };
  const analysis = {
    type: 'object',
    properties: {
      schemaVersion: { type: 'integer', enum: [3] }, episode: { type: 'integer', enum: [episode] },
      facts: { type: 'array', maxItems: 10000, items: fact },
      subjects: { type: 'array', maxItems: 10000, items: subject },
      appearances: { type: 'array', maxItems: 30000, items: appearance },
      exclusions: { type: 'array', maxItems: 10000, items: exclusion },
      coverage: {
        type: 'object',
        properties: { processedBlockIds: evidence(blockIds, { minItems: 0 }), unresolvedBlockIds: evidence(blockIds, { minItems: 0 }) },
        required: ['processedBlockIds', 'unresolvedBlockIds'], additionalProperties: false
      }
    },
    required: ['schemaVersion', 'episode', 'facts', 'subjects', 'appearances', 'exclusions', 'coverage'],
    additionalProperties: false
  };
  return {
    type: 'object',
    properties: {
      completed: { type: 'boolean', enum: [true] }, action: { type: 'string', enum: ['extract-episode-facts-v3'] },
      summary: text(240), processedCount: { type: 'integer', enum: [1] }, analysis
    },
    required: ['completed', 'action', 'summary', 'processedCount', 'analysis'], additionalProperties: false
  };
};

const linkSchema = {
  type: 'object',
  properties: { leftSubjectId: id(), rightSubjectId: id(), reason: text(1000) },
  required: ['leftSubjectId', 'rightSubjectId', 'reason'], additionalProperties: false
};

export const v3IdentityDecisionSchema = (packageInput) => ({
  type: 'object',
  properties: {
    familyId: enumText([packageInput.familyId]), inputSha256: enumText([packageInput.inputSha256]),
    partitions: {
      type: 'array', minItems: 1, maxItems: packageInput.allMemberSubjectIds.length,
      items: {
        type: 'object',
        properties: { partitionId: id(), memberSubjectIds: idList({ minItems: 1 }), canonicalSubjectId: id(), evidenceSubjectIds: idList({ minItems: 1 }) },
        required: ['partitionId', 'memberSubjectIds', 'canonicalSubjectId', 'evidenceSubjectIds'], additionalProperties: false
      }
    },
    cannotLinks: { type: 'array', maxItems: 10000, items: linkSchema },
    relatedLinks: { type: 'array', maxItems: 10000, items: linkSchema },
    unresolvedSubjectIds: idList()
  },
  required: ['familyId', 'inputSha256', 'partitions', 'cannotLinks', 'relatedLinks', 'unresolvedSubjectIds'],
  additionalProperties: false
});

export const v3RecallAuditDecisionSchema = (packageInput) => ({
  type: 'object',
  properties: {
    auditId: enumText([packageInput.auditId]), inputSha256: enumText([packageInput.inputSha256]),
    candidateFamilyGroups: {
      type: 'array', maxItems: packageInput.familyIds.length,
      items: {
        type: 'object',
        properties: { familyIds: idList({ minItems: 2 }), reason: text(1000) },
        required: ['familyIds', 'reason'], additionalProperties: false
      }
    }
  },
  required: ['auditId', 'inputSha256', 'candidateFamilyGroups'], additionalProperties: false
});

export const v3VisualDecisionSchema = (packageInput) => ({
  type: 'object',
  properties: {
    entityId: enumText([packageInput.entityId]), inputSha256: enumText([packageInput.inputSha256]),
    forms: {
      type: 'array', minItems: 1, maxItems: packageInput.appearanceIds.length,
      items: {
        type: 'object',
        properties: {
          formId: id(), appearanceIds: idList({ minItems: 1 }), canonicalAppearanceId: id(),
          productionRoute: enumText(['characters', 'creatures', 'extras', 'scenes', 'props']),
          evidenceAppearanceIds: idList({ minItems: 1 })
        },
        required: ['formId', 'appearanceIds', 'canonicalAppearanceId', 'productionRoute', 'evidenceAppearanceIds'],
        additionalProperties: false
      }
    },
    unresolvedAppearanceIds: idList()
  },
  required: ['entityId', 'inputSha256', 'forms', 'unresolvedAppearanceIds'], additionalProperties: false
});
