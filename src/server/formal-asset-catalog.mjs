import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import {
  FormalAssetCatalogError,
  assetsSha256,
  failFormalAssetCatalog,
  makePublicationRevision,
  normalizePublicationCandidate,
  referencesMatch,
  validateOperationId,
  validatePublicationJournal,
  validatePublicationReference,
  validatePublicationRevision
} from './formal-asset-catalog-contracts.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const MAX_POINTER_BYTES = 64 * 1024;
const MAX_REVISION_BYTES = 64 * 1024 * 1024;
const JOURNAL_NAME = 'PUBLICATION.json';
const REVISION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/u;
const LOCK_RETRY_LIMIT = 3000;
const LOCK_RETRY_DELAY_MS = 10;
const LOCK_STALE_RECHECK_INTERVAL = 500;
const LOCK_RELEASE_RETRY_LIMIT = 3;
const LOCK_RELEASE_RETRY_DELAY_MS = 20;

const wait = (milliseconds) => new Promise((resolve) => {
  setTimeout(resolve, milliseconds);
});

const readBoundedJson = async (target, maxBytes, errorCode, label) => {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
      failFormalAssetCatalog(errorCode, `${label}不是有界普通文件`);
    }
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error instanceof FormalAssetCatalogError || error?.code === 'ENOENT') throw error;
    failFormalAssetCatalog(errorCode, `${label}无法解析`, error);
  }
};

const writeJsonFileExclusive = async (target, value) => {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export { FormalAssetCatalogError } from './formal-asset-catalog-contracts.mjs';

export class FormalAssetCatalog {
  constructor(catalogRoot, { maybeFault = async () => {} } = {}) {
    if (typeof catalogRoot !== 'string' || !path.isAbsolute(catalogRoot)) {
      throw new TypeError('FormalAssetCatalog root must be an absolute path');
    }
    if (typeof maybeFault !== 'function') {
      throw new TypeError('FormalAssetCatalog maybeFault must be a function');
    }
    this.catalogRoot = path.resolve(catalogRoot);
    this.revisionsRoot = path.join(this.catalogRoot, 'revisions');
    this.stagingRoot = path.join(this.catalogRoot, 'staging');
    this.currentPath = path.join(this.catalogRoot, 'CURRENT');
    this.journalPath = path.join(this.catalogRoot, JOURNAL_NAME);
    this.lockPath = path.join(this.catalogRoot, 'PUBLICATION.lock');
    this.maybeFault = maybeFault;
    this.publicationTail = Promise.resolve();
  }

  async #ensureStorage() {
    await mkdir(this.revisionsRoot, { recursive: true });
    await mkdir(this.stagingRoot, { recursive: true });
  }

  async #withPublicationLock(operation) {
    let acquired = null;
    let lastBusy = null;
    for (let attempt = 0; attempt < LOCK_RETRY_LIMIT; attempt += 1) {
      try {
        acquired = await acquirePipelineLock(this.lockPath, {
          kind: 'formal_asset_catalog_publication',
          key: path.basename(this.catalogRoot),
          leaseMode: 'transient'
        }, {
          checkTransaction: false,
          recoverStale: attempt % LOCK_STALE_RECHECK_INTERVAL === 0
        });
        break;
      } catch (error) {
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        lastBusy = error;
        await wait(LOCK_RETRY_DELAY_MS);
      }
    }
    if (acquired === null) {
      failFormalAssetCatalog(
        'FORMAL_ASSET_CATALOG_BUSY',
        '正式视觉资产目录 publication lock 获取超时',
        lastBusy
      );
    }
    try {
      return await operation();
    } finally {
      let lastBusy = null;
      for (let attempt = 0; attempt < LOCK_RELEASE_RETRY_LIMIT; attempt += 1) {
        try {
          await releasePipelineLock(this.lockPath, { token: acquired.token });
          lastBusy = null;
          break;
        } catch (error) {
          if (error?.code !== 'PIPELINE_LOCKED') throw error;
          lastBusy = error;
          await wait(LOCK_RELEASE_RETRY_DELAY_MS * (attempt + 1));
        }
      }
      if (lastBusy !== null) {
        failFormalAssetCatalog(
          'FORMAL_ASSET_CATALOG_RELEASE_UNCERTAIN',
          '正式视觉资产目录 transaction 已完成，但 publication lock 释放结果不确定',
          lastBusy
        );
      }
    }
  }

  async #readCurrentReference() {
    let value;
    try {
      value = await readBoundedJson(
        this.currentPath,
        MAX_POINTER_BYTES,
        'FORMAL_ASSET_CURRENT_CORRUPT',
        '正式视觉资产 CURRENT'
      );
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    return validatePublicationReference(value, 'FORMAL_ASSET_CURRENT_CORRUPT');
  }

  async #readRevisionPath(target, expectedReference) {
    let value;
    try {
      value = await readBoundedJson(
        target,
        MAX_REVISION_BYTES,
        'FORMAL_ASSET_REVISION_CORRUPT',
        '正式视觉资产 revision'
      );
    } catch (error) {
      if (error?.code === 'ENOENT') {
        failFormalAssetCatalog('FORMAL_ASSET_REVISION_NOT_FOUND', '正式视觉资产 revision 不存在');
      }
      throw error;
    }
    return validatePublicationRevision(value, expectedReference);
  }

  #revisionPath(reference) {
    return path.join(this.revisionsRoot, `${reference.publicationId}.json`);
  }

  #stagingPath(reference) {
    return path.join(this.stagingRoot, `${reference.publicationId}.json`);
  }

  async #writePointer(target, value) {
    await writeJsonFileAtomic(target, value);
    await syncDirectoryBestEffort(path.dirname(target));
  }

  async #removeRecoveryFiles(journal) {
    await rm(path.join(this.stagingRoot, journal.stagingName), { force: true });
    await rm(this.journalPath, { force: true });
    await Promise.all([
      syncDirectoryBestEffort(this.stagingRoot),
      syncDirectoryBestEffort(this.catalogRoot)
    ]);
  }

  async #readJournal() {
    let value;
    try {
      value = await readBoundedJson(
        this.journalPath,
        MAX_POINTER_BYTES,
        'FORMAL_ASSET_RECOVERY_REQUIRED',
        '正式视觉资产 publication journal'
      );
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    return validatePublicationJournal(value);
  }

  async #findOperationRevision(operationId) {
    const entries = await readdir(this.revisionsRoot, { withFileTypes: true });
    let matched = null;
    for (const entry of entries) {
      if (!entry.isFile() || !REVISION_FILE.test(entry.name)) continue;
      const publicationId = entry.name.slice(0, -'.json'.length);
      const revision = await this.#readRevisionPath(
        path.join(this.revisionsRoot, entry.name),
        null
      );
      if (revision.reference.publicationId !== publicationId) {
        failFormalAssetCatalog(
          'FORMAL_ASSET_REVISION_CORRUPT',
          '正式视觉资产 revision 文件名与 publication 引用不匹配'
        );
      }
      if (revision.operationId !== operationId) continue;
      if (matched !== null && !referencesMatch(matched.reference, revision.reference)) {
        failFormalAssetCatalog(
          'FORMAL_ASSET_OPERATION_CONFLICT',
          '正式视觉资产 publication operationId 对应多个 revision'
        );
      }
      matched = revision;
    }
    return matched;
  }

  async #installStagedRevision(journal) {
    const stagedPath = path.join(this.stagingRoot, journal.stagingName);
    const revisionPath = path.join(this.revisionsRoot, journal.revisionName);
    try {
      return await this.#readRevisionPath(revisionPath, journal.reference);
    } catch (error) {
      if (error?.code !== 'FORMAL_ASSET_REVISION_NOT_FOUND') throw error;
    }
    await this.#readRevisionPath(stagedPath, journal.reference);
    try {
      await rename(stagedPath, revisionPath);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error?.code)) throw error;
      await this.#readRevisionPath(revisionPath, journal.reference);
      await rm(stagedPath, { force: true });
    }
    await syncDirectoryBestEffort(this.revisionsRoot);
    return this.#readRevisionPath(revisionPath, journal.reference);
  }

  async #recoverPendingPublication() {
    const journal = await this.#readJournal();
    if (journal === null) return;
    const currentReference = await this.#readCurrentReference();
    if (referencesMatch(journal.reference, currentReference)) {
      await this.#readRevisionPath(this.#revisionPath(journal.reference), journal.reference);
      await this.#removeRecoveryFiles(journal);
      return;
    }
    if (!referencesMatch(journal.expectedCurrentRef, currentReference)) {
      failFormalAssetCatalog(
        'FORMAL_ASSET_RECOVERY_REQUIRED',
        '正式视觉资产 publication 的 CURRENT 已偏离恢复前提'
      );
    }
    await this.#installStagedRevision(journal);
    const currentBeforeCommit = await this.#readCurrentReference();
    if (!referencesMatch(journal.expectedCurrentRef, currentBeforeCommit)) {
      failFormalAssetCatalog(
        'FORMAL_ASSET_RECOVERY_REQUIRED',
        '正式视觉资产 publication 恢复时 CAS 前提已变化'
      );
    }
    await this.#writePointer(this.currentPath, journal.reference);
    await this.#removeRecoveryFiles(journal);
  }

  async readCurrent() {
    await this.#ensureStorage();
    return this.#withPublicationLock(async () => {
      await this.#recoverPendingPublication();
      const reference = await this.#readCurrentReference();
      return reference === null
        ? null
        : this.#readRevisionPath(this.#revisionPath(reference), reference);
    });
  }

  async readRevision(referenceInput) {
    const reference = validatePublicationReference(referenceInput);
    return this.#readRevisionPath(this.#revisionPath(reference), reference);
  }

  async withStableCurrent(expectedCurrentRefInput, operation) {
    if (typeof operation !== 'function') {
      throw new TypeError('FormalAssetCatalog stable-current operation must be a function');
    }
    const expectedCurrentRef = expectedCurrentRefInput === null
      ? null
      : validatePublicationReference(expectedCurrentRefInput);
    await this.#ensureStorage();
    return this.#withPublicationLock(async () => {
      await this.#recoverPendingPublication();
      const currentReference = await this.#readCurrentReference();
      if (!referencesMatch(expectedCurrentRef, currentReference)) {
        failFormalAssetCatalog(
          'FORMAL_ASSET_CURRENT_MISMATCH',
          '正式视觉资产目录在身份分配提交前已变化'
        );
      }
      const current = currentReference === null
        ? null
        : await this.#readRevisionPath(this.#revisionPath(currentReference), currentReference);
      return operation(current);
    });
  }

  async #publish(candidateInput, expectedCurrentRefInput, operationIdInput) {
    const candidate = normalizePublicationCandidate(candidateInput);
    const expectedCurrentRef = expectedCurrentRefInput === null
      ? null
      : validatePublicationReference(expectedCurrentRefInput);
    const operationId = validateOperationId(operationIdInput);
    await this.#ensureStorage();
    await this.#recoverPendingPublication();
    const replayed = await this.#findOperationRevision(operationId);
    if (replayed !== null) {
      if (replayed.source !== candidate.source
        || replayed.reference.assetsSha256 !== assetsSha256(candidate.assets)) {
        failFormalAssetCatalog(
          'FORMAL_ASSET_OPERATION_CONFLICT',
          '正式视觉资产 publication operationId 已绑定其他 candidate'
        );
      }
      return replayed.reference;
    }
    const currentReference = await this.#readCurrentReference();
    if (!referencesMatch(expectedCurrentRef, currentReference)) {
      failFormalAssetCatalog(
        'FORMAL_ASSET_CURRENT_MISMATCH',
        '正式视觉资产目录已由其他 publication 更新'
      );
    }

    const revision = makePublicationRevision({
      candidate,
      operationId,
      publicationId: randomUUID()
    });
    const reference = revision.reference;
    const stagingName = `${reference.publicationId}.json`;
    const journal = Object.freeze({
      version: 1,
      kind: 'formal-asset-catalog-publication',
      phase: 'prepared',
      operationId,
      expectedCurrentRef,
      reference,
      stagingName,
      revisionName: stagingName
    });

    const stagedPath = this.#stagingPath(reference);
    await writeJsonFileExclusive(stagedPath, revision);
    await syncDirectoryBestEffort(this.stagingRoot);
    await this.#readRevisionPath(stagedPath, reference);
    await this.maybeFault('after_staging_persisted');
    await this.#writePointer(this.journalPath, journal);
    await this.maybeFault('after_journal_prepared');

    await this.#installStagedRevision(journal);
    const installedJournal = Object.freeze({ ...journal, phase: 'revision_installed' });
    await this.#writePointer(this.journalPath, installedJournal);
    await this.maybeFault('after_revision_installed');

    const currentBeforeCommit = await this.#readCurrentReference();
    if (!referencesMatch(expectedCurrentRef, currentBeforeCommit)) {
      failFormalAssetCatalog(
        'FORMAL_ASSET_CURRENT_MISMATCH',
        '正式视觉资产目录在 CURRENT 提交前已变化'
      );
    }
    await this.maybeFault('before_current_switched');
    await this.#writePointer(this.currentPath, reference);
    await this.maybeFault('after_current_switched');
    await this.#removeRecoveryFiles(installedJournal);
    return reference;
  }

  async publish(candidate, expectedCurrentRef, operationId) {
    const publication = this.publicationTail
      .catch(() => {})
      .then(async () => {
        await this.#ensureStorage();
        return this.#withPublicationLock(
          () => this.#publish(candidate, expectedCurrentRef, operationId)
        );
      });
    this.publicationTail = publication;
    return publication;
  }
}
