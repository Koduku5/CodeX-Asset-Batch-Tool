import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { readStableFileSnapshot } from '../pipeline-runtime/image-validation.mjs';
import {
  canonicalJson,
  readJsonFile,
  writeJsonAtomic,
} from '../pipeline-runtime/runtime-core.mjs';
import { parseWorkbookScopeReceipt } from './scope-receipt.mjs';

const DELIVERY_PROTOCOL_VERSION = 1;
const JOURNAL_FIELDS = Object.freeze([
  'createdAt',
  'nextReceipt',
  'nextWorkbookSha256',
  'ownerPid',
  'phase',
  'previousWorkbookExists',
  'previousWorkbookSha256',
  'protocolVersion',
  'tempFileName',
  'token',
  'updatedAt',
]);
const JOURNAL_PHASES = new Set(['prepared', 'workbook_written', 'receipt_written']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/iu;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

const hasExactFields = (value, expected) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).length === expected.length
  && expected.every((field) => Object.hasOwn(value, field));

const validTimestamp = (value) => typeof value === 'string'
  && /(?:Z|[+-]\d{2}:\d{2})$/iu.test(value)
  && Number.isFinite(Date.parse(value));

const validTempFileName = (value) => typeof value === 'string'
  && value.length > 4
  && value.length <= 255
  && value.endsWith('.tmp')
  && path.basename(value) === value
  && value !== '.'
  && value !== '..';

const snapshotsMatchJournalBaseline = (snapshot, journal) => snapshot.exists
  ? journal.previousWorkbookExists
    && snapshot.sha256 === journal.previousWorkbookSha256
  : !journal.previousWorkbookExists;

const parseJournal = (value) => {
  let nextReceipt;
  try {
    nextReceipt = parseWorkbookScopeReceipt(value?.nextReceipt);
  } catch {
    throw new Error('工作簿交付事务日志无效：范围记录损坏');
  }
  if (!hasExactFields(value, JOURNAL_FIELDS)
    || value.protocolVersion !== DELIVERY_PROTOCOL_VERSION
    || !JOURNAL_PHASES.has(value.phase)
    || !UUID_PATTERN.test(value.token ?? '')
    || !Number.isInteger(value.ownerPid)
    || value.ownerPid < 1
    || !validTimestamp(value.createdAt)
    || !validTimestamp(value.updatedAt)
    || !validTempFileName(value.tempFileName)
    || typeof value.previousWorkbookExists !== 'boolean'
    || (value.previousWorkbookExists
      ? !SHA256_PATTERN.test(value.previousWorkbookSha256 ?? '')
      : value.previousWorkbookSha256 !== null)
    || !SHA256_PATTERN.test(value.nextWorkbookSha256 ?? '')
    || nextReceipt.workbookSha256 !== value.nextWorkbookSha256) {
    throw new Error('工作簿交付事务日志无效，已停止自动恢复');
  }
  return Object.freeze({ ...value, nextReceipt });
};

const readJournal = async (journalPath) => parseJournal(await readJsonFile(journalPath, {
  label: '工作簿交付事务日志',
}));

const syncDirectory = async (directoryPath) => {
  let handle;
  try {
    handle = await fs.open(directoryPath, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is not supported by every Windows filesystem.
  } finally {
    await handle?.close().catch(() => {});
  }
};

const cleanup = async ({ journalPath, tempWorkbookPath }) => {
  await fs.rm(tempWorkbookPath, { force: true });
  await fs.rm(journalPath, { force: true });
  await Promise.all([
    syncDirectory(path.dirname(tempWorkbookPath)),
    syncDirectory(path.dirname(journalPath)),
  ]);
};

const assertExpectedPreviousSnapshot = (actual, expected) => {
  const matches = actual.exists === Boolean(expected?.exists)
    && (!actual.exists || (actual.sha256 === expected.sha256 && actual.size === expected.size));
  if (!matches) {
    throw new Error('现有交付工作簿在事务准备前发生变化，已停止覆盖');
  }
};

const writePhase = async (journalPath, journal, phase) => {
  const updated = parseJournal({
    ...journal,
    phase,
    updatedAt: new Date().toISOString(),
  });
  await writeJsonAtomic(journalPath, updated);
  return updated;
};

const verifyInstalledReceipt = async (receiptPath, expected) => {
  const installed = parseWorkbookScopeReceipt(await readJsonFile(receiptPath, {
    label: '资产表范围记录',
  }));
  if (canonicalJson(installed) !== canonicalJson(expected)) {
    throw new Error('资产表范围记录写入后校验失败');
  }
};

export const prepareWorkbookDelivery = async ({
  journalPath,
  tempWorkbookPath,
  workbookPath,
  receiptPath,
  nextReceipt,
  expectedPreviousWorkbookSnapshot,
}) => {
  if (path.dirname(tempWorkbookPath) !== path.dirname(workbookPath)) {
    throw new Error('工作簿交付临时文件必须与目标文件位于同一目录');
  }
  const tempFileName = path.basename(tempWorkbookPath);
  if (!validTempFileName(tempFileName)) throw new Error('工作簿交付临时文件名无效');
  const parsedReceipt = parseWorkbookScopeReceipt(nextReceipt);
  const [tempSnapshot, previousSnapshot, existingJournal] = await Promise.all([
    readStableFileSnapshot(tempWorkbookPath),
    readStableFileSnapshot(workbookPath),
    fs.stat(journalPath).then((stat) => stat.isFile()).catch((error) => {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }),
  ]);
  if (existingJournal) throw new Error('已有未恢复的工作簿交付事务，禁止开始新的提交');
  if (!tempSnapshot.exists || !SHA256_PATTERN.test(tempSnapshot.sha256 ?? '')) {
    throw new Error('工作簿交付临时文件缺失或校验失败');
  }
  if (parsedReceipt.workbookSha256 !== tempSnapshot.sha256) {
    throw new Error('工作簿交付临时文件与范围记录指纹不一致');
  }
  assertExpectedPreviousSnapshot(previousSnapshot, expectedPreviousWorkbookSnapshot);

  const now = new Date().toISOString();
  const journal = parseJournal({
    protocolVersion: DELIVERY_PROTOCOL_VERSION,
    token: randomUUID(),
    ownerPid: process.pid,
    phase: 'prepared',
    tempFileName,
    previousWorkbookExists: previousSnapshot.exists,
    previousWorkbookSha256: previousSnapshot.exists ? previousSnapshot.sha256 : null,
    nextWorkbookSha256: tempSnapshot.sha256,
    nextReceipt: parsedReceipt,
    createdAt: now,
    updatedAt: now,
  });
  await writeJsonAtomic(journalPath, journal);
  return Object.freeze({ token: journal.token });
};

export const commitPreparedWorkbookDelivery = async ({
  journalPath,
  tempWorkbookPath,
  workbookPath,
  receiptPath,
  token,
}) => {
  let journal = await readJournal(journalPath);
  if (journal.token !== token || journal.tempFileName !== path.basename(tempWorkbookPath)) {
    throw new Error('工作簿交付事务令牌不匹配');
  }

  let currentSnapshot = await readStableFileSnapshot(workbookPath);
  if (currentSnapshot.sha256 !== journal.nextWorkbookSha256) {
    if (!snapshotsMatchJournalBaseline(currentSnapshot, journal)) {
      throw new Error('工作簿交付目标在提交期间发生变化，已停止覆盖');
    }
    const tempSnapshot = await readStableFileSnapshot(tempWorkbookPath);
    if (!tempSnapshot.exists || tempSnapshot.sha256 !== journal.nextWorkbookSha256) {
      throw new Error('工作簿交付临时文件在提交期间发生变化');
    }
    await fs.rename(tempWorkbookPath, workbookPath);
    currentSnapshot = await readStableFileSnapshot(workbookPath);
    if (!currentSnapshot.exists || currentSnapshot.sha256 !== journal.nextWorkbookSha256) {
      throw new Error('资产表写入后校验失败');
    }
  }

  journal = await writePhase(journalPath, journal, 'workbook_written');
  await writeJsonAtomic(receiptPath, journal.nextReceipt);
  await verifyInstalledReceipt(receiptPath, journal.nextReceipt);
  journal = await writePhase(journalPath, journal, 'receipt_written');
  await cleanup({ journalPath, tempWorkbookPath });
  return journal.nextReceipt;
};

export const recoverWorkbookDelivery = async ({
  journalPath,
  workbookPath,
  receiptPath,
}) => {
  const exists = await fs.stat(journalPath).then((stat) => stat.isFile()).catch((error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  });
  if (!exists) return Object.freeze({ recovered: false, outcome: null });

  const journal = await readJournal(journalPath);
  const tempWorkbookPath = path.join(path.dirname(workbookPath), journal.tempFileName);
  if (path.dirname(tempWorkbookPath) !== path.dirname(workbookPath)) {
    throw new Error('工作簿交付事务临时路径越界，已停止自动恢复');
  }
  const currentSnapshot = await readStableFileSnapshot(workbookPath);
  if (currentSnapshot.exists && currentSnapshot.sha256 === journal.nextWorkbookSha256) {
    await writeJsonAtomic(receiptPath, journal.nextReceipt);
    await verifyInstalledReceipt(receiptPath, journal.nextReceipt);
    await cleanup({ journalPath, tempWorkbookPath });
    return Object.freeze({ recovered: true, outcome: 'committed' });
  }
  if (snapshotsMatchJournalBaseline(currentSnapshot, journal)) {
    await cleanup({ journalPath, tempWorkbookPath });
    return Object.freeze({ recovered: true, outcome: 'aborted' });
  }
  throw new Error('工作簿交付事务无法安全恢复：目标文件既不匹配旧版本，也不匹配待提交版本');
};
