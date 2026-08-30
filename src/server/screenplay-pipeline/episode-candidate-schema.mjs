import { createHash } from 'node:crypto';

export const EPISODE_CANDIDATE_CATEGORIES = Object.freeze([
  'characters', 'extras', 'scenes', 'props', 'creatures'
]);
export const EPISODE_CANDIDATE_TEMPLATE_REVISION = 'episode-visual-form-candidates-v1';

const evidenceSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    sceneIndex: { type: 'integer', minimum: 1 },
    startByte: { type: 'integer', minimum: 0 },
    endByte: { type: 'integer', minimum: 1 },
    text: { type: 'string', minLength: 1, maxLength: 16384 }
  },
  required: ['sceneIndex', 'startByte', 'endByte', 'text']
});

export const episodeCandidateOutputSchema = ({ episodeIndex, category, sourceFingerprint }) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `https://ka.local/schemas/episode-visual-form-candidates/${category}/v1`,
  type: 'object',
  additionalProperties: false,
  properties: {
    episodeIndex: { type: 'integer', const: episodeIndex },
    category: { type: 'string', const: category },
    sourceFingerprint: { type: 'string', const: sourceFingerprint },
    candidates: {
      type: 'array',
      maxItems: 1000,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          proposedName: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
          visualForm: { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S' },
          evidence: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: evidenceSchema
          }
        },
        required: ['proposedName', 'visualForm', 'evidence']
      }
    }
  },
  required: ['episodeIndex', 'category', 'sourceFingerprint', 'candidates']
});

export const jsonSha256 = (value) => createHash('sha256')
  .update(JSON.stringify(value), 'utf8')
  .digest('hex');

