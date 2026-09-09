import { compileMatchingSourceFragments } from './matching-source-fragments.mjs';

// Request-local references only. Durable candidate IDs, quotes, hashes and byte
// spans remain in the host's evidence store; the model decides entity/visual
// relations and does not author or return those provenance fields.
export const compactMatchingInput = input => {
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
  return visit(compileMatchingSourceFragments(input));
};
