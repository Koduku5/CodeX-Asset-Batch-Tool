import { episodeCrossCheckSchema } from './episode-asset-directory.mjs';

// Path-specific value schemas are only known after the review selects paths.
// Keep the review envelope small; parse JSON values and validate each against
// directedCorrectionContext before allowing any write.
export function episodeReviewCorrectionSchema(categories) {
  const schema = structuredClone(episodeCrossCheckSchema);
  const finding = schema.properties.findings.items;
  finding.properties.category.enum = categories;
  finding.properties.correction = { anyOf: [{ type: 'null' }, {
    type: 'object', additionalProperties: false, required: ['reason', 'patches'], properties: {
      reason: { type: 'string', minLength: 1, maxLength: 2000 },
      patches: { type: 'array', maxItems: 400, items: {
        type: 'object', additionalProperties: false, required: ['path', 'valueJson'], properties: {
          path: { type: 'string', minLength: 1 }, valueJson: { type: 'string', minLength: 1, maxLength: 100000 }
        }
      } }
    }
  }] };
  // Older saved findings omit correction and continue through the established
  // directed path. The host requires an explicit decision on new model calls.
  return schema;
}

export function correctionFromReview(finding) {
  return { findingId: finding.id, status: 'resolved', reason: finding.correction.reason,
    evidence: finding.evidence,
    patches: finding.correction.patches.map(({ path, valueJson }) => ({ path, value: JSON.parse(valueJson) })) };
}
