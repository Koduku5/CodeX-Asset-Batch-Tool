import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { validAssetIdentity } from './asset-identity-contract.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { exactKeys, sameJson } from './first-merge-contracts.mjs';
import { withIdentityReviewPublication } from './merge-lock-execution.mjs';
import {
  findOperationRevision,
  readBoundedImmutableJson,
  SHA256_PATTERN,
  UUID_PATTERN,
  UUID_REVISION_FILE_PATTERN
} from './immutable-json-store-support.mjs';

const REFERENCE_KEYS = ['draftHash', 'revisionId'];
const SOURCE_KEYS = ['directoryHash', 'sourceFingerprint'];
const ASSET_KEYS = [
  'assetName', 'candidateIds', 'category', 'draftAssetId', 'scriptSetting'
];
const REVISION_KEYS = [
  'assets', 'deletedCandidateIds', 'deletedOccurrenceKeys', 'draftHash', 'kind', 'operationHash', 'operationId',
  'parentReference', 'resolvedConflictIds', 'revisionId', 'sourceDirectory', 'version', 'localConflicts'
];

const revisionPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  revisionId: value.revisionId,
  sourceDirectory: value.sourceDirectory,
  parentReference: value.parentReference,
  ...(Object.hasOwn(value, 'undoReference') ? { undoReference: value.undoReference } : {}),
  operationId: value.operationId,
  operationHash: value.operationHash,
  assets: value.assets,
  deletedCandidateIds: value.deletedCandidateIds,
  deletedOccurrenceKeys: value.deletedOccurrenceKeys,
  resolvedConflictIds: value.resolvedConflictIds
  , localConflicts: value.localConflicts
});

const validateReference = (value, code = 'IDENTITY_REVIEW_STATE_INVALID') => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.revisionId ?? '') || !SHA256_PATTERN.test(value.draftHash ?? '')) {
    fail(code, '审核 draft revision 引用无效');
  }
  return structuredClone(value);
};

const validateSourceDirectory = (value) => {
  if (!exactKeys(value, SOURCE_KEYS)
    || !SHA256_PATTERN.test(value.sourceFingerprint ?? '') || !SHA256_PATTERN.test(value.directoryHash ?? '')) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核来源目录 引用无效');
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
    if (!exactKeys(asset, [...ASSET_KEYS, ...(asset.identity ? ['identity'] : []), ...(asset.occurrenceSelection ? ['occurrenceSelection'] : []),
      ...(Object.hasOwn(asset, 'stateVisualSources') ? ['stateVisualSources'] : []),
      ...(Object.hasOwn(asset, 'comparisonCandidateIds') ? ['comparisonCandidateIds'] : []),
      ...(Object.hasOwn(asset, 'importanceStale') ? ['importanceStale'] : [])])
      || (Object.hasOwn(asset, 'comparisonCandidateIds') && (!Array.isArray(asset.comparisonCandidateIds)
        || asset.comparisonCandidateIds.some((id) => typeof id !== 'string' || !id)
        || new Set(asset.comparisonCandidateIds).size !== asset.comparisonCandidateIds.length))
      || (Object.hasOwn(asset, 'importanceStale') && typeof asset.importanceStale !== 'boolean')
      || (Object.hasOwn(asset, 'stateVisualSources') && (!Array.isArray(asset.stateVisualSources)
        || asset.stateVisualSources.some(source => !exactKeys(source, ['candidateId', 'stateIndex'])
          || typeof source.candidateId !== 'string' || !source.candidateId
          || !Number.isSafeInteger(source.stateIndex) || source.stateIndex < 0)))
      || (asset.identity && !validAssetIdentity(asset.identity))
      || asset.occurrenceSelection && (!Array.isArray(asset.occurrenceSelection) || !asset.occurrenceSelection.length || asset.occurrenceSelection.some(key => typeof key !== 'string' || !key))
      || typeof asset.draftAssetId !== 'string' || !asset.draftAssetId
      || draftIds.has(asset.draftAssetId)
      || typeof asset.assetName !== 'string' || !asset.assetName.trim()
      || typeof asset.scriptSetting !== 'string'
      || !EPISODE_CANDIDATE_CATEGORIES.includes(asset.category)
      || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
      fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 视觉资产字段无效');
    }
    draftIds.add(asset.draftAssetId);
    for (const candidateId of asset.candidateIds) {
      if (typeof candidateId !== 'string' || !candidateId || (!asset.occurrenceSelection && owned.has(candidateId))) {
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

const validateResolvedConflicts = (resolvedConflictIds) => {
  if (!Array.isArray(resolvedConflictIds)
    || resolvedConflictIds.some((conflictId) => typeof conflictId !== 'string' || !conflictId)
    || new Set(resolvedConflictIds).size !== resolvedConflictIds.length
    || resolvedConflictIds.some((conflictId, offset) => (
      offset > 0 && conflictId <= resolvedConflictIds[offset - 1]
    ))) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft 已解决冲突集合无效');
  }
};

const validateRevision = (value, expectedReference = null) => {
  if (!exactKeys(value, [...REVISION_KEYS, ...(Object.hasOwn(value, 'undoReference') ? ['undoReference'] : [])])
    || value.version !== 1 || value.kind !== 'screenplay-identity-review-draft'
    || !UUID_PATTERN.test(value.revisionId ?? '') || !SHA256_PATTERN.test(value.draftHash ?? '')
    || typeof value.operationId !== 'string' || !value.operationId
    || !SHA256_PATTERN.test(value.operationHash ?? '')
    || (value.parentReference !== null && !exactKeys(value.parentReference, REFERENCE_KEYS))) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 信封无效');
  }
  validateSourceDirectory(value.sourceDirectory);
  if (value.parentReference !== null) validateReference(value.parentReference);
  if (Object.hasOwn(value, 'undoReference') && value.undoReference !== null) validateReference(value.undoReference);
  validateAssets(value.assets, value.deletedCandidateIds);
  if (!Array.isArray(value.deletedOccurrenceKeys) || value.deletedOccurrenceKeys.some(key => typeof key !== 'string' || !key)
    || new Set(value.deletedOccurrenceKeys).size !== value.deletedOccurrenceKeys.length) fail('IDENTITY_REVIEW_STATE_INVALID', '删除出场引用无效');
  validateResolvedConflicts(value.resolvedConflictIds);
  if (!Array.isArray(value.localConflicts) || value.localConflicts.some(item => !item.caseId
    || !Array.isArray(item.candidateIds) || !Array.isArray(item.conflictTypes) || typeof item.reviewRationale !== 'string')) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核局部冲突无效');
  }
  if (value.draftHash !== jsonSha256(revisionPayload(value))) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 摘要无效');
  }
  const reference = { revisionId: value.revisionId, draftHash: value.draftHash };
  if (expectedReference !== null && !sameJson(reference, expectedReference)) {
    fail('IDENTITY_REVIEW_STATE_INVALID', '审核 draft revision 与引用不一致');
  }
  return structuredClone(value);
};

const readBoundedJson = (target) => readBoundedImmutableJson(target, {
  errorCode: 'IDENTITY_REVIEW_STATE_INVALID',
  label: '审核持久文件'
});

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
    return findOperationRevision({
      revisionsRoot: this.revisionsRoot,
      operationId,
      readRevision: (revisionId) => this.#readRevision(revisionId),
      identityOf: ({ revisionId }) => revisionId,
      conflictCode: 'IDENTITY_REVIEW_OPERATION_CONFLICT',
      conflictMessage: '审核 operationId 对应多个 revision'
    });
  }

  async #readStaged() {
    const entries = await readdir(this.stagingRoot, { withFileTypes: true });
    const revisions = entries.filter((entry) => (
      entry.isFile() && UUID_REVISION_FILE_PATTERN.test(entry.name)
    ));
    if (revisions.length === 0) return null;
    if (revisions.length !== entries.length || revisions.length > 1) {
      fail('IDENTITY_REVIEW_RECOVERY_REQUIRED', '审核 staging 含冲突或未知文件');
    }
    return validateRevision(await readBoundedJson(join(this.stagingRoot, revisions[0].name)));
  }

  #assertReplay(revision, request) {
    if (revision.operationHash !== request.operationHash
      || !sameJson(revision.sourceDirectory, request.sourceDirectory)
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
        sourceDirectory: validateSourceDirectory(request.sourceDirectory),
        parentReference: request.expectedCurrentRef === null ? null : validateReference(request.expectedCurrentRef),
        ...(Object.hasOwn(request, 'undoReference') ? {
          undoReference: request.undoReference === null ? null : validateReference(request.undoReference)
        } : {}),
        operationId: request.operationId,
        operationHash: request.operationHash,
        assets: structuredClone(request.assets),
        deletedCandidateIds: structuredClone(request.deletedCandidateIds),
        deletedOccurrenceKeys: structuredClone(request.deletedOccurrenceKeys ?? []),
        resolvedConflictIds: structuredClone(request.resolvedConflictIds),
        localConflicts: structuredClone(request.localConflicts ?? [])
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

  // Sealed identities reference immutable review revisions. Gallery snapshot
  // reads need that exact revision and must not run review-journal recovery.
  async readRevisionSnapshot(reference) {
    const validated = validateReference(reference);
    await this.#ensureStorage();
    return withIdentityReviewPublication(this.lockPath, async () => {
      const revision = await this.#readRevision(validated.revisionId, validated);
      if (revision === null) fail('IDENTITY_REVIEW_REVISION_NOT_FOUND', '审核 draft revision 不存在');
      return revision;
    });
  }
}
