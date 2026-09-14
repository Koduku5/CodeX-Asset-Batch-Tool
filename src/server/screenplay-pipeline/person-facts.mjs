import { fail } from './contracts.mjs';

const text = { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S' };
const qualification = { type: 'string', maxLength: 1000 };
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });

export const personFactsSchema = (evidence, version = 12) => ({
  identityFacts: { type: 'array', maxItems: 100, items: object({ statement: text, qualification, evidence,
    ...(version >= 13 ? { existingFactId: { type: ['string', 'null'], minLength: 1 } } : {}) }) },
  relationships: { type: 'array', maxItems: 100, items: object({ targetName: text,
    targetEntityIndex: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
    relation: text, qualification, evidence,
    ...(version >= 13 ? { existingFactId: { type: ['string', 'null'], minLength: 1 },
      existingTargetEntityId: { type: ['string', 'null'], minLength: 1 } } : {}) }) }
});

export function canonicalPersonFacts({ entity, index, entities, episodeIndex, locate }) {
  if (!Object.hasOwn(entity, 'identityFacts') && !Object.hasOwn(entity, 'relationships')) return {};
  const evidence = values => values.map(locate);
  return {
    identityFacts: entity.identityFacts.map(fact => ({ statement: fact.statement.trim(),
      qualification: fact.qualification.trim(), evidence: evidence(fact.evidence),
      ...(Object.hasOwn(fact, 'existingFactId') ? { existingFactId: fact.existingFactId } : {}) })),
    relationships: entity.relationships.map(fact => {
      if (fact.existingTargetEntityId && fact.targetEntityIndex !== null) fail('EPISODE_PERSON_FACT_INVALID', '关系目标只能采用一种明确引用');
      const target = fact.targetEntityIndex === null ? null : entities[fact.targetEntityIndex - 1];
      if (fact.targetEntityIndex !== null && (!target || fact.targetEntityIndex === index + 1
        || !['characters', 'extras'].includes(target.category))) {
        fail('EPISODE_PERSON_FACT_INVALID', '人物关系另一方必须指向本答卷中的其他人物，不能虚构或自指');
      }
      return { targetName: fact.targetName.trim(),
        targetLocalId: target ? `ENTITY-EP${episodeIndex}-${target.category}-${fact.targetEntityIndex}` : null,
        relation: fact.relation.trim(), qualification: fact.qualification.trim(), evidence: evidence(fact.evidence),
        ...(Object.hasOwn(fact, 'existingFactId') ? { existingFactId: fact.existingFactId,
          existingTargetEntityId: fact.existingTargetEntityId } : {}) };
    })
  };
}

export function validStoredPersonFacts(entity, validateQuote, localIds) {
  if (!Object.hasOwn(entity, 'identityFacts') && !Object.hasOwn(entity, 'relationships')) return true;
  const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join('|') === [...keys].sort().join('|');
  const nonempty = value => typeof value === 'string' && value.trim() === value && value.length > 0 && [...value].length <= 1000;
  const supported = value => typeof value.qualification === 'string' && value.qualification.trim() === value.qualification
    && [...value.qualification].length <= 1000 && Array.isArray(value.evidence) && value.evidence.length > 0
    && value.evidence.every(validateQuote);
  return Array.isArray(entity.identityFacts) && entity.identityFacts.length <= 100
    && entity.identityFacts.every(fact => exact(fact, ['statement', 'qualification', 'evidence',
      ...(Object.hasOwn(fact, 'existingFactId') ? ['existingFactId'] : [])]) && nonempty(fact.statement) && supported(fact))
    && Array.isArray(entity.relationships) && entity.relationships.length <= 100
    && entity.relationships.every(fact => exact(fact, ['targetName', 'targetLocalId', 'relation', 'qualification', 'evidence',
      ...(Object.hasOwn(fact, 'existingFactId') ? ['existingFactId', 'existingTargetEntityId'] : [])])
      && nonempty(fact.targetName) && nonempty(fact.relation) && supported(fact)
      && (fact.targetLocalId === null || fact.targetLocalId !== entity.localId && localIds.has(fact.targetLocalId)));
}
