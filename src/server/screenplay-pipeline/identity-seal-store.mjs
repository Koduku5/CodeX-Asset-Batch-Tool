import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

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
import {
  createOccurrenceFactsDocument,
  occurrenceFactsMatchSeal,
  readOccurrenceFactsDocument
} from './occurrence-facts-store.mjs';

const REFERENCE_KEYS = ['sealHash', 'sealId'];
const DRAFT_REFERENCE_KEYS = ['draftHash', 'revisionId'];
const DIRECTORY_REFERENCE_KEYS = ['directoryHash', 'sourceFingerprint'];
const ASSET_KEYS = [
  'appearanceCount', 'assetId', 'assetName', 'candidateIds', 'category', 'scriptSetting',
  'draftAssetId', 'sourceOrder'
];
const REVISION_KEYS = [
  'assets', 'kind', 'occurrenceFacts', 'operationId', 'planHash', 'sealHash', 'sealId',
  'sourceDraft', 'sourceDirectory', 'version'
];
const PRECOMMIT_KEYS = [
  'kind', 'operationId', 'phase', 'planHash', 'sourceDraft', 'sourceDirectory', 'version'
];

const revisionPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  sealId: value.sealId,
  operationId: value.operationId,
  planHash: value.planHash,
  sourceDraft: value.sourceDraft,
  sourceDirectory: value.sourceDirectory,
  assets: value.assets,
  occurrenceFacts: value.occurrenceFacts
});

const validateReference = (value) => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sealId ?? '') || !SHA256_PATTERN.test(value.sealHash ?? '')) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 引用无效');
  }
  return structuredClone(value);
};

const occurrenceFactsAreValid = (value, assetIds) => {
  if (!Array.isArray(value) || value.length > 10_000) return false;
  const seen = new Set();
  for (const fact of value) {
    if (!exactKeys(fact, ['assetId', 'episodeIndex', 'sceneIndex', 'text'])
      || !assetIds.has(fact.assetId)
      || !Number.isSafeInteger(fact.episodeIndex) || fact.episodeIndex < 1
      || !Number.isSafeInteger(fact.sceneIndex) || fact.sceneIndex < 1
      || typeof fact.text !== 'string' || !fact.text.trim() || fact.text !== fact.text.trim()
      || [...fact.text].length > 16_384) return false;
    const key = `${fact.assetId}\0${fact.episodeIndex}\0${fact.sceneIndex}\0${fact.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};

const validateRevision = (value, expectedReference = null) => {
  if (!exactKeys(value, REVISION_KEYS)
    || value.version !== 2 || value.kind !== 'screenplay-formal-identity-seal'
    || !UUID_PATTERN.test(value.sealId ?? '') || !SHA256_PATTERN.test(value.sealHash ?? '')
    || typeof value.operationId !== 'string' || !value.operationId
    || !SHA256_PATTERN.test(value.planHash ?? '')
    || !exactKeys(value.sourceDraft, DRAFT_REFERENCE_KEYS)
    || !exactKeys(value.sourceDirectory, DIRECTORY_REFERENCE_KEYS)
    || !Array.isArray(value.assets) || !Array.isArray(value.occurrenceFacts)) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal revision 信封无效');
  }
  const seenIds = new Set();
  const seenCandidates = new Set();
  for (const [offset, asset] of value.assets.entries()) {
    const token = EPISODE_CANDIDATE_CATEGORY_TOKENS[asset?.category];
    if (!exactKeys(asset, ASSET_KEYS)
      || typeof asset.draftAssetId !== 'string' || !asset.draftAssetId
      || typeof asset.assetName !== 'string' || !asset.assetName.trim()
      || typeof asset.scriptSetting !== 'string'
      || !token || !new RegExp(`^${token}-[0-9]{3,}-EP[1-9][0-9]*(?:-S(?:0[1-9]|[1-9][0-9]+))?$`, 'u').test(asset.assetId ?? '')
      || seenIds.has(asset.assetId)
      || asset.sourceOrder !== offset + 1
      || !Number.isSafeInteger(asset.appearanceCount) || asset.appearanceCount < 1
      || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
      fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 视觉资产字段无效');
    }
    seenIds.add(asset.assetId);
    for (const candidateId of asset.candidateIds) {
      if (typeof candidateId !== 'string' || !candidateId) {
        fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 来源候选归属无效');
      }
      seenCandidates.add(candidateId);
    }
  }
  if (!occurrenceFactsAreValid(value.occurrenceFacts, seenIds)) {
    fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 seal 出场事实无效');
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
    this.occurrenceFactsPath = paths.occurrenceFacts;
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
      if (!exactKeys(value, PRECOMMIT_KEYS)
        || value.version !== 2 || value.kind !== 'screenplay-formal-identity-seal'
        || value.phase !== 'precommitted' || !SHA256_PATTERN.test(value.planHash ?? '')
        || !exactKeys(value.sourceDraft, DRAFT_REFERENCE_KEYS)
        || !exactKeys(value.sourceDirectory, DIRECTORY_REFERENCE_KEYS)) {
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
      || !sameJson(value.sourceDirectory, request.sourceDirectory)) {
      fail('IDENTITY_SEAL_OPERATION_CONFLICT', 'seal operationId 或 precommit 已绑定其他审核 revision');
    }
  }

  async #assertCommittedState(revision) {
    const reference = { sealId: revision.sealId, sealHash: revision.sealHash };
    const current = await this.#readReference();
    if (!sameJson(current, reference)) {
      fail('IDENTITY_SEAL_STATE_INVALID', '正式身份 current 与 seal revision 不一致');
    }
    const occurrenceFacts = await readOccurrenceFactsDocument(this.occurrenceFactsPath, {
      optional: false
    });
    if (!occurrenceFactsMatchSeal(occurrenceFacts, revision)) {
      fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实文件与正式身份封存不一致');
    }
    return reference;
  }

  async #commitSealedState(revision, { installRevision }) {
    const reference = { sealId: revision.sealId, sealHash: revision.sealHash };
    const current = await this.#readReference();
    if (current !== null && !sameJson(current, reference)) {
      fail('IDENTITY_SEAL_ALREADY_COMMITTED', '正式身份已经由其他 seal 提交');
    }
    const expectedOccurrenceFacts = createOccurrenceFactsDocument(revision);
    const currentOccurrenceFacts = await readOccurrenceFactsDocument(this.occurrenceFactsPath);
    if (currentOccurrenceFacts !== null
      && !occurrenceFactsMatchSeal(currentOccurrenceFacts, revision)) {
      fail('OCCURRENCE_FACTS_STATE_INVALID', '出场事实文件已绑定其他正式身份封存');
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
    if (currentOccurrenceFacts === null) {
      operations.push({
        action: 'write-json',
        target: this.occurrenceFactsPath,
        value: expectedOccurrenceFacts,
        expectedBeforeExists: false,
        expectedBeforeSha256: null
      });
    }
    operations.push({ action: 'delete', target: this.precommitPath });
    await transactionalCommitJson(this.cacheRoot, 'identity_seal_approved_assets', new Map(), {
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
      // A pre-upgrade precommit already froze its numbering/order. Only replay
      // the old allocator when that exact plan was recorded on disk; new seals
      // always use the current plan. The source/operation checks still apply.
      if (precommit && request.legacyPlan?.planHash === precommit.planHash) {
        request = { ...request, planHash: request.legacyPlan.planHash,
          allocatePublication: request.legacyPlan.allocatePublication };
      }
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
          version: 2,
          kind: 'screenplay-formal-identity-seal',
          phase: 'precommitted',
          operationId: request.operationId,
          planHash: request.planHash,
          sourceDraft: request.sourceDraft,
          sourceDirectory: request.sourceDirectory
        });
        await syncDirectoryBestEffort(dirname(this.precommitPath));
        await this.maybeFault('after_seal_precommit');
      }
      if (typeof request.allocatePublication !== 'function') {
        fail('IDENTITY_SEAL_INPUT_INVALID', '正式身份封存必须同时分配资产与出场事实');
      }
      const publication = request.allocatePublication();
      if (publication === null || typeof publication !== 'object' || Array.isArray(publication)
        || !exactKeys(publication, ['assets', 'occurrenceFacts'])
        || !Array.isArray(publication.assets) || !Array.isArray(publication.occurrenceFacts)) {
        fail('IDENTITY_SEAL_INPUT_INVALID', '正式身份封存分配结果必须包含资产与出场事实');
      }
      const payload = {
        version: 2,
        kind: 'screenplay-formal-identity-seal',
        sealId: randomUUID(),
        operationId: request.operationId,
        planHash: request.planHash,
        sourceDraft: request.sourceDraft,
        sourceDirectory: request.sourceDirectory,
        assets: publication.assets,
        occurrenceFacts: publication.occurrenceFacts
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
      return this.#readCurrentSnapshot();
    });
  }

  async #readCurrentSnapshot() {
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
  }

  // Keep the seal lock before the pipeline transaction guard, matching seal()
  // and avoiding a lock-order inversion while a caller captures related files.
  async withReadSnapshot(operation) {
    if (typeof operation !== 'function') throw new TypeError('seal snapshot operation must be a function');
    await this.#ensureStorage();
    return withIdentitySealPublication(this.lockPath, () => operation({
      readCurrent: () => this.#readCurrentSnapshot()
    }));
  }
}
