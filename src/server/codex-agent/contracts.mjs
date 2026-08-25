const NON_EMPTY_TEXT_SCHEMA = Object.freeze({ type: 'string', minLength: 1, maxLength: 32767 });
const WORLD_GENRE_SCHEMA = Object.freeze({ type: 'string', minLength: 1, maxLength: 120 });
const WORLD_OVERVIEW_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    genre: WORLD_GENRE_SCHEMA,
    content: NON_EMPTY_TEXT_SCHEMA
  },
  required: ['genre', 'content'],
  additionalProperties: false
});

export const resultSchema = (action) => ({
  type: 'object',
  properties: {
    completed: action === 'build-world-overview'
      ? { type: 'boolean', enum: [true] }
      : { type: 'boolean' },
    action: { type: 'string', enum: [action] },
    summary: { type: 'string', minLength: 1, maxLength: 240 },
    processedCount: action === 'build-world-overview'
      ? { type: 'integer', enum: [1] }
      : { type: 'integer', minimum: 0, maximum: 50000 },
    ...(action === 'build-world-overview' ? { worldOverview: WORLD_OVERVIEW_SCHEMA } : {})
  },
  required: [
    'completed', 'action', 'summary', 'processedCount',
    ...(action === 'build-world-overview' ? ['worldOverview'] : [])
  ],
  additionalProperties: false
});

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

// Codex structured outputs reject a subset of JSON Schema validation keywords.
// Local engine writers still enforce the complete schema after each receipt.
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
