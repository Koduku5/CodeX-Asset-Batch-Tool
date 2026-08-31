import { createHash } from 'node:crypto';

export const EPISODE_CANDIDATE_CATEGORIES = Object.freeze([
  'characters', 'extras', 'scenes', 'props', 'creatures'
]);
export const EPISODE_CANDIDATE_CATEGORY_TOKENS = Object.freeze({
  characters: 'CHAR', extras: 'CROWD', scenes: 'SCENE', props: 'PROP', creatures: 'CREATURE'
});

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
  $id: `https://ka.local/schemas/episode-visual-form-candidates/${category}/v2`,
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
          appearanceSetting: { type: 'string', maxLength: 4000 },
          evidence: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: evidenceSchema
          }
        },
        required: ['proposedName', 'appearanceSetting', 'evidence']
      }
    }
  },
  required: ['episodeIndex', 'category', 'sourceFingerprint', 'candidates']
});

export const jsonSha256 = (value) => createHash('sha256')
  .update(JSON.stringify(value), 'utf8')
  .digest('hex');

export const episodeCandidateContext = ({ episode, normalizedText }) => Object.freeze({
  ...structuredClone(episode),
  text: new TextDecoder('utf-8', { fatal: true }).decode(
    Buffer.from(normalizedText, 'utf8').subarray(
      episode.sourceSpan.startByte,
      episode.sourceSpan.endByte
    )
  )
});

export const episodeCandidateInputFingerprint = ({
  sourceFingerprint, episode, category, normalizedText
}) => createHash('sha256')
  .update('ka-episode-candidate-input-v1\0', 'utf8')
  .update(JSON.stringify({
    sourceFingerprint,
    episodeIndex: episode.episodeIndex,
    category,
    episode: episodeCandidateContext({ episode, normalizedText })
  }), 'utf8')
  .digest('hex');
