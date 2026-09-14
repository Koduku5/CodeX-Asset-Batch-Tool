// Request-local references reduce repeated opaque IDs; persisted facts keep stable IDs.
export function protagonistReferenceExchange(input) {
  const entityRefs = new Map(input.entities.map((entity, index) => [entity.entityId, `E${index + 1}`]));
  const evidenceRefs = new Map(input.evidence.map((quote, index) => [quote.evidenceId, `Q${index + 1}`]));
  const reverseEntities = new Map([...entityRefs].map(([id, ref]) => [ref, id]));
  const reverseEvidence = new Map([...evidenceRefs].map(([id, ref]) => [ref, id]));
  const entityFields = new Set(['entityId', 'protagonistEntityId', 'existingTargetEntityId']);
  const entityLists = new Set(['selectedEntityIds', 'requiredSelection']);
  const transform = (value, entities, evidence, field = '') => {
    if (typeof value === 'string') {
      if (entityFields.has(field) || entityLists.has(field)) return entities.get(value) ?? value;
      if (field === 'evidenceId' || field === 'evidenceIds' || field === 'occurrenceEvidenceIds') return evidence.get(value) ?? value;
      return value;
    }
    if (Array.isArray(value)) return value.map(item => transform(item, entities, evidence, field));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transform(item, entities, evidence, key)]));
  };
  return { input: { ...transform(input, entityRefs, evidenceRefs), referenceFormat: 'local-short-v1' },
    expand: output => transform(output, reverseEntities, reverseEvidence) };
}
