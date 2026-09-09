// Short request-local references replace opaque hashes, never source text or names.
// Persisted assessments are restored to canonical references before validation.
export function packNarrativeInput(input) {
  const forms = new Map(input.forms.map((form, index) => [form.formId, `F${index + 1}`]));
  const entities = new Map([...new Set(input.forms.map(form => form.entityId)
    .concat(input.events.flatMap(event => [...event.entityIds, ...(event.possibleEntityIds ?? [])])))]
    .map((id, index) => [id, `E${index + 1}`]));
  const events = new Map(input.events.map((event, index) => [event.eventId, `N${index + 1}`]));
  const evidence = new Map(input.evidence.map((quote, index) => [quote.evidenceId, `Q${index + 1}`]));
  const ids = (values, mapping) => values.map(id => mapping.get(id) ?? id);
  const payload = {
    sourceFingerprint: input.sourceFingerprint,
    forms: input.forms.map(({ formId, entityId, candidateIds: _candidateIds, evidenceIds, ...form }) => ({
      ...form, formId: forms.get(formId), entityId: entities.get(entityId), evidenceIds: ids(evidenceIds, evidence)
    })),
    events: input.events.map(({ eventId, entityIds, possibleEntityIds, participants, evidenceIds, ...event }) => ({
      ...event, eventId: events.get(eventId), entityIds: ids(entityIds, entities),
      possibleEntityIds: ids(possibleEntityIds ?? [], entities), evidenceIds: ids(evidenceIds, evidence),
      participants: participants.map(({ evidenceIds, possibleEntityIds, ...participant }) => ({
        ...participant, entityId: entities.get(participant.entityId) ?? null,
        possibleEntityIds: ids(possibleEntityIds ?? [], entities), evidenceIds: ids(evidenceIds ?? [], evidence)
      }))
    })),
    evidence: input.evidence.map(({ evidenceId, sourceFingerprint: _source, location: _location, ...quote }) => ({
      evidenceId: evidence.get(evidenceId), ...quote
    })),
    sceneDirectory: input.sceneDirectory
  };
  const reverse = mapping => new Map([...mapping].map(([original, local]) => [local, original]));
  const originalForms = reverse(forms), originalEvents = reverse(events), originalEvidence = reverse(evidence);
  const restore = (id, mapping) => {
    if (!mapping.has(id)) throw new Error('重要性回执引用了本次请求之外的编号');
    return mapping.get(id);
  };
  return { payload, restore(output) {
    return { ...output,
      assessments: output.assessments.map(item => ({ ...item,
        formId: restore(item.formId, originalForms), evidenceIds: item.evidenceIds.map(id => restore(id, originalEvidence)) })),
      links: output.links.map(link => ({ ...link,
        fromEventId: restore(link.fromEventId, originalEvents), toEventId: restore(link.toEventId, originalEvents),
        evidenceIds: link.evidenceIds.map(id => restore(id, originalEvidence)) }))
    };
  } };
}
