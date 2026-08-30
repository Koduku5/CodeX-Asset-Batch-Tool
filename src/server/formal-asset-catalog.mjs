import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';

import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const FORMAL_ASSET_CATEGORIES = new Set([
  'characters',
  'extras',
  'scenes',
  'props',
  'creatures'
]);
const FORMAL_ASSET_KEYS = [
  'appearanceCount',
  'assetId',
  'assetName',
  'category',
  'productionNotes',
  'scriptSetting',
  'sourceOrder'
];
const revisionFilename = (publicationId) => `${publicationId}.json`;

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const readJson = async (target) => JSON.parse(await readFile(target, 'utf8'));

const referencesMatch = (left, right) => left === null
  ? right === null
  : right !== null
    && left.publicationId === right.publicationId
    && left.assetsSha256 === right.assetsSha256;

export class FormalAssetCatalogError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FormalAssetCatalogError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new FormalAssetCatalogError(code, message);
};

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonBlankText = (value, maxLength) => typeof value === 'string'
  && value === value.trim()
  && value.length > 0
  && value.length <= maxLength
  && !/[\u0000-\u001f\u007f]/u.test(value);

const normalizeCandidate = (candidate) => {
  if (!isRecord(candidate)
    || !['internal', 'external'].includes(candidate.source)
    || !Array.isArray(candidate.assets)) {
    fail('FORMAL_ASSET_CANDIDATE_INVALID', '正式资产 publication candidate 结构无效');
  }
  const seenAssetIds = new Set();
  const assets = candidate.assets.map((asset) => {
    if (!isRecord(asset)
      || Object.keys(asset).sort().join('\0') !== FORMAL_ASSET_KEYS.join('\0')
      || !isNonBlankText(asset.assetId, 128)
      || !isNonBlankText(asset.assetName, 256)
      || !isNonBlankText(asset.productionNotes, 32_768)
      || !Number.isInteger(asset.sourceOrder)
      || asset.sourceOrder < 1) {
      fail('FORMAL_ASSET_RECORD_INCOMPLETE', '正式视觉资产记录缺少完整最小字段');
    }
    if (!FORMAL_ASSET_CATEGORIES.has(asset.category)) {
      fail('FORMAL_ASSET_CATEGORY_INVALID', '正式视觉资产类别无效');
    }
    const internalFieldsValid = candidate.source !== 'internal'
      || (isNonBlankText(asset.scriptSetting, 32_768)
        && Number.isInteger(asset.appearanceCount)
        && asset.appearanceCount >= 0);
    const externalFieldsValid = candidate.source !== 'external'
      || ((asset.scriptSetting === null
          || (typeof asset.scriptSetting === 'string' && asset.scriptSetting.length <= 32_768))
        && (asset.appearanceCount === null
          || (Number.isInteger(asset.appearanceCount) && asset.appearanceCount >= 0)));
    if (!internalFieldsValid || !externalFieldsValid) {
      fail('FORMAL_ASSET_RECORD_INCOMPLETE', '正式视觉资产来源必填字段不完整');
    }
    if (seenAssetIds.has(asset.assetId)) {
      fail('FORMAL_ASSET_DUPLICATE_ID', '正式资产 ID 在目录内必须全局唯一');
    }
    seenAssetIds.add(asset.assetId);
    return Object.freeze({
      assetId: asset.assetId,
      category: asset.category,
      assetName: asset.assetName,
      productionNotes: asset.productionNotes,
      scriptSetting: asset.scriptSetting,
      appearanceCount: asset.appearanceCount,
      sourceOrder: asset.sourceOrder
    });
  });
  return Object.freeze({ source: candidate.source, assets: Object.freeze(assets) });
};

export class FormalAssetCatalog {
  constructor(catalogRoot) {
    if (typeof catalogRoot !== 'string' || !path.isAbsolute(catalogRoot)) {
      throw new TypeError('FormalAssetCatalog root must be an absolute path');
    }
    this.catalogRoot = path.resolve(catalogRoot);
    this.revisionsRoot = path.join(this.catalogRoot, 'revisions');
    this.currentPath = path.join(this.catalogRoot, 'CURRENT');
    this.publicationTail = Promise.resolve();
  }

  async #ensureStorage() {
    await mkdir(this.revisionsRoot, { recursive: true });
  }

  async readCurrent() {
    let reference;
    try {
      reference = await readJson(this.currentPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    return this.readRevision(reference);
  }

  async readRevision(reference) {
    const revision = await readJson(path.join(
      this.revisionsRoot,
      revisionFilename(reference.publicationId)
    ));
    if (revision.reference.assetsSha256 !== reference.assetsSha256) {
      throw new Error('Formal asset revision reference does not match its content');
    }
    return revision;
  }

  async #publish(candidate, expectedCurrentRef, operationId) {
    const normalized = normalizeCandidate(candidate);
    await this.#ensureStorage();
    const current = await this.readCurrent();
    if (!referencesMatch(expectedCurrentRef, current?.reference ?? null)) {
      throw new FormalAssetCatalogError(
        'FORMAL_ASSET_CURRENT_MISMATCH',
        '正式资产目录已由其他 publication 更新'
      );
    }
    const publicationId = randomUUID();
    const reference = Object.freeze({
      publicationId,
      assetsSha256: sha256(JSON.stringify(normalized.assets))
    });
    const revision = {
      version: 1,
      kind: 'formal-asset-catalog-revision',
      reference,
      source: normalized.source,
      operationId,
      assets: normalized.assets
    };
    const revisionPath = path.join(this.revisionsRoot, revisionFilename(publicationId));
    const handle = await open(revisionPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(revision, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.readRevision(reference);
    await writeJsonFileAtomic(this.currentPath, reference);
    return reference;
  }

  async publish(candidate, expectedCurrentRef, operationId) {
    const publication = this.publicationTail
      .catch(() => {})
      .then(() => this.#publish(candidate, expectedCurrentRef, operationId));
    this.publicationTail = publication;
    return publication;
  }
}
