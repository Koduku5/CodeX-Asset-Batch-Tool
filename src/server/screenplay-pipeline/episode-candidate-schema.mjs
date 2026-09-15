import { createHash } from 'node:crypto';
import { fail } from './contracts.mjs';
import { personFactsSchema } from './person-facts.mjs';
import { visualScopeSchema } from './directory-visual-scope.mjs';

export const EPISODE_CANDIDATE_CATEGORIES = Object.freeze([
  'characters', 'extras', 'scenes', 'props', 'creatures'
]);
export const EPISODE_CANDIDATE_CATEGORY_TOKENS = Object.freeze({
  characters: 'CHAR', extras: 'CROWD', scenes: 'SCENE', props: 'PROP', creatures: 'CREATURE'
});
export const CURRENT_EPISODE_SCHEMA_VERSION = 16;
export const episodeExtractionTasks = () => ['people', 'scenes', 'props', 'creatures'];

const occurrenceFactSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    sceneIndex: { type: 'integer', minimum: 1 },
    text: { type: 'string', minLength: 1, maxLength: 16384 }
  },
  // UTF-8 byte arithmetic is host authority and is derived from the exact quoted source text.
  // Do not leave offsets as optional properties: Codex strict structured output rejects schemas
  // whose object properties are not all required.
  required: ['sceneIndex', 'text']
});

const episodeCandidateOutputSchemaForVersion = ({
  episodeIndex, category, sourceFingerprint, version
}) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `https://ka.local/schemas/episode-visual-form-candidates/${category}/v${version}`,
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
          scriptSetting: { type: 'string', maxLength: 4000 },
          occurrenceFacts: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: occurrenceFactSchema
          }
        },
        required: ['proposedName', 'scriptSetting', 'occurrenceFacts']
      }
    }
  },
  required: ['episodeIndex', 'category', 'sourceFingerprint', 'candidates']
});

export const episodeCandidateOutputSchema = ({
  episodeIndex,
  category,
  sourceFingerprint,
  version = CURRENT_EPISODE_SCHEMA_VERSION
}) => {
  if (version !== CURRENT_EPISODE_SCHEMA_VERSION || !episodeExtractionTasks().includes(category)) {
    fail('EPISODE_CANDIDATE_SCHEMA_INVALID', '只支持当前四分类的候选结果格式');
  }
  const schema = episodeCandidateOutputSchemaForVersion({ episodeIndex, category, sourceFingerprint, version });
  const visual = structuredClone(schema.properties.candidates.items);
  visual.properties.evidence = visual.properties.occurrenceFacts;
  delete visual.properties.occurrenceFacts;
  visual.required = ['proposedName', 'scriptSetting', 'evidence'];
  visual.properties.occurrenceFacts = structuredClone(visual.properties.evidence);
  visual.required.push('occurrenceFacts');
  const evidence = { type: 'array', minItems: 1, maxItems: 100, items: occurrenceFactSchema };
  visual.properties.evidence = { ...visual.properties.evidence, minItems: 0 };
  visual.properties.visualDescription = { type: 'string', maxLength: 4000 };
  visual.properties.scriptSettingEvidence = { ...evidence, minItems: 0 };
  visual.required.push('visualDescription', 'scriptSettingEvidence');
  schema.properties.entities = {
    type: 'array', maxItems: 1000,
    items: {
      type: 'object', additionalProperties: false,
      required: ['name', 'aliases', 'evidence', 'visualForms'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 200 },
        aliases: { type: 'array', maxItems: 100, items: {
          type: 'object', additionalProperties: false, required: ['name', 'evidence'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 200 }, evidence }
        } },
        evidence: { ...evidence, minItems: 0 },
        visualForms: { type: 'array', minItems: 1, maxItems: 100, items: visual }
      }
    }
  };
  delete schema.properties.candidates;
  if (category === 'people') {
    schema.properties.entities.items.properties.category = { type: 'string', enum: ['characters', 'extras'] };
    schema.properties.entities.items.properties.subjectKind = { type: 'string', enum: ['individual', 'group', 'unknown'] };
    schema.properties.entities.items.required.push('category', 'subjectKind');
    Object.assign(schema.properties.entities.items.properties, personFactsSchema(evidence, CURRENT_EPISODE_SCHEMA_VERSION));
    schema.properties.entities.items.required.push('identityFacts', 'relationships');
  }
  schema.properties.entities.items.properties.existingEntityId = { type: ['string', 'null'], minLength: 1 };
  schema.properties.entities.items.required.push('existingEntityId');
  schema.properties.entities.items.properties.revision = { anyOf: [{ type: 'null' }, {
    type: 'object', additionalProperties: false,
    required: ['canonicalName', 'mergeEntityIds', 'moveCandidateIds', 'evidence'], properties: {
      canonicalName: { type: ['string', 'null'], minLength: 1, maxLength: 200 },
      mergeEntityIds: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1 } },
      moveCandidateIds: { type: 'array', maxItems: 1000, items: { type: 'string', minLength: 1 } }, evidence
    }
  }] };
  schema.properties.entities.items.required.push('revision');
  visual.properties.existingVisualId = { type: ['string', 'null'], minLength: 1 };
  visual.required.push('existingVisualId');
  visual.properties.visualScope = { anyOf: [visualScopeSchema(occurrenceFactSchema),
    { type: 'array', minItems: 1, maxItems: 100, items: visualScopeSchema(occurrenceFactSchema) }] };
  visual.required.push('visualScope');
  schema.required = ['episodeIndex', 'category', 'sourceFingerprint', 'entities'];
  return schema;
};

export const jsonSha256 = (value) => createHash('sha256')
  .update(JSON.stringify(value), 'utf8')
  .digest('hex');

export const episodeCandidateContext = ({ episode, normalizedText }) => Object.freeze({
  ...structuredClone(episode),
  ...(episode.labelSpan && episode.scenes.some(scene => scene.labelSpan?.startByte === episode.labelSpan.startByte) ? {
    boundaryNotes: ['与本集标题共用起点的场次是未标场次正文的证据定位段，不表示故事只有一个场景；按实际原文提取场景，证据使用所给 sceneIndex。']
  } : {}),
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
