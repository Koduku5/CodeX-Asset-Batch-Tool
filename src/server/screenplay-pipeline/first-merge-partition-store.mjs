import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquirePipelineLock,
  publishJsonExclusive,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import {
  exactKeys,
  mergeBindingFingerprint,
  mergeBindingFrom,
  sameJson
} from './first-merge-contracts.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const REVISION_FILE = /^([0-9a-f-]{36})\.json$/u;
const MAX_BYTES = 64 * 1024 * 1024;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const LEGACY_REVISION_KEYS = Object.freeze([
  'blockId', 'candidateReceiptHashes', 'failedMembers', 'groups', 'inputFingerprint',
  'members', 'operationHash', 'operationId', 'partitionHash', 'predecessor',
  'protocolVersion', 'revisionId', 'rules', 'runFence', 'sourceFingerprint'
]);
const REVISION_KEYS = Object.freeze([...LEGACY_REVISION_KEYS, 'checkpointType']);
const revisionPayload = (value) => ({
  protocolVersion: value.protocolVersion,
  revisionId: value.revisionId,
  operationId: value.operationId,
  operationHash: value.operationHash,
  checkpointType: value.checkpointType,
  inputFingerprint: value.inputFingerprint,
  ...mergeBindingFrom(value),
  groups: value.groups
});
const legacyRevisionPayload = (value) => ({
  protocolVersion: value.protocolVersion,
  revisionId: value.revisionId,
  operationId: value.operationId,
  operationHash: value.operationHash,
  inputFingerprint: value.inputFingerprint,
  ...mergeBindingFrom(value),
  groups: value.groups
});

const referenceFor = (revision) => Object.freeze({
  revisionId: revision.revisionId,
  partitionHash: revision.partitionHash
});

const referenceIsValid = (value) => exactKeys(value, ['partitionHash', 'revisionId'])
  && UUID.test(value.revisionId ?? '') && SHA256.test(value.partitionHash ?? '');

const validateReference = (value) => {
  if (!referenceIsValid(value)) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition reference 无效');
  }
  return structuredClone(value);
};

const validateRevision = (value, expectedReference = null) => {
  const legacy = exactKeys(value, LEGACY_REVISION_KEYS);
  if ((!legacy && !exactKeys(value, REVISION_KEYS))
    || value.protocolVersion !== 1
    || !UUID.test(value.revisionId ?? '')
    || !SHA256.test(value.partitionHash ?? '')
    || !SHA256.test(value.operationHash ?? '')
    || !SHA256.test(value.inputFingerprint ?? '')
    || (!legacy && !['merge', 'noop'].includes(value.checkpointType))
    || !Array.isArray(value.groups)
    || !Array.isArray(value.members)
    || !Array.isArray(value.failedMembers)
    || !Array.isArray(value.candidateReceiptHashes)
    || (value.predecessor !== null && !referenceIsValid(value.predecessor))
    || value.inputFingerprint !== mergeBindingFingerprint(value)
    || value.partitionHash !== jsonSha256(
      legacy ? legacyRevisionPayload(value) : revisionPayload(value)
    )
    || (!legacy && value.checkpointType === 'noop'
      && value.failedMembers.length !== value.members.length)
    || (!legacy && value.checkpointType === 'merge'
      && value.failedMembers.length === value.members.length)) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 字段或 hash 无效');
  }
  const reference = referenceFor(value);
  if (expectedReference !== null && !sameJson(reference, expectedReference)) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 与引用不一致');
  }
  return structuredClone(value);
};

const readBoundedJson = async (target) => {
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_BYTES) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition 持久文件不是有界普通文件');
  }
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition 持久文件无法解析', error);
  }
};

export class MergePartitionStore {
  constructor(projectRoot, { maybeFault = async () => {} } = {}) {
    if (typeof maybeFault !== 'function') throw new TypeError('partition maybeFault must be a function');
    const paths = screenplayPipelinePaths(projectRoot);
    this.root = paths.coreferencePartitions;
    this.revisionsRoot = join(this.root, 'revisions');
    this.stagingRoot = paths.firstMergePartitionStaging;
    this.currentPath = join(this.root, 'CURRENT');
    this.journalPath = paths.firstMergePartitionJournal;
    this.journalRoot = dirname(this.journalPath);
    this.lockPath = paths.firstMergePartitionLock;
    this.maybeFault = maybeFault;
  }

  async #ensureStorage() {
    await mkdir(this.revisionsRoot, { recursive: true });
    await mkdir(this.stagingRoot, { recursive: true });
  }

  async #withLock(operation) {
    let lock = null;
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      try {
        lock = await acquirePipelineLock(this.lockPath, {
          kind: 'screenplay_first_partition_publication',
          key: 'block-001',
          leaseMode: 'transient'
        }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
        break;
      } catch (error) {
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        await wait(10);
      }
    }
    if (lock === null) fail('MERGE_PARTITION_BUSY', 'partition publication lock 获取超时');
    try {
      return await operation();
    } finally {
      await releasePipelineLock(this.lockPath, { token: lock.token });
    }
  }

  #revisionPath(revisionId) {
    return join(this.revisionsRoot, `${revisionId}.json`);
  }

  async #readReference() {
    try {
      return validateReference(await readBoundedJson(this.currentPath));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readRevision(revisionId, expectedReference = null) {
    try {
      return validateRevision(await readBoundedJson(this.#revisionPath(revisionId)), expectedReference);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readJournal() {
    try {
      const value = await readBoundedJson(this.journalPath);
      if (!exactKeys(value, [
        'expectedCurrentRef', 'kind', 'operationId', 'phase', 'protocolVersion',
        'reference', 'revisionName', 'stagingName'
      ])
        || value.protocolVersion !== 1
        || value.kind !== 'screenplay-first-partition-publication'
        || !['prepared', 'revision_installed'].includes(value.phase)
        || (value.expectedCurrentRef !== null
          && !exactKeys(value.expectedCurrentRef, ['partitionHash', 'revisionId']))
        || value.revisionName !== `${value.reference?.revisionId}.json`
        || value.stagingName !== value.revisionName) {
        fail('MERGE_PARTITION_RECOVERY_REQUIRED', 'partition publication journal 无效');
      }
      validateReference(value.reference);
      if (value.expectedCurrentRef !== null) validateReference(value.expectedCurrentRef);
      return value;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #installRevision(journal) {
    const existing = await this.#readRevision(journal.reference.revisionId, journal.reference);
    if (existing !== null) return existing;
    const stagedPath = join(this.stagingRoot, journal.stagingName);
    const staged = validateRevision(await readBoundedJson(stagedPath), journal.reference);
    try {
      await publishJsonExclusive(this.#revisionPath(staged.revisionId), staged);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      await this.#readRevision(staged.revisionId, journal.reference);
    }
    await syncDirectoryBestEffort(this.revisionsRoot);
    return this.#readRevision(staged.revisionId, journal.reference);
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
      fail('MERGE_PARTITION_RECOVERY_REQUIRED', 'partition CURRENT 已偏离恢复前提');
    }
    await this.#installRevision(journal);
    if (!sameJson(await this.#readReference(), journal.expectedCurrentRef)) {
      fail('MERGE_PARTITION_RECOVERY_REQUIRED', 'partition CAS 前提在恢复时变化');
    }
    await writeJsonFileAtomic(this.currentPath, journal.reference);
    await syncDirectoryBestEffort(this.root);
    await this.#cleanup(journal);
  }

  async #findOperation(operationId) {
    const entries = await readdir(this.revisionsRoot, { withFileTypes: true });
    let found = null;
    for (const entry of entries) {
      const matched = entry.isFile() ? REVISION_FILE.exec(entry.name) : null;
      if (!matched) continue;
      const revision = await this.#readRevision(matched[1]);
      if (revision.operationId !== operationId) continue;
      if (found !== null && found.revisionId !== revision.revisionId) {
        fail('MERGE_OPERATION_CONFLICT', 'merge operationId 对应多个 partition revision');
      }
      found = revision;
    }
    return found;
  }

  async #readStagedRevision() {
    const entries = await readdir(this.stagingRoot, { withFileTypes: true });
    const revisionEntries = entries.filter((entry) => entry.isFile() && REVISION_FILE.test(entry.name));
    if (revisionEntries.length === 0) return null;
    if (revisionEntries.length !== entries.length || revisionEntries.length > 1) {
      fail('MERGE_PARTITION_RECOVERY_REQUIRED', 'partition staging 含有冲突或未知持久文件');
    }
    return validateRevision(await readBoundedJson(join(this.stagingRoot, revisionEntries[0].name)));
  }

  #assertInvocationMatch(revision, invocation) {
    if (revision.inputFingerprint !== invocation.inputFingerprint
      || !sameJson(mergeBindingFrom(revision), mergeBindingFrom(invocation))) {
      fail('MERGE_OPERATION_CONFLICT', 'merge operationId 已绑定其他 invocation');
    }
  }

  async #recoverStagedOperation(operationId, invocation) {
    const staged = await this.#readStagedRevision();
    if (staged === null) return null;
    if (staged.operationId !== operationId) {
      fail('MERGE_OPERATION_CONFLICT', 'partition staging 已绑定其他 merge operation');
    }
    this.#assertInvocationMatch(staged, invocation);
    const reference = referenceFor(staged);
    const revisionName = `${staged.revisionId}.json`;
    await writeJsonFileAtomic(this.journalPath, {
      protocolVersion: 1,
      kind: 'screenplay-first-partition-publication',
      phase: 'prepared',
      operationId,
      expectedCurrentRef: invocation.predecessor,
      reference,
      stagingName: revisionName,
      revisionName
    });
    await syncDirectoryBestEffort(this.journalRoot);
    await this.#recover();
    return this.#readRevision(staged.revisionId, reference);
  }

  async findOperation(operationId, invocation) {
    await this.#ensureStorage();
    return this.#withLock(async () => {
      await this.#recover();
      const revision = await this.#findOperation(operationId);
      if (revision !== null) {
        this.#assertInvocationMatch(revision, invocation);
        return revision;
      }
      const staged = await this.#recoverStagedOperation(operationId, invocation);
      if (staged !== null) return staged;
      if (!sameJson(await this.#readReference(), invocation.predecessor)) {
        fail('MERGE_PREDECESSOR_CONFLICT', 'partition CURRENT 已由其他 merge 更新');
      }
      return null;
    });
  }

  async publish({ invocation, operationId, operationHash, groups, checkpointType = 'merge' }) {
    await this.#ensureStorage();
    return this.#withLock(async () => {
      await this.#recover();
      const replayed = await this.#findOperation(operationId);
      if (replayed !== null) {
        if (replayed.inputFingerprint !== invocation.inputFingerprint
          || replayed.operationHash !== operationHash) {
          fail('MERGE_OPERATION_CONFLICT', 'merge operationId 已绑定其他 operations');
        }
        return replayed;
      }
      const current = await this.#readReference();
      if (!sameJson(current, invocation.predecessor)) {
        fail('MERGE_PREDECESSOR_CONFLICT', 'partition CURRENT 已由其他 merge 更新');
      }
      const payload = {
        protocolVersion: 1,
        revisionId: randomUUID(),
        operationId,
        operationHash,
        checkpointType,
        inputFingerprint: invocation.inputFingerprint,
        ...mergeBindingFrom(invocation),
        groups
      };
      const revision = Object.freeze({
        ...payload,
        partitionHash: jsonSha256(payload)
      });
      validateRevision(revision);
      const reference = referenceFor(revision);
      const revisionName = `${revision.revisionId}.json`;
      const journal = {
        protocolVersion: 1,
        kind: 'screenplay-first-partition-publication',
        phase: 'prepared',
        operationId,
        expectedCurrentRef: invocation.predecessor,
        reference,
        stagingName: revisionName,
        revisionName
      };
      await publishJsonExclusive(join(this.stagingRoot, revisionName), revision);
      await this.maybeFault('after_staging_persisted');
      await writeJsonFileAtomic(this.journalPath, journal);
      await syncDirectoryBestEffort(this.journalRoot);
      await this.maybeFault('after_journal_prepared');
      await this.#installRevision(journal);
      const installed = { ...journal, phase: 'revision_installed' };
      await writeJsonFileAtomic(this.journalPath, installed);
      await this.maybeFault('after_revision_installed');
      if (!sameJson(await this.#readReference(), invocation.predecessor)) {
        fail('MERGE_PREDECESSOR_CONFLICT', 'partition CURRENT 在提交前发生变化');
      }
      await this.maybeFault('before_current_switched');
      await writeJsonFileAtomic(this.currentPath, reference);
      await syncDirectoryBestEffort(this.root);
      await this.maybeFault('after_current_switched');
      await this.#cleanup(installed);
      return revision;
    });
  }

  async readCurrent() {
    await this.#ensureStorage();
    return this.#withLock(async () => {
      await this.#recover();
      const reference = await this.#readReference();
      return reference === null ? null : this.#readRevision(reference.revisionId, reference);
    });
  }

  async readCommittedChain() {
    await this.#ensureStorage();
    return this.#withLock(async () => {
      await this.#recover();
      let reference = await this.#readReference();
      if (reference === null) return [];
      const newestFirst = [];
      const seen = new Set();
      while (reference !== null) {
        if (seen.has(reference.revisionId)) {
          fail('MERGE_PARTITION_STATE_INVALID', 'partition predecessor 链包含循环');
        }
        seen.add(reference.revisionId);
        const revision = await this.#readRevision(reference.revisionId, reference);
        if (revision === null) {
          fail('MERGE_PARTITION_STATE_INVALID', 'partition predecessor revision 缺失');
        }
        newestFirst.push(revision);
        reference = revision.predecessor;
      }
      return newestFirst.reverse();
    });
  }

  async readRevision(revisionId) {
    if (!UUID.test(revisionId ?? '')) fail('MERGE_PARTITION_REVISION_INVALID', 'partition revision 格式无效');
    await this.#ensureStorage();
    return this.#withLock(async () => {
      await this.#recover();
      const revision = await this.#readRevision(revisionId);
      if (revision === null) fail('MERGE_PARTITION_NOT_FOUND', 'partition revision 不存在');
      return revision;
    });
  }
}

// Ticket 08 compatibility: partition authority is shared by the full block chain.
export const FirstMergePartitionStore = MergePartitionStore;
