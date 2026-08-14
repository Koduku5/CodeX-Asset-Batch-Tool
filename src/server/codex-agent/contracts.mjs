const NON_EMPTY_TEXT_SCHEMA = Object.freeze({ type: 'string', minLength: 1, maxLength: 32767 });
const DEFERRED_TEXT_SCHEMA = Object.freeze({ type: ['string', 'null'], maxLength: 32767 });
const ALIAS_TEXT_SCHEMA = Object.freeze({ type: 'string', maxLength: 32767 });
const ASSET_ID_SCHEMA = Object.freeze({ type: ['string', 'null'], minLength: 1, maxLength: 128 });
const ASSET_COMMON_PROPERTIES = Object.freeze({
  assetId: ASSET_ID_SCHEMA,
  assetName: NON_EMPTY_TEXT_SCHEMA,
  productionNotes: DEFERRED_TEXT_SCHEMA,
  scriptSetting: NON_EMPTY_TEXT_SCHEMA,
  inferenceBasis: DEFERRED_TEXT_SCHEMA,
  aliases: { type: 'array', items: ALIAS_TEXT_SCHEMA, maxItems: 100 },
  firstRequiredEpisode: { type: 'integer', minimum: 1, maximum: 10000 },
  firstRequiredOrder: { type: 'integer', minimum: 1, maximum: 10000 }
});

const assetRecordSchema = (withFaction) => {
  const properties = {
    ...ASSET_COMMON_PROPERTIES,
    ...(withFaction ? { faction: NON_EMPTY_TEXT_SCHEMA } : {})
  };
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false
  };
};

const analysisSchema = (episode) => ({
  type: 'object',
  properties: {
    source: { type: 'string', minLength: 1, maxLength: 1024 },
    episode: { type: 'integer', ...(Number.isInteger(episode) ? { enum: [episode] } : { minimum: 1, maximum: 10000 }) },
    scriptAnalysis: {
      type: 'array',
      items: {
        type: 'object',
        properties: { item: NON_EMPTY_TEXT_SCHEMA, content: NON_EMPTY_TEXT_SCHEMA },
        required: ['item', 'content'],
        additionalProperties: false
      },
      maxItems: 10000
    },
    assets: {
      type: 'object',
      properties: {
        characters: { type: 'array', items: assetRecordSchema(true), maxItems: 10000 },
        creatures: { type: 'array', items: assetRecordSchema(true), maxItems: 10000 },
        extras: { type: 'array', items: assetRecordSchema(true), maxItems: 10000 },
        scenes: { type: 'array', items: assetRecordSchema(false), maxItems: 10000 },
        props: { type: 'array', items: assetRecordSchema(false), maxItems: 10000 }
      },
      required: ['characters', 'creatures', 'extras', 'scenes', 'props'],
      additionalProperties: false
    },
    exclusions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { item: NON_EMPTY_TEXT_SCHEMA, reason: NON_EMPTY_TEXT_SCHEMA },
        required: ['item', 'reason'],
        additionalProperties: false
      },
      maxItems: 10000
    }
  },
  required: ['source', 'episode', 'scriptAnalysis', 'assets', 'exclusions'],
  additionalProperties: false
});

export const resultSchema = (action, episode = null) => ({
  type: 'object',
  properties: {
    completed: action === 'analyze-screenplay'
      ? { type: 'boolean', enum: [true] }
      : { type: 'boolean' },
    action: { type: 'string', enum: [action] },
    summary: { type: 'string', minLength: 1, maxLength: 240 },
    processedCount: { type: 'integer', minimum: 0, maximum: action === 'classify-prompt-branches' ? 50000 : 10000 },
    ...(action === 'analyze-screenplay' ? { analysis: analysisSchema(episode) } : {}),
    ...(action === 'build-world-overview' ? { worldOverview: NON_EMPTY_TEXT_SCHEMA } : {})
  },
  required: [
    'completed', 'action', 'summary', 'processedCount',
    ...(action === 'analyze-screenplay' ? ['analysis'] : []),
    ...(action === 'build-world-overview' ? ['worldOverview'] : [])
  ],
  additionalProperties: false
});

const enumText = (values) => ({ type: 'string', enum: [...values] });
const evidenceIdsSchema = (blockIds) => ({
  type: 'array', minItems: 1, maxItems: 100,
  items: enumText(blockIds), uniqueItems: true
});

const candidateRecordSchema = ({ category, blockIds, rules }) => {
  const properties = {
    proposedName: NON_EMPTY_TEXT_SCHEMA,
    aliases: { type: 'array', items: ALIAS_TEXT_SCHEMA, maxItems: 100 },
    scriptSetting: NON_EMPTY_TEXT_SCHEMA,
    mentions: {
      type: 'array', minItems: 1, maxItems: 500,
      items: {
        type: 'object',
        properties: {
          surface: NON_EMPTY_TEXT_SCHEMA,
          sceneAnchorBlockId: enumText(blockIds),
          presence: enumText(rules.presenceValues),
          evidenceBlockIds: evidenceIdsSchema(blockIds)
        },
        required: ['surface', 'sceneAnchorBlockId', 'presence', 'evidenceBlockIds'],
        additionalProperties: false
      }
    },
    explicitIdentityLinks: {
      type: 'array', maxItems: 100,
      items: {
        type: 'object',
        properties: {
          relation: enumText(rules.explicitRelations),
          targetText: NON_EMPTY_TEXT_SCHEMA,
          evidenceBlockIds: evidenceIdsSchema(blockIds)
        },
        required: ['relation', 'targetText', 'evidenceBlockIds'],
        additionalProperties: false
      }
    },
    firstRequiredOrder: { type: 'integer', minimum: 1, maximum: 10000 },
    ...(['characters', 'creatures', 'extras'].includes(category)
      ? { faction: NON_EMPTY_TEXT_SCHEMA } : {})
  };
  return {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false
  };
};

export const candidateResultSchema = ({ episode, source, blockIds, rules }) => {
  const categories = ['characters', 'creatures', 'extras', 'scenes', 'props'];
  const analysisProperties = {
    source: { type: 'string', enum: [source] },
    episode: { type: 'integer', enum: [episode] },
    scriptAnalysis: {
      type: 'array', maxItems: 10000,
      items: {
        type: 'object',
        properties: { item: NON_EMPTY_TEXT_SCHEMA, content: NON_EMPTY_TEXT_SCHEMA },
        required: ['item', 'content'], additionalProperties: false
      }
    },
    candidates: {
      type: 'object',
      properties: Object.fromEntries(categories.map((category) => [category, {
        type: 'array', maxItems: 10000,
        items: candidateRecordSchema({ category, blockIds, rules })
      }])),
      required: categories, additionalProperties: false
    },
    exclusions: {
      type: 'array', maxItems: 10000,
      items: {
        type: 'object',
        properties: {
          item: NON_EMPTY_TEXT_SCHEMA, reason: NON_EMPTY_TEXT_SCHEMA,
          evidenceBlockIds: evidenceIdsSchema(blockIds)
        },
        required: ['item', 'reason', 'evidenceBlockIds'], additionalProperties: false
      }
    }
  };
  return {
    type: 'object',
    properties: {
      completed: { type: 'boolean', enum: [true] },
      action: { type: 'string', enum: ['extract-episode-candidates'] },
      summary: { type: 'string', minLength: 1, maxLength: 240 },
      processedCount: { type: 'integer', enum: [1] },
      analysis: {
        type: 'object', properties: analysisProperties,
        required: Object.keys(analysisProperties), additionalProperties: false
      }
    },
    required: ['completed', 'action', 'summary', 'processedCount', 'analysis'],
    additionalProperties: false
  };
};

export const coreferenceDecisionSchema = (casePackage) => {
  const candidateIds = casePackage.candidates.map((candidate) => candidate.candidateId);
  const candidateNames = [...new Set(casePackage.candidates.flatMap(
    (candidate) => [candidate.proposedName, ...candidate.aliases]
  ))];
  const evidenceIds = [...new Set(casePackage.candidates.flatMap(
    (candidate) => candidate.evidence.map((item) => item.blockId)
  ))];
  const candidateSet = {
    type: 'array', minItems: 1, maxItems: candidateIds.length,
    items: enumText(candidateIds), uniqueItems: true
  };
  const visualFormProperties = {
    candidateIds: candidateSet,
    canonicalCandidateId: enumText(candidateIds),
    canonicalName: enumText(candidateNames),
    supportingEvidenceIds: evidenceIdsSchema(evidenceIds)
  };
  const entityProperties = {
    candidateIds: candidateSet,
    canonicalCandidateId: enumText(candidateIds),
    canonicalName: enumText(candidateNames),
    supportingEvidenceIds: evidenceIdsSchema(evidenceIds),
    visualForms: {
      type: 'array', minItems: 1, maxItems: candidateIds.length,
      items: {
        type: 'object', properties: visualFormProperties,
        required: Object.keys(visualFormProperties), additionalProperties: false
      }
    }
  };
  const decisionProperties = {
    caseId: { type: 'string', enum: [casePackage.caseId] },
    entities: {
      type: 'array', maxItems: candidateIds.length,
      items: {
        type: 'object', properties: entityProperties,
        required: Object.keys(entityProperties), additionalProperties: false
      }
    },
    uncertainCandidates: {
      type: 'array', maxItems: candidateIds.length,
      items: {
        type: 'object',
        properties: {
          candidateId: enumText(candidateIds),
          supportingEvidenceIds: evidenceIdsSchema(evidenceIds)
        },
        required: ['candidateId', 'supportingEvidenceIds'], additionalProperties: false
      }
    }
  };
  return {
    type: 'object', properties: decisionProperties,
    required: Object.keys(decisionProperties), additionalProperties: false
  };
};

export const visualSpecResultSchema = (request) => ({
  type: 'object',
  properties: {
    completed: { type: 'boolean' },
    action: { type: 'string', enum: ['complete-asset-visual-specs'] },
    summary: { type: 'string', minLength: 1, maxLength: 240 },
    processedCount: { type: 'integer', enum: [1] },
    assetId: { type: 'string', enum: [request.asset.assetId] },
    requestToken: { type: 'string', enum: [request.requestToken] },
    productionNotes: NON_EMPTY_TEXT_SCHEMA,
    inferenceBasis: NON_EMPTY_TEXT_SCHEMA
  },
  required: [
    'completed', 'action', 'summary', 'processedCount', 'assetId', 'requestToken',
    'productionNotes', 'inferenceBasis'
  ],
  additionalProperties: false
});

const SDK_UNSUPPORTED_ANALYSIS_KEYWORDS = new Set([
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'uniqueItems'
]);
const BLOCK_ID_ENUM_VALUE = /^EP[0-9]{4}-B[0-9]{5}$/u;

export const analysisSdkSchema = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return Array.isArray(value) ? value.map((item) => analysisSdkSchema(item)) : value;
  }
  const enumOccurrences = new Map();
  const collectEnums = (nested) => {
    if (Array.isArray(nested)) {
      nested.forEach(collectEnums);
      return;
    }
    if (nested === null || typeof nested !== 'object') return;
    if (Array.isArray(nested.enum) && nested.enum.length > 0
      && nested.enum.every((item) => typeof item === 'string')) {
      const key = JSON.stringify(nested.enum);
      const current = enumOccurrences.get(key);
      enumOccurrences.set(key, {
        count: (current?.count ?? 0) + 1,
        values: current?.values ?? [...nested.enum]
      });
    }
    Object.values(nested).forEach(collectEnums);
  };
  collectEnums(value);

  const existingDefinitionNames = new Set(
    value.$defs && typeof value.$defs === 'object' && !Array.isArray(value.$defs)
      ? Object.keys(value.$defs) : []
  );
  const definitions = new Map();
  const definitionName = (values) => {
    const key = JSON.stringify(values);
    if (definitions.has(key)) return definitions.get(key).name;
    const blockIds = values.every((item) => BLOCK_ID_ENUM_VALUE.test(item));
    const prefix = blockIds ? 'blockId' : 'enumValues';
    let suffix = 1;
    let name = prefix;
    while (existingDefinitionNames.has(name)) {
      suffix += 1;
      name = `${prefix}${suffix}`;
    }
    existingDefinitionNames.add(name);
    definitions.set(key, { name, values: [...values] });
    return name;
  };
  const shouldReferenceEnum = (nested) => Array.isArray(nested?.enum)
    && nested.enum.length > 0
    && nested.enum.every((item) => typeof item === 'string')
    && (nested.enum.every((item) => BLOCK_ID_ENUM_VALUE.test(item))
      || enumOccurrences.get(JSON.stringify(nested.enum))?.count > 1);
  const transform = (nested) => {
    if (Array.isArray(nested)) return nested.map(transform);
    if (nested === null || typeof nested !== 'object') return nested;
    if (shouldReferenceEnum(nested)) {
      return { $ref: `#/$defs/${definitionName(nested.enum)}` };
    }
    return Object.fromEntries(
      Object.entries(nested)
        .filter(([key]) => !SDK_UNSUPPORTED_ANALYSIS_KEYWORDS.has(key))
        .map(([key, child]) => [key, transform(child)])
    );
  };
  const transformed = transform(value);
  if (!definitions.size) return transformed;
  transformed.$defs = {
    ...(transformed.$defs ?? {}),
    ...Object.fromEntries([...definitions.values()].map(({ name, values }) => [
      name, { type: 'string', enum: values }
    ]))
  };
  return transformed;
};
