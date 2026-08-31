import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { exactKeys, sameJson } from './first-merge-contracts.mjs';
import { withIdentitySealPublication } from './merge-lock-execution.mjs';
import {
  findOperationRevision,
  readBoundedImmutableJson,
  SHA256_PATTERN,
  UUID_PATTERN
} from './immutable-json-store-support.mjs';

const REFERENCE_KEYS = ['sealHash', 'sealId'];
const DRAFT_REFERENCE_KEYS = ['draftHash', 'revisionId'];
const PARTITION_REFERENCE_KEYS = ['partitionHash', 'revisionId'];
const CATALOG_REFERENCE_KEYS = ['assetsSha256', 'publicationId'];
const ASSET_KEYS = [
  'appearanceCount', 'assetId', 'assetName', 'candidateIds', 'category', 'draftAssetId',
  'sourceOrder'
];
const REVISION_KEYS = [
  'assets', 'catalogReference', 'kind', 'operationId', 'planHash', 'sealHash', 'sealId', 'sourceDraft',
  'sourcePartition', 'version'
];

const revisionPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  sealId: value.sealId,
  operationId: value.operationId,
  planHash: value.planHash,
  catalogReference: value.catalogReference,
  sourceDraft: value.sourceDraft,
  sourcePartition: value.sourcePartition,
  assets: value.assets
});

const validateReference = (value) => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sealId ?? '') || !SHA256_PATTERN.test(value.sealHash ?? '')) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 引用无效');
  }
  return structuredClone(value);
};

const validateCatalogReference = (value, errorCode) => {
  if (value !== null && (!exactKeys(value, CATALOG_REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.publicationId ?? '')
    || !SHA256_PATTERN.test(value.assetsSha256 ?? ''))) {
    fail(errorCode, '正式身份 seal 的正式资产目录引用无效');
  }
};

const validateRevision = (value, expectedReference = null) => {
  if (!exactKeys(value, REVISION_KEYS)
    || value.version !== 1 || value.kind !== 'screenplay-formal-identity-seal'
    || !UUID_PATTERN.test(value.sealId ?? '') || !SHA256_PATTERN.test(value.sealHash ?? '')
    || typeof value.operationId !== 'string' || !value.operationId
    || !SHA256_PATTERN.test(value.planHash ?? '')
    || !exactKeys(value.sourceDraft, DRAFT_REFERENCE_KEYS)
    || !exactKeys(value.sourcePartition, PARTITION_REFERENCE_KEYS)
    || !Array.isArray(value.assets)) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal revision 信封无效');
  }
  validateCatalogReference(value.catalogReference, 'IDENTITY_SEAL_STATE_INVALID');
  const seenIds = new Set();
  const seenCandidates = new Set();
  for (const [offset, asset] of value.assets.entries()) {
    const token = EPISODE_CANDIDATE_CATEGORY_TOKENS[asset?.category];
    if (!exactKeys(asset, ASSET_KEYS)
      || typeof asset.draftAssetId !== 'string' || !asset.draftAssetId
      || typeof asset.assetName !== 'string' || !asset.assetName.trim()
      || !token || !new RegExp(`^${token}-[0-9]{3,}$`, 'u').test(asset.assetId ?? '')
      || seenIds.has(asset.assetId)
      || asset.sourceOrder !== offset + 1
      || !Number.isSafeInteger(asset.appearanceCount) || asset.appearanceCount < 1
      || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
      fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 视觉资产字段无效');
    }
    seenIds.add(asset.assetId);
    for (const candidateId of asset.candidateIds) {
      if (typeof candidateId !== 'string' || !candidateId || seenCandidates.has(candidateId)) {
        fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 来源候选归属无效');
      }
      seenCandidates.add(candidateId);
    }
  }
  if (value.sealHash !== jsonSha256(revisionPayload(value))) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal revision 摘要无效');
  }
  const reference = { sealId: value.sealId, sealHash: value.sealHash };
  if (expectedReference !== null && !sameJson(reference, expectedReference)) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal revision 与引用不一致');
  }
  return structuredClone(value);
};

const readBoundedJson = (target) => readBoundedImmutableJson(target, {
  errorCode: 'IDENTITY_SEAL_STATE_INVALID',
  label: '正式身份 seal 持久文件'
});

export class IdentitySealStore {
  constructor(projectRoot, { maybeFault = async () => {} } = {}) {
    if (typeof maybeFault !== 'function') throw new TypeError('seal maybeFault must be a function');
    const paths = screenplayPipelinePaths(projectRoot);
    this.revisionsRoot = paths.identitySealRevisions;
    this.currentPath = paths.identitySealCurrent;
    this.precommitPath = paths.identitySealPrecommit;
    this.lockPath = paths.identitySealLock;
    this.maybeFault = maybeFault;
  }

  async #ensureStorage() { await mkdir(this.revisionsRoot, { recursive: true }); }
  #revisionPath(sealId) { return join(this.revisionsRoot, `${sealId}.json`); }

  async #readReference() {
    try { return validateReference(await readBoundedJson(this.currentPath)); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readRevision(sealId, expectedReference = null) {
    try { return validateRevision(await readBoundedJson(this.#revisionPath(sealId)), expectedReference); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #findOperation(operationId) {
    return findOperationRevision({
      revisionsRoot: this.revisionsRoot,
      operationId,
      readRevision: (sealId) => this.#readRevision(sealId),
      identityOf: ({ sealId }) => sealId,
      conflictCode: 'IDENTITY_SEAL_OPERATION_CONFLICT',
      conflictMessage: 'seal operationId 对应多个正式 revision'
    });
  }

  async #readPrecommit() {
    try {
      const value = await readBoundedJson(this.precommitPath);
      if (!exactKeys(value, [
        'catalogReference', 'kind', 'operationId', 'phase', 'planHash', 'sourceDraft',
        'sourcePartition', 'version'
      ]) || value.version !== 1 || value.kind !== 'screenplay-formal-identity-seal'
        || value.phase !== 'precommitted' || !SHA256_PATTERN.test(value.planHash ?? '')
        || !exactKeys(value.sourceDraft, DRAFT_REFERENCE_KEYS)
        || !exactKeys(value.sourcePartition, PARTITION_REFERENCE_KEYS)) {
        fail('IDENTITY_SEAL_RECOVERY_REQUIRED', '正式身份 seal precommit 无效');
      }
      validateCatalogReference(value.catalogReference, 'IDENTITY_SEAL_RECOVERY_REQUIRED');
      return value;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  #assertRequestMatches(value, request, { requireCatalogReference = true } = {}) {
    if (value.operationId !== request.operationId || value.planHash !== request.planHash
      || !sameJson(value.sourceDraft, request.sourceDraft)
      || !sameJson(value.sourcePartition, request.sourcePartition)
      || (requireCatalogReference && !sameJson(value.catalogReference, request.catalogReference))) {
      fail('IDENTITY_SEAL_OPERATION_CONFLICT', 'seal operationId 或 precommit 已绑定其他审核 revision');
    }
  }

  async #commitReference(revision) {
    const reference = { sealId: revision.sealId, sealHash: revision.sealHash };
    const current = await this.#readReference();
    if (current !== null && !sameJson(current, reference)) {
      fail('IDENTITY_SEAL_ALREADY_COMMITTED', '正式身份已经由其他 seal 提交');
    }
    if (current === null) {
      await writeJsonFileAtomic(this.currentPath, reference);
      await syncDirectoryBestEffort(dirname(this.currentPath));
    }
    return reference;
  }

  async seal(request) {
    await this.#ensureStorage();
    return withIdentitySealPublication(this.lockPath, async () => {
      const precommit = await this.#readPrecommit();
      if (precommit !== null) {
        const committed = await this.#findOperation(request.operationId);
        if (committed !== null) {
          const committedReference = { sealId: committed.sealId, sealHash: committed.sealHash };
          const alreadyCommitted = sameJson(await this.#readReference(), committedReference);
          this.#assertRequestMatches(precommit, request, {
            requireCatalogReference: !alreadyCommitted
          });
          this.#assertRequestMatches(committed, request, {
            requireCatalogReference: !alreadyCommitted
          });
          await this.#commitReference(committed);
          await rm(this.precommitPath, { force: true });
          return committed;
        }
        this.#assertRequestMatches(precommit, request);
      } else {
        const replayed = await this.#findOperation(request.operationId);
        if (replayed !== null) {
          this.#assertRequestMatches(replayed, request, { requireCatalogReference: false });
          await this.#commitReference(replayed);
          return replayed;
        }
        if (await this.#readReference() !== null) {
          fail('IDENTITY_SEAL_ALREADY_COMMITTED', '正式身份已经封存，不能重复分配 ID');
        }
        await writeJsonFileAtomic(this.precommitPath, {
          version: 1,
          kind: 'screenplay-formal-identity-seal',
          phase: 'precommitted',
          operationId: request.operationId,
          planHash: request.planHash,
          catalogReference: request.catalogReference,
          sourceDraft: request.sourceDraft,
          sourcePartition: request.sourcePartition
        });
        await syncDirectoryBestEffort(dirname(this.precommitPath));
        await this.maybeFault('after_seal_precommit');
      }
      const assets = request.allocateAssets();
      const payload = {
        version: 1,
        kind: 'screenplay-formal-identity-seal',
        sealId: randomUUID(),
        operationId: request.operationId,
        planHash: request.planHash,
        catalogReference: request.catalogReference,
        sourceDraft: request.sourceDraft,
        sourcePartition: request.sourcePartition,
        assets
      };
      const revision = { ...payload, sealHash: jsonSha256(payload) };
      validateRevision(revision);
      await publishJsonExclusive(this.#revisionPath(revision.sealId), revision);
      await syncDirectoryBestEffort(this.revisionsRoot);
      await this.maybeFault('after_seal_revision_installed');
      await this.#commitReference(revision);
      await this.maybeFault('after_seal_commit');
      await rm(this.precommitPath, { force: true });
      await syncDirectoryBestEffort(dirname(this.precommitPath));
      return revision;
    });
  }

  async readCurrent() {
    await this.#ensureStorage();
    return withIdentitySealPublication(this.lockPath, async () => {
      const reference = await this.#readReference();
      if (reference === null) {
        if (await this.#readPrecommit() !== null) {
          fail('IDENTITY_SEAL_RECOVERY_REQUIRED', '正式身份 seal 已 precommit，必须先恢复原 operation');
        }
        return null;
      }
      const revision = await this.#readRevision(reference.sealId, reference);
      if (revision === null) fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 CURRENT revision 缺失');
      return revision;
    });
  }
}
