import { isDeepStrictEqual } from 'node:util';

import { fail } from './contracts.mjs';
import { exactKeys } from './first-merge-contracts.mjs';
import {
  readBoundedImmutableJson,
  SHA256_PATTERN,
  UUID_PATTERN
} from './immutable-json-store-support.mjs';

const DOCUMENT_KEYS = ['facts', 'kind', 'sourceSeal', 'version'];
const SOURCE_SEAL_KEYS = ['sealHash', 'sealId'];
const FACT_KEYS = [
  'assetId', 'assetName', 'category', 'episodeIndex', 'sceneIndex', 'text'
];

export const createOccurrenceFactsDocument = (sealRevision) => {
  const sourceSeal = {
    sealId: sealRevision?.sealId,
    sealHash: sealRevision?.sealHash
  };
  if (!exactKeys(sourceSeal, SOURCE_SEAL_KEYS)
    || !UUID_PATTERN.test(sourceSeal.sealId ?? '')
    || !SHA256_PATTERN.test(sourceSeal.sealHash ?? '')
    || !Array.isArray(sealRevision?.assets)
    || !Array.isArray(sealRevision?.occurrenceFacts)) {
    fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实来源封存无效');
  }
  const assets = new Map(sealRevision.assets.map((asset) => [asset.assetId, asset]));
  const facts = sealRevision.occurrenceFacts.map((fact) => {
    const asset = assets.get(fact.assetId);
    if (!asset) fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实引用未知正式资产');
    return Object.freeze({
      assetId: fact.assetId,
      assetName: asset.assetName,
      category: asset.category,
      episodeIndex: fact.episodeIndex,
      sceneIndex: fact.sceneIndex,
      text: fact.text
    });
  });
  return Object.freeze({
    version: 1,
    kind: 'screenplay-occurrence-facts',
    sourceSeal: Object.freeze(sourceSeal),
    facts: Object.freeze(facts)
  });
};

export const validateOccurrenceFactsDocument = (value) => {
  if (!exactKeys(value, DOCUMENT_KEYS)
    || value.version !== 1 || value.kind !== 'screenplay-occurrence-facts'
    || !exactKeys(value.sourceSeal, SOURCE_SEAL_KEYS)
    || !UUID_PATTERN.test(value.sourceSeal.sealId ?? '')
    || !SHA256_PATTERN.test(value.sourceSeal.sealHash ?? '')
    || !Array.isArray(value.facts)) {
    fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实文件信封无效');
  }
  const seen = new Set();
  for (const fact of value.facts) {
    if (!exactKeys(fact, FACT_KEYS)
      || typeof fact.assetId !== 'string' || !fact.assetId
      || typeof fact.assetName !== 'string' || !fact.assetName.trim()
      || typeof fact.category !== 'string' || !fact.category
      || !Number.isSafeInteger(fact.episodeIndex) || fact.episodeIndex < 1
      || !Number.isSafeInteger(fact.sceneIndex) || fact.sceneIndex < 1
      || typeof fact.text !== 'string' || !fact.text.trim()) {
      fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实条目无效');
    }
    const key = `${fact.assetId}\0${fact.episodeIndex}\0${fact.sceneIndex}\0${fact.text}`;
    if (seen.has(key)) fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实存在重复条目');
    seen.add(key);
  }
  return true;
};

export const readOccurrenceFactsDocument = async (target, { optional = true } = {}) => {
  let value;
  try {
    value = await readBoundedImmutableJson(target, {
      errorCode: 'OCCURRENCE_FACTS_STATE_INVALID',
      label: '出场事实文件'
    });
  } catch (error) {
    if (error?.code === 'ENOENT' && optional) return null;
    throw error;
  }
  validateOccurrenceFactsDocument(value);
  return structuredClone(value);
};

export const occurrenceFactsMatchSeal = (document, sealRevision) => (
  isDeepStrictEqual(document, createOccurrenceFactsDocument(sealRevision))
);
