import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  createCurrentFormalAssetsDocument,
  readCurrentFormalAssetsFile
} from '../../../engine/scripts/lib/formal-assets-contract.mjs';
import {
  recoverPendingTransaction,
  transactionalCommitJson
} from '../../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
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
const ASSET_KEYS = [
  'appearanceCount', 'appearanceSetting', 'assetId', 'assetName', 'candidateIds', 'category',
  'draftAssetId', 'sourceOrder'
];
const REVISION_KEYS = [
  'assets', 'kind', 'operationId', 'planHash', 'sealHash', 'sealId', 'sourceDraft',
  'sourcePartition', 'version'
];
const PRECOMMIT_KEYS = [
  'kind', 'operationId', 'phase', 'planHash', 'sourceDraft', 'sourcePartition', 'version'
];

const revisionPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  sealId: value.sealId,
  operationId: value.operationId,
  planHash: value.planHash,
  sourceDraft: value.sourceDraft,
  sourcePartition: value.sourcePartition,
  assets: value.assets
});

const formalAssetsForRevision = (revision) => createCurrentFormalAssetsDocument(
  revision.assets.map((asset) => ({
    assetId: asset.assetId,
    category: asset.category,
    assetName: asset.assetName,
    appearanceSetting: asset.appearanceSetting,
    appearanceCount: asset.appearanceCount,
    sourceOrder: asset.sourceOrder
  }))
);

const formalIdentityProjection = (document) => createCurrentFormalAssetsDocument(
  document.assets.map((asset) => ({
    assetId: asset.assetId,
    category: asset.category,
    assetName: asset.assetName,
    appearanceSetting: asset.appearanceSetting,
    appearanceCount: asset.appearanceCount,
    sourceOrder: asset.sourceOrder
  }))
);

const formalIdentityMatchesRevision = (document, revision) => sameJson(
  formalIdentityProjection(document),
  formalAssetsForRevision(revision)
);

const validateReference = (value) => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sealId ?? '') || !SHA256_PATTERN.test(value.sealHash ?? '')) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 引用无效');
  }
  return structuredClone(value);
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
  const seenIds = new Set();
  const seenCandidates = new Set();
  for (const [offset, asset] of value.assets.entries()) {
    const token = EPISODE_CANDIDATE_CATEGORY_TOKENS[asset?.category];
    if (!exactKeys(asset, ASSET_KEYS)
      || typeof asset.draftAssetId !== 'string' || !asset.draftAssetId
      || typeof asset.assetName !== 'string' || !asset.assetName.trim()
      || typeof asset.appearanceSetting !== 'string'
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
    this.cacheRoot = dirname(paths.formalAssets);
    this.revisionsRoot = paths.identitySealRevisions;
    this.currentPath = paths.identitySealCurrent;
    this.precommitPath = paths.identitySealPrecommit;
    this.lockPath = paths.identitySealLock;
    this.formalAssetsPath = paths.formalAssets;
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
      if (!exactKeys(value, PRECOMMIT_KEYS)
        || value.version !== 1 || value.kind !== 'screenplay-formal-identity-seal'
        || value.phase !== 'precommitted' || !SHA256_PATTERN.test(value.planHash ?? '')
        || !exactKeys(value.sourceDraft, DRAFT_REFERENCE_KEYS)
        || !exactKeys(value.sourcePartition, PARTITION_REFERENCE_KEYS)) {
        fail('IDENTITY_SEAL_RECOVERY_REQUIRED', '正式身份 seal precommit 无效');
      }
      return value;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  #assertRequestMatches(value, request) {
    if (value.operationId !== request.operationId || value.planHash !== request.planHash
      || !sameJson(value.sourceDraft, request.sourceDraft)
      || !sameJson(value.sourcePartition, request.sourcePartition)) {
      fail('IDENTITY_SEAL_OPERATION_CONFLICT', 'seal operationId 或 precommit 已绑定其他审核 revision');
    }
  }

  async #assertCommittedState(revision) {
    const reference = { sealId: revision.sealId, sealHash: revision.sealHash };
    const current = await this.#readReference();
    if (!sameJson(current, reference)) {
      fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 current 与 seal revision 不一致');
    }
    const formal = await readCurrentFormalAssetsFile(this.formalAssetsPath, { optional: false });
    if (!formalIdentityMatchesRevision(formal.document, revision)) {
      fail('IDENTITY_SEAL_STATE_INVALID', '当前正式资产与身份封存结果不一致');
    }
    return reference;
  }

  async #commitSealedState(revision, { installRevision }) {
    const reference = { sealId: revision.sealId, sealHash: revision.sealHash };
    const current = await this.#readReference();
    if (current !== null && !sameJson(current, reference)) {
      fail('IDENTITY_SEAL_ALREADY_COMMITTED', '正式身份已经由其他 seal 提交');
    }
    const formalDocument = formalAssetsForRevision(revision);
    const formal = await readCurrentFormalAssetsFile(this.formalAssetsPath);
    if (formal !== null && !formalIdentityMatchesRevision(formal.document, revision)) {
      fail('IDENTITY_SEAL_ALREADY_COMMITTED', '当前正式资产已经由其他流程写入');
    }
    const operations = [];
    if (installRevision) {
      operations.push({
        action: 'write-json',
        target: this.#revisionPath(revision.sealId),
        value: revision,
        expectedBeforeExists: false,
        expectedBeforeSha256: null
      });
    }
    if (current === null) {
      operations.push({
        action: 'write-json',
        target: this.currentPath,
        value: reference,
        expectedBeforeExists: false,
        expectedBeforeSha256: null
      });
    }
    if (formal === null) {
      operations.push({
        action: 'write-json',
        target: this.formalAssetsPath,
        value: formalDocument,
        expectedBeforeExists: false,
        expectedBeforeSha256: null
      });
    }
    operations.push({ action: 'delete', target: this.precommitPath });
    await transactionalCommitJson(this.cacheRoot, 'identity_seal_formal_assets', new Map(), {
      operations,
      onEvent: async (event) => {
        if (event === 'target-applied') {
          await this.maybeFault('after_seal_transaction_target_applied');
        }
      }
    });
    return reference;
  }

  async seal(request) {
    await this.#ensureStorage();
    return withIdentitySealPublication(this.lockPath, async () => {
      await recoverPendingTransaction(this.cacheRoot);
      const precommit = await this.#readPrecommit();
      if (precommit !== null) {
        const committed = await this.#findOperation(request.operationId);
        if (committed !== null) {
          this.#assertRequestMatches(precommit, request);
          this.#assertRequestMatches(committed, request);
          await this.#commitSealedState(committed, { installRevision: false });
          return committed;
        }
        this.#assertRequestMatches(precommit, request);
      } else {
        const replayed = await this.#findOperation(request.operationId);
        if (replayed !== null) {
          this.#assertRequestMatches(replayed, request);
          await this.#assertCommittedState(replayed);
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
        sourceDraft: request.sourceDraft,
        sourcePartition: request.sourcePartition,
        assets
      };
      const revision = { ...payload, sealHash: jsonSha256(payload) };
      validateRevision(revision);
      await this.#commitSealedState(revision, { installRevision: true });
      await this.maybeFault('after_seal_commit');
      return revision;
    });
  }

  async readCurrent() {
    await this.#ensureStorage();
    return withIdentitySealPublication(this.lockPath, async () => {
      await recoverPendingTransaction(this.cacheRoot);
      const reference = await this.#readReference();
      if (reference === null) {
        if (await this.#readPrecommit() !== null) {
          fail('IDENTITY_SEAL_RECOVERY_REQUIRED', '正式身份 seal 已 precommit，必须先恢复原 operation');
        }
        return null;
      }
      const revision = await this.#readRevision(reference.sealId, reference);
      if (revision === null) fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 CURRENT revision 缺失');
      await this.#assertCommittedState(revision);
      return revision;
    });
  }
}
