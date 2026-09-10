import { compileMatchingSourceFragments } from './matching-source-fragments.mjs';

import { compactCoverageWireInput } from './coverage-input.mjs';
export { compactCoverageWireInput } from './coverage-input.mjs';

// Request-local references only. Durable candidate IDs, quotes, hashes and byte
// spans remain in the host's evidence store; the model decides entity/visual
// relations and does not author or return those provenance fields.
export const compactMatchingInput = (input, references = null) => {
  const texts = new Map(Object.keys(input.texts ?? {}).map((id, index) => [id, `T${index + 1}`]));
  const evidence = new Map([...new Set([...Object.keys(input.evidence ?? {}),
    ...Object.keys(input.historicalEvidence ?? {})])].map((id, index) => [id, `E${index + 1}`]));
  const sources = new Map();
  const textFields = new Set(['textId', 'settingTextId', 'visualDescriptionTextId']);
  const evidenceFields = new Set(['evidenceIds', 'occurrenceEvidenceIds', 'scriptSettingEvidenceIds']);
  const visit = (value, field = '') => {
    if (field === 'sourceFingerprint' && typeof value === 'string') {
      if (!sources.has(value)) sources.set(value, `S${sources.size + 1}`);
      return sources.get(value);
    }
    if (textFields.has(field)) return texts.get(value) ?? value;
    if (evidenceFields.has(field) && Array.isArray(value)) return value.map(id => evidence.get(id) ?? id);
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (!value || typeof value !== 'object') return value;
    const dictionary = field === 'texts' ? texts : ['evidence', 'historicalEvidence'].includes(field) ? evidence : null;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => dictionary || !['sourceSpan', 'inputFingerprint', 'rulesFingerprint'].includes(key))
      .map(([key, entry]) => [dictionary?.get(key) ?? key, visit(entry, dictionary ? '' : key)]));
  };
  const value = visit(compileMatchingSourceFragments(input));
  if (references) {
    references.sources = Object.fromEntries([...sources].map(([id, short]) => [short, id]));
    references.evidence = Object.fromEntries([...evidence].map(([id, short]) => [short, id]));
  }
  return value;
};

export function matchingOutputReferences(invocation) {
  const { prompt, outputSchema, runtimeConfig, localImagePaths, ...data } = invocation;
  const references = {};
  if (data.phase === 'association_coverage') compactCoverageWireInput(data, references);
  else if (data.texts && data.evidence) compactMatchingInput(data, references);
  return references;
}

// New answer fields may cite source/quote aliases. Preserve their exact mapping
// with the physical request so live and recovered receipts decode identically.
export function restoreMatchingReferences(output, references = {}) {
  const visit = (value, key = '') => {
    if (key === 'sourceFingerprint' && typeof value === 'string') return references.sources?.[value] ?? value;
    if (key === 'evidenceIds' && Array.isArray(value)) return value.map(id => references.evidence?.[id] ?? id);
    if (['candidateId', 'identityCandidateId', 'referenceCandidateId', 'leftCandidateId', 'rightCandidateId'].includes(key)) return references.candidates?.[value] ?? value;
    if (key === 'candidateIds' && Array.isArray(value)) return value.map(id => references.candidates?.[id] ?? id);
    if (key === 'clueId') return references.clues?.[value] ?? value;
    if (['clueIds', 'handledClueIds', 'evidenceClueIds'].includes(key) && Array.isArray(value)) return value.map(id => references.clues?.[id] ?? id);
    if (key === 'eventId') return references.events?.[value] ?? value;
    if (key === 'handledEventIds' && Array.isArray(value)) return value.map(id => references.events?.[id] ?? id);
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, visit(item, field)]));
  };
  return visit(output);
}
