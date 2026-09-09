import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';

export const productionNoteOutputSchema = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://ka.local/schemas/production-note/v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    productionNotes: { type: 'string', minLength: 1, pattern: '\\S' }
  },
  required: ['productionNotes']
});

const validateProductionNoteOutput = new Ajv2020({
  allErrors: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  ownProperties: true,
  strict: true
}).compile(productionNoteOutputSchema);

const exactKeys = (value, keys) => value !== null && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const validateLoaded = (loaded, assetId) => {
  if (!exactKeys(loaded, ['asset']) || loaded.asset?.assetId !== assetId) {
    fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标正式资产不存在或不唯一');
  }
  return loaded.asset;
};

const canonicalProductionNotes = (value) => value.replace(/\r\n?/gu, '\n').trim();

export const productionNotesFromResponse = (response) => {
  if (!Array.isArray(response?.toolCalls) || response.toolCalls.length !== 0
    || !validateProductionNoteOutput(response.output)) {
    fail('PRODUCTION_NOTE_AGENT_OUTPUT_INVALID', '制作说明 Agent 只能返回非空 productionNotes');
  }
  return canonicalProductionNotes(response.output.productionNotes);
};

export const PRODUCTION_NOTE_WORK_UNIT_KIND = 'production_note';

export const projectProductionNoteWorkUnits = ({ route, assets }) => {
  if (!['internal_screenplay', 'external_excel'].includes(route) || !Array.isArray(assets)) {
    fail('PRODUCTION_NOTE_PROJECTION_INVALID', '制作说明待处理投影来源无效');
  }
  const pending = assets.filter((asset) => (
    typeof asset?.productionNotes !== 'string' || !asset.productionNotes.trim()
  ));
  if (route === 'external_excel') {
    if (pending.length > 0) {
      fail('PRODUCTION_NOTE_EXTERNAL_ASSET_INVALID', '外部 Excel 正式资产必须已含非空制作说明');
    }
    return Object.freeze([]);
  }
  return Object.freeze(pending.map(({ assetId }) => Object.freeze({
    kind: PRODUCTION_NOTE_WORK_UNIT_KIND,
    assetId
  })));
};

export const generateProductionNoteForAsset = async ({
  assetId,
  operationId,
  genre,
  content,
  loadFormalAsset,
  addProductionNotes,
  readPrompt,
  runProductionNoteTurn,
  attemptLimit = 6,
  authorizeNewWork = async () => {},
  authorizeCompletion = async () => {},
  commit = async (operation) => {
    await authorizeCompletion();
    return operation();
  }
}) => {
  if (typeof assetId !== 'string' || !assetId || typeof operationId !== 'string' || !operationId
    || typeof genre !== 'string' || !genre.trim()
    || typeof content !== 'string' || !content.trim()
    || typeof loadFormalAsset !== 'function' || typeof addProductionNotes !== 'function'
    || typeof readPrompt !== 'function' || typeof runProductionNoteTurn !== 'function'
    || typeof authorizeNewWork !== 'function' || typeof authorizeCompletion !== 'function'
    || typeof commit !== 'function') {
    fail('PRODUCTION_NOTE_INPUT_INVALID', '制作说明核心输入或适配器无效');
  }
  const loaded = await loadFormalAsset(assetId);
  const asset = validateLoaded(loaded, assetId);
  if (typeof asset.productionNotes === 'string' && asset.productionNotes.trim()) {
    return Object.freeze({
      status: 'already_completed',
      asset: Object.freeze(structuredClone(asset))
    });
  }
  const input = Object.freeze({
    assetId: asset.assetId,
    category: asset.category,
    assetName: asset.assetName,
    scriptSetting: asset.scriptSetting,
    ...(asset.identityFacts ? { identityFacts: structuredClone(asset.identityFacts) } : {}),
    ...(asset.relationships ? { relationships: structuredClone(asset.relationships) } : {}),
    genre: genre.trim(),
    content: content.replace(/\r\n?/gu, '\n').trim()
  });
  if (!Number.isSafeInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > 6) fail('PRODUCTION_NOTE_RETRIES_EXHAUSTED', '制作说明重试额度已耗尽');
  let productionNotes;
  let lastTurnError;
  for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
    await authorizeNewWork();
    const prompt = await readPrompt();
    await authorizeNewWork();
    try {
      const response = await runProductionNoteTurn(Object.freeze({
        input,
        prompt,
        outputSchema: structuredClone(productionNoteOutputSchema)
      }), Object.freeze({
        attempt,
        threadMode: attempt === 1 ? 'initial' : 'new_thread'
      }));
      productionNotes = productionNotesFromResponse(response);
      break;
    } catch (error) {
      if (error?.outcomeUnknown === true || ['SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_FENCE_RETIRED', 'SCREENPLAY_RUN_FENCED'].includes(error?.code)) throw error;
      lastTurnError = error;
    }
  }
  if (productionNotes === undefined) {
    fail('PRODUCTION_NOTE_RETRIES_EXHAUSTED', '制作说明重试额度已耗尽，请继续重试或取消', lastTurnError);
  }
  const expectedAsset = structuredClone(asset);
  const saved = await commit(() => addProductionNotes({
    assetId,
    operationId,
    expectedAsset,
    productionNotes
  }));
  const savedAsset = validateLoaded(saved, assetId);
  if (!isDeepStrictEqual(savedAsset, { ...expectedAsset, productionNotes })) {
    fail('PRODUCTION_NOTE_FORMAL_ASSETS_CHANGED', '制作说明保存不得改变目标字段之外的正式资产语义');
  }
  return Object.freeze({
    status: 'completed',
    asset: Object.freeze(structuredClone(savedAsset))
  });
};
