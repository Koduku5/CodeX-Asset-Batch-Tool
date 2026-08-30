import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { exactKeys, sameJson } from './first-merge-contracts.mjs';
import { withIdentityReviewPublication } from './merge-lock-execution.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const REVISION_FILE = /^([0-9a-f-]{36})\.json$/u;
const MAX_BYTES = 64 * 1024 * 1024;
const REFERENCE_KEYS = ['draftHash', 'revisionId'];
const SOURCE_KEYS = ['partitionHash', 'revisionId'];
const ASSET_KEYS = ['assetName', 'candidateIds', 'category', 'draftAssetId'];
const REVISION_KEYS = [
  'assets', 'deletedCandidateIds', 'draftHash', 'kind', 'operationHash', 'operationId',
  'parentReference', 'resolvedCaseIds', 'revisionId', 'sourcePartition', 'version'
];

const revisionPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  revisionId: value.revisionId,
  sourcePartition: value.sourcePartition,
  parentReference: value.parentReference,
  operationId: value.operationId,
  operationHash: value.operationHash,
  assets: value.assets,
  deletedCandidateIds: value.deletedCandidateIds,
  resolvedCaseIds: value.resolvedCaseIds
});

const validateReference = (value, code = 'IDENTITY_REVIEW_STATE_INVALID') => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID.test(value.revisionId ?? '') || !SHA256.test(value.draftHash ?? '')) {
    fail(code, '审核 draft revision 引用无效');
  }
  return structuredClone(value);
};

const validateSourcePartition = (value) => {
  if (!exactKeys(value, SOURCE_KEYS)
    || !UUID.test(value.revisionId ?? '') || !SHA256.test(value.partitionHash ?? '')) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核来源 partition 引用无效');
  }
  return structuredClone(value);
};

const validateAssets = (assets, deletedCandidateIds) => {
  if (!Array.isArray(assets) || !Array.isArray(deletedCandidateIds)) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 资产或删除来源无效');
  }
  const owned = new Set();
  const draftIds = new Set();
  for (const asset of assets) {
    if (!exactKeys(asset, ASSET_KEYS)
      || typeof asset.draftAssetId !== 'string' || !asset.draftAssetId
      || draftIds.has(asset.draftAssetId)
      || typeof asset.assetName !== 'string' || !asset.assetName.trim()
      || !['characters', 'extras', 'scenes', 'props', 'creatures'].includes(asset.category)
      || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
      fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 视觉资产字段无效');
    }
    draftIds.add(asset.draftAssetId);
    for (const candidateId of asset.candidateIds) {
      if (typeof candidateId !== 'string' || !candidateId || owned.has(candidateId)) {
        fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 来源候选归属无效');
      }
      owned.add(candidateId);
    }
  }
  for (const candidateId of deletedCandidateIds) {
    if (typeof candidateId !== 'string' || !candidateId || owned.has(candidateId)) {
      fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 删除来源归属无效');
    }
    owned.add(candidateId);
  }
};

const validateResolvedCases = (resolvedCaseIds) => {
  if (!Array.isArray(resolvedCaseIds)
    || resolvedCaseIds.some((caseId) => typeof caseId !== 'string' || !caseId)
    || new Set(resolvedCaseIds).size !== resolvedCaseIds.length
    || resolvedCaseIds.some((caseId, offset) => offset > 0 && caseId <= resolvedCaseIds[offset - 1])) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 已解决案件集合无效');
  }
};

const validateRevision = (value, expectedReference = null) => {
  if (!exactKeys(value, REVISION_KEYS)
    || value.version !== 1 || value.kind !== 'screenplay-identity-review-draft'
    || !UUID.test(value.revisionId ?? '') || !SHA256.test(value.draftHash ?? '')
    || typeof value.operationId !== 'string' || !value.operationId
    || !SHA256.test(value.operationHash ?? '')
    || (value.parentReference !== null && !exactKeys(value.parentReference, REFERENCE_KEYS))) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 信封无效');
  }
  validateSourcePartition(value.sourcePartition);
  if (value.parentReference !== null) validateReference(value.parentReference);
  validateAssets(value.assets, value.deletedCandidateIds);
  validateResolvedCases(value.resolvedCaseIds);
  if (value.draftHash !== jsonSha256(revisionPayload(value))) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 摘要无效');
  }
  const reference = { revisionId: value.revisionId, draftHash: value.draftHash };
  if (expectedReference !== null && !sameJson(reference, expectedReference)) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 与引用不一致');
  }
  return structuredClone(value);
};

const readBoundedJson = async (target) => {
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_BYTES) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核持久文件不是有界普通文件');
  }
  try { return JSON.parse(await readFile(target, 'utf8')); } catch (error) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核持久文件无法解析', error);
  }
};

export class IdentityReviewDraftStore {
  constructor(projectRoot, { maybeFault = async () => {} } = {}) {
    if (typeof maybeFault !== 'function') throw new TypeError('review maybeFault must be a function');
    const paths = screenplayPipelinePaths(projectRoot);
    this.revisionsRoot = paths.identityReviewRevisions;
    this.currentPath = paths.identityReviewCurrent;
    this.stagingRoot = paths.identityReviewStaging;
    this.journalPath = paths.identityReviewJournal;
    this.journalRoot = dirname(this.journalPath);
    this.lockPath = paths.identityReviewLock;
    this.maybeFault = maybeFault;
  }

  async #ensureStorage() {
    await mkdir(this.revisionsRoot, { recursive: true });
    await mkdir(this.stagingRoot, { recursive: true });
  }

  #revisionPath(revisionId) { return join(this.revisionsRoot, `${revisionId}.json`); }

  async #readReference() {
    try { return validateReference(await readBoundedJson(this.currentPath)); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readRevision(revisionId, expectedReference = null) {
    try { return validateRevision(await readBoundedJson(this.#revisionPath(revisionId)), expectedReference); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readJournal() {
    try {
      const value = await readBoundedJson(this.journalPath);
      if (!exactKeys(value, [
        'expectedCurrentRef', 'kind', 'operationId', 'phase', 'reference', 'revisionName',
        'stagingName', 'version'
      ]) || value.version !== 1 || value.kind !== 'screenplay-identity-review-publication'
        || !['prepared', 'revision_installed'].includes(value.phase)
        || (value.expectedCurrentRef !== null && !exactKeys(value.expectedCurrentRef, REFERENCE_KEYS))) {
        fail('IDENTITY_REVIEW_RECOVERY_REQUIRED', '审核 publication journal 无效');
      }
      validateReference(value.reference, 'IDENTITY_REVIEW_RECOVERY_REQUIRED');
      if (value.expectedCurrentRef !== null) validateReference(value.expectedCurrentRef, 'IDENTITY_REVIEW_RECOVERY_REQUIRED');
      const name = `${value.reference.revisionId}.json`;
      if (value.revisionName !== name || value.stagingName !== name) {
        fail('IDENTITY_REVIEW_RECOVERY_REQUIRED', '审核 publication journal 路径绑定无效');
      }
      return value;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #install(journal) {
    const existing = await this.#readRevision(journal.reference.revisionId, journal.reference);
    if (existing !== null) return existing;
    const staged = validateRevision(
      await readBoundedJson(join(this.stagingRoot, journal.stagingName)),
      journal.reference
    );
    try { await publishJsonExclusive(this.#revisionPath(staged.revisionId), staged); } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      await this.#readRevision(staged.revisionId, journal.reference);
    }
    await syncDirectoryBestEffort(this.revisionsRoot);
    return staged;
  }

  async #cleanup(journal) {
    await rm(join(this.stagingRoot, journal.stagingName), { force: true });
    await rm(this.journalPath, { force: true });
    await Promise.all([
      syncDirectoryBestEffort(this.stagingRoot),
      syncDirectoryBestEffort(this.journalRoot)
    ]);
  }

  async #recover() {
    const journal = await this.#readJournal();
    if (journal === null) return;
    const current = await this.#readReference();
    if (sameJson(current, journal.reference)) {
      await this.#readRevision(journal.reference.revisionId, journal.reference);
      await this.#cleanup(journal);
      return;
    }
    if (!sameJson(current, journal.expectedCurrentRef)) {
      fail('IDENTITY_REVIEW_RECOVERY_REQUIRED', '审核 CURRENT 已偏离恢复前提');
    }
    await this.#install(journal);
    await writeJsonFileAtomic(this.currentPath, journal.reference);
    await syncDirectoryBestEffort(dirname(this.currentPath));
    await this.#cleanup(journal);
  }

  async #findOperation(operationId) {
    const entries = await readdir(this.revisionsRoot, { withFileTypes: true });
    let found = null;
    for (const entry of entries) {
      const match = entry.isFile() ? REVISION_FILE.exec(entry.name) : null;
      if (!match) continue;
      const revision = await this.#readRevision(match[1]);
      if (revision.operationId !== operationId) continue;
      if (found !== null && found.revisionId !== revision.revisionId) {
        fail('IDENTITY_REVIEW_OPERATION_CONFLICT', '审核 operationId 对应多个 revision');
      }
      found = revision;
    }
    return found;
  }

  async #readStaged() {
    const entries = await readdir(this.stagingRoot, { withFileTypes: true });
    const revisions = entries.filter((entry) => entry.isFile() && REVISION_FILE.test(entry.name));
    if (revisions.length === 0) return null;
    if (revisions.length !== entries.length || revisions.length > 1) {
      fail('IDENTITY_REVIEW_RECOVERY_REQUIRED', '审核 staging 含冲突或未知文件');
    }
    return validateRevision(await readBoundedJson(join(this.stagingRoot, revisions[0].name)));
  }

  #assertReplay(revision, request) {
    if (revision.operationHash !== request.operationHash
      || !sameJson(revision.sourcePartition, request.sourcePartition)
      || !sameJson(revision.parentReference, request.expectedCurrentRef)) {
      fail('IDENTITY_REVIEW_OPERATION_CONFLICT', '审核 operationId 已绑定其他命令或来源 revision');
    }
  }

  async #recoverStaged(request) {
    const staged = await this.#readStaged();
    if (staged === null) return null;
    if (staged.operationId !== request.operationId) {
      fail('IDENTITY_REVIEW_OPERATION_CONFLICT', '审核 staging 已绑定其他 operation');
    }
    this.#assertReplay(staged, request);
    const reference = { revisionId: staged.revisionId, draftHash: staged.draftHash };
    const name = `${staged.revisionId}.json`;
    const journal = {
      version: 1, kind: 'screenplay-identity-review-publication', phase: 'prepared',
      operationId: staged.operationId, expectedCurrentRef: request.expectedCurrentRef,
      reference, stagingName: name, revisionName: name
    };
    await writeJsonFileAtomic(this.journalPath, journal);
    await syncDirectoryBestEffort(this.journalRoot);
    await this.#recover();
    return this.#readRevision(staged.revisionId, reference);
  }

  async publish(request) {
    await this.#ensureStorage();
    return withIdentityReviewPublication(this.lockPath, async () => {
      await this.#recover();
      const replayed = await this.#findOperation(request.operationId);
      if (replayed !== null) {
        this.#assertReplay(replayed, request);
        return replayed;
      }
      const staged = await this.#recoverStaged(request);
      if (staged !== null) return staged;
      if (!sameJson(await this.#readReference(), request.expectedCurrentRef)) {
        fail('IDENTITY_REVIEW_STALE_REVISION', '审核命令 source revision 已陈旧');
      }
      const payload = {
        version: 1,
        kind: 'screenplay-identity-review-draft',
        revisionId: randomUUID(),
        sourcePartition: validateSourcePartition(request.sourcePartition),
        parentReference: request.expectedCurrentRef === null ? null : validateReference(request.expectedCurrentRef),
        operationId: request.operationId,
        operationHash: request.operationHash,
        assets: structuredClone(request.assets),
        deletedCandidateIds: structuredClone(request.deletedCandidateIds),
        resolvedCaseIds: structuredClone(request.resolvedCaseIds)
      };
      const revision = { ...payload, draftHash: jsonSha256(payload) };
      validateRevision(revision);
      const reference = { revisionId: revision.revisionId, draftHash: revision.draftHash };
      const name = `${revision.revisionId}.json`;
      const journal = {
        version: 1, kind: 'screenplay-identity-review-publication', phase: 'prepared',
        operationId: request.operationId, expectedCurrentRef: request.expectedCurrentRef,
        reference, stagingName: name, revisionName: name
      };
      await publishJsonExclusive(join(this.stagingRoot, name), revision);
      await this.maybeFault('after_review_staging_persisted');
      await writeJsonFileAtomic(this.journalPath, journal);
      await syncDirectoryBestEffort(this.journalRoot);
      await this.maybeFault('after_review_journal_prepared');
      await this.#install(journal);
      const installed = { ...journal, phase: 'revision_installed' };
      await writeJsonFileAtomic(this.journalPath, installed);
      await this.maybeFault('after_review_revision_installed');
      if (!sameJson(await this.#readReference(), request.expectedCurrentRef)) {
        fail('IDENTITY_REVIEW_STALE_REVISION', '审核 CURRENT 在提交前已变化');
      }
      await this.maybeFault('before_review_current_switched');
      await writeJsonFileAtomic(this.currentPath, reference);
      await syncDirectoryBestEffort(dirname(this.currentPath));
      await this.maybeFault('after_review_current_switched');
      await this.#cleanup(installed);
      return revision;
    });
  }

  async readCurrent() {
    await this.#ensureStorage();
    return withIdentityReviewPublication(this.lockPath, async () => {
      await this.#recover();
      const reference = await this.#readReference();
      return reference === null ? null : this.#readRevision(reference.revisionId, reference);
    });
  }

  async readRevision(reference) {
    const validated = validateReference(reference);
    await this.#ensureStorage();
    return withIdentityReviewPublication(this.lockPath, async () => {
      await this.#recover();
      const revision = await this.#readRevision(validated.revisionId, validated);
      if (revision === null) fail('IDENTITY_REVIEW_REVISION_NOT_FOUND', '审核 draft revision 不存在');
      return revision;
    });
  }
}
