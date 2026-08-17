import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { Readable } from 'node:stream';

import {
  MAX_SCREENPLAY_FILES,
  MAX_TOTAL_SCREENPLAY_BYTES,
  SCREENPLAY_SUFFIXES,
  fail,
  sanitizeScreenplayFilename
} from './contracts.mjs';
import { assertPathInside, assertSafeTargetChain, lstatOrNull, samePath } from './path-safety.mjs';

const SCREENPLAY_SUFFIX_SET = new Set(SCREENPLAY_SUFFIXES);
const IMPORT_JOURNAL_PATTERN = /^\.upload-journal-([0-9a-f-]{36})\.json$/u;
const IMPORT_JOURNAL_STAGE_PATTERN = /^\.upload-journal-stage-([0-9a-f-]{36})\.tmp$/u;
const IMPORT_TEMP_PATTERN = /^\.upload-([0-9a-f-]{36})\.tmp$/u;
const IMPORT_BACKUP_PATTERN = /^\.upload-backup-([0-9a-f-]{36})\.tmp$/u;

const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set([
  'EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EPERM'
]);

const sha256File = async (filePath) => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) digest.update(chunk);
  return digest.digest('hex');
};

export const syncScreenplayDirectoryBestEffort = async (
  directoryPath,
  { openDirectory = open } = {}
) => {
  let handle = null;
  try {
    handle = await openDirectory(directoryPath, 'r');
    await handle.sync();
    return true;
  } catch (error) {
    if (DIRECTORY_SYNC_UNSUPPORTED_CODES.has(error?.code)) return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export const writeScreenplayImportJournalAtomic = async (
  screenplayRoot,
  journalPath,
  value,
  {
    openFile = open,
    renameFile = rename,
    removeFile = rm,
    syncDirectory = syncScreenplayDirectoryBestEffort
  } = {}
) => {
  const stagePath = join(screenplayRoot, `.upload-journal-stage-${randomUUID()}.tmp`);
  let handle = null;
  try {
    handle = await openFile(stagePath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = null;
    await renameFile(stagePath, journalPath);
    await syncDirectory(screenplayRoot);
  } finally {
    await handle?.close().catch(() => {});
    await removeFile(stagePath, { force: true }).catch(() => {});
  }
};

const readImportJournal = async (journalPath, expectedProjectId) => {
  const info = await lstatOrNull(journalPath);
  if (!info?.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 16 * 1024) {
    fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复日志不安全：${basename(journalPath)}`);
  }
  let value;
  try {
    value = JSON.parse(await readFile(journalPath, 'utf8'));
  } catch (error) {
    fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复日志损坏：${basename(journalPath)}`, error);
  }
  const keys = value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value).sort()
    : [];
  const expectedKeys = [
    'backupName', 'finalName', 'incomingSha256', 'incomingSize',
    'projectId', 'tempName', 'version'
  ].sort();
  if (
    JSON.stringify(keys) !== JSON.stringify(expectedKeys)
    || value.version !== 1
    || value.projectId !== expectedProjectId
    || sanitizeScreenplayFilename(value.finalName) !== value.finalName
    || !IMPORT_TEMP_PATTERN.test(value.tempName)
    || !IMPORT_BACKUP_PATTERN.test(value.backupName)
    || !Number.isSafeInteger(value.incomingSize)
    || value.incomingSize <= 0
    || typeof value.incomingSha256 !== 'string'
    || !/^[a-f0-9]{64}$/u.test(value.incomingSha256)
  ) {
    fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复日志字段无效：${basename(journalPath)}`);
  }
  return value;
};

const describeArtifacts = (names) => names.slice(0, 5).join(', ');

const removeRecoveryArtifacts = async (screenplayRoot, paths, syncDirectory) => {
  for (const path of paths) await rm(path, { force: true });
  await syncDirectory(screenplayRoot);
};

export const recoverScreenplayImports = async ({
  softwareRoot,
  projectId,
  screenplayRoot,
  renameFile = rename,
  syncDirectory = syncScreenplayDirectoryBestEffort
}) => {
  await assertSafeTargetChain(softwareRoot, screenplayRoot, `项目 ${projectId}/剧本`);
  const entries = await readdir(screenplayRoot, { withFileTypes: true });
  const journals = [];
  const temporaryUploads = [];
  const backups = [];
  const journalStages = [];
  const unknownArtifacts = [];
  for (const entry of entries) {
    if (!entry.name.startsWith('.upload-')) continue;
    const artifactPath = join(screenplayRoot, entry.name);
    const info = await lstatOrNull(artifactPath);
    if (!info?.isFile() || info.isSymbolicLink()) {
      fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复保留物不是安全普通文件：${entry.name}`);
    }
    if (IMPORT_JOURNAL_PATTERN.test(entry.name)) journals.push(entry.name);
    else if (IMPORT_BACKUP_PATTERN.test(entry.name)) backups.push(entry.name);
    else if (IMPORT_TEMP_PATTERN.test(entry.name)) temporaryUploads.push(entry.name);
    else if (IMPORT_JOURNAL_STAGE_PATTERN.test(entry.name)) journalStages.push(entry.name);
    else unknownArtifacts.push(entry.name);
  }
  journals.sort();
  temporaryUploads.sort();
  backups.sort();
  journalStages.sort();
  unknownArtifacts.sort();
  if (unknownArtifacts.length > 0) {
    fail(
      'SCREENPLAY_RECOVERY_REQUIRED',
      `检测到无法识别的剧本导入保留物；已原样保留：${describeArtifacts(unknownArtifacts)}`
    );
  }

  const records = [];
  const referencedTemps = new Set();
  const referencedBackups = new Set();
  const referencedFinals = new Set();
  for (const journalName of journals) {
    const journalPath = join(screenplayRoot, journalName);
    const journal = await readImportJournal(journalPath, projectId);
    if (
      referencedTemps.has(journal.tempName)
      || referencedBackups.has(journal.backupName)
      || referencedFinals.has(journal.finalName)
    ) {
      fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复日志重复引用保留物：${journalName}`);
    }
    referencedTemps.add(journal.tempName);
    referencedBackups.add(journal.backupName);
    referencedFinals.add(journal.finalName);
    records.push({ journalPath, journal });
  }
  const orphanedBackups = backups.filter((name) => !referencedBackups.has(name)).sort();
  if (orphanedBackups.length > 0) {
    fail(
      'SCREENPLAY_RECOVERY_REQUIRED',
      `检测到缺少可信恢复日志的剧本导入备份；无法证明其目标，已原样保留：${describeArtifacts(orphanedBackups)}`
    );
  }
  const discardable = [
    ...journalStages,
    ...temporaryUploads.filter((name) => !referencedTemps.has(name))
  ].sort();
  if (discardable.length > 0) {
    await removeRecoveryArtifacts(
      screenplayRoot,
      discardable.map((name) => join(screenplayRoot, name)),
      syncDirectory
    );
  }

  const recovered = [];
  for (const { journalPath, journal } of records) {
    const finalPath = join(screenplayRoot, journal.finalName);
    const temporaryPath = join(screenplayRoot, journal.tempName);
    const backupPath = join(screenplayRoot, journal.backupName);
    for (const [target, label] of [
      [finalPath, '目标'], [temporaryPath, '临时文件'], [backupPath, '备份']
    ]) {
      assertPathInside(softwareRoot, target, `剧本导入恢复${label}`);
      const info = await lstatOrNull(target);
      if (info?.isSymbolicLink() || (info && !info.isFile())) {
        fail('SCREENPLAY_RECOVERY_REQUIRED', `剧本导入恢复${label}不是安全普通文件：${basename(target)}`);
      }
    }
    const finalInfo = await lstatOrNull(finalPath);
    const backupInfo = await lstatOrNull(backupPath);
    const installed = finalInfo?.size === journal.incomingSize
      && await sha256File(finalPath).catch(() => '') === journal.incomingSha256;
    if (installed) {
      await removeRecoveryArtifacts(
        screenplayRoot,
        [backupPath, temporaryPath, journalPath],
        syncDirectory
      );
      recovered.push({ filename: journal.finalName, outcome: 'installed' });
      continue;
    }
    if (backupInfo?.isFile() && !finalInfo) {
      await renameFile(backupPath, finalPath);
      await syncDirectory(screenplayRoot);
      await removeRecoveryArtifacts(screenplayRoot, [temporaryPath, journalPath], syncDirectory);
      recovered.push({ filename: journal.finalName, outcome: 'restored' });
      continue;
    }
    if (finalInfo?.isFile() && !backupInfo) {
      await removeRecoveryArtifacts(screenplayRoot, [temporaryPath, journalPath], syncDirectory);
      recovered.push({ filename: journal.finalName, outcome: 'unchanged' });
      continue;
    }
    fail(
      'SCREENPLAY_RECOVERY_REQUIRED',
      `剧本 ${journal.finalName} 的导入状态无法安全判定；已保留目标、备份与恢复日志`
    );
  }
  return Object.freeze(recovered);
};

export const validateScreenplayCollection = async ({
  screenplayRoot,
  finalPath,
  incomingSize,
  maxScreenplayFiles,
  maxTotalScreenplayBytes
}) => {
  let fileCount = 1;
  let totalBytes = incomingSize;
  const entries = await readdir(screenplayRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('~$') || !SCREENPLAY_SUFFIX_SET.has(extname(entry.name).toLocaleLowerCase('en-US'))) {
      continue;
    }
    const entryPath = join(screenplayRoot, entry.name);
    if (samePath(entryPath, finalPath)) continue;
    const info = await lstatOrNull(entryPath);
    if (info?.isSymbolicLink()) fail('UNSAFE_REPARSE_POINT', `剧本来源不能是符号链接或目录联接：${entry.name}`);
    if (!info?.isFile()) continue;
    fileCount += 1;
    totalBytes += info.size;
    if (fileCount > maxScreenplayFiles) {
      fail('TOO_MANY_SCREENPLAYS', `剧本来源文件不能超过 ${maxScreenplayFiles} 个`);
    }
    if (totalBytes > maxTotalScreenplayBytes) {
      fail('SCREENPLAY_COLLECTION_TOO_LARGE', `剧本来源文件总大小不能超过 ${maxTotalScreenplayBytes} 字节`);
    }
  }
  return Object.freeze({ fileCount, totalBytes });
};

const writeAll = async (handle, bytes) => {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, null);
    if (!bytesWritten) fail('UPLOAD_WRITE_FAILED', '剧本临时文件写入中断');
    offset += bytesWritten;
  }
};

const toAsyncIterable = (stream) => {
  if (stream && typeof stream[Symbol.asyncIterator] === 'function') return stream;
  if (stream && typeof stream.getReader === 'function') return Readable.fromWeb(stream);
  fail('INVALID_UPLOAD_BODY', 'stream 必须是可读取的数据流');
};

export const prepareScreenplayImport = ({ filename, buffer, stream, overwrite = false } = {}) => {
  if (typeof overwrite !== 'boolean') fail('INVALID_OVERWRITE_OPTION', 'overwrite 必须是布尔值');
  const hasBuffer = buffer !== undefined;
  const hasStream = stream !== undefined;
  if (hasBuffer === hasStream) fail('INVALID_UPLOAD_BODY', 'buffer 和 stream 必须且只能提供一个');
  if (hasBuffer && !(buffer instanceof Uint8Array)) {
    fail('INVALID_UPLOAD_BODY', 'buffer 必须是 Buffer 或 Uint8Array');
  }
  return Object.freeze({
    safeFilename: sanitizeScreenplayFilename(filename),
    buffer,
    stream,
    overwrite,
    hasBuffer
  });
};

export const storeScreenplay = async ({
  softwareRoot,
  projectId,
  screenplayRoot,
  maxScreenplayBytes,
  maxScreenplayFiles = MAX_SCREENPLAY_FILES,
  maxTotalScreenplayBytes = MAX_TOTAL_SCREENPLAY_BYTES,
  request,
  renameFile = rename,
  journalWriter = writeScreenplayImportJournalAtomic,
  syncDirectory = syncScreenplayDirectoryBestEffort
}) => {
  if (typeof renameFile !== 'function') throw new TypeError('renameFile must be a function');
  if (typeof journalWriter !== 'function') throw new TypeError('journalWriter must be a function');
  if (typeof syncDirectory !== 'function') throw new TypeError('syncDirectory must be a function');
  const { safeFilename, buffer, stream, overwrite, hasBuffer } = request;
  await assertSafeTargetChain(softwareRoot, screenplayRoot, `项目 ${projectId}/剧本`);
  const finalPath = join(screenplayRoot, safeFilename);
  assertPathInside(softwareRoot, finalPath, '剧本目标文件');
  const initialTarget = await lstatOrNull(finalPath);
  if (initialTarget?.isSymbolicLink()) fail('UNSAFE_REPARSE_POINT', '剧本目标不能是符号链接或目录联接');
  if (initialTarget && !initialTarget.isFile()) fail('INVALID_FILE', '同名剧本目标不是普通文件');
  if (initialTarget && !overwrite) fail('SCREENPLAY_EXISTS', `剧本 ${safeFilename} 已存在；覆盖需要显式指定 overwrite: true`);

  const temporaryPath = join(screenplayRoot, `.upload-${randomUUID()}.tmp`);
  const handle = await open(temporaryPath, 'wx', 0o600);
  let size = 0;
  const incomingDigest = createHash('sha256');
  try {
    const chunks = hasBuffer ? [buffer] : toAsyncIterable(stream);
    for await (const rawChunk of chunks) {
      const chunk = typeof rawChunk === 'string'
        ? Buffer.from(rawChunk)
        : rawChunk instanceof Uint8Array
          ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
          : null;
      if (chunk === null) fail('INVALID_UPLOAD_BODY', '上传流只能包含字符串或字节数据');
      size += chunk.byteLength;
      if (size > maxScreenplayBytes) {
        fail('SCREENPLAY_TOO_LARGE', `单个剧本不能超过 ${maxScreenplayBytes} 字节`);
      }
      incomingDigest.update(chunk);
      await writeAll(handle, chunk);
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  if (size <= 0) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    fail('EMPTY_SCREENPLAY', '剧本文件不能为空');
  }

  let backupPath = null;
  let journalPath = null;
  try {
    await validateScreenplayCollection({
      screenplayRoot,
      finalPath,
      incomingSize: size,
      maxScreenplayFiles,
      maxTotalScreenplayBytes
    });
    const currentTarget = await lstatOrNull(finalPath);
    if (currentTarget?.isSymbolicLink()) fail('UNSAFE_REPARSE_POINT', '剧本目标不能是符号链接或目录联接');
    if (currentTarget && !currentTarget.isFile()) fail('INVALID_FILE', '同名剧本目标不是普通文件');
    if (currentTarget && !overwrite) fail('SCREENPLAY_EXISTS', `剧本 ${safeFilename} 已存在；覆盖需要显式指定 overwrite: true`);
    if (currentTarget) {
      backupPath = join(screenplayRoot, `.upload-backup-${randomUUID()}.tmp`);
      journalPath = join(screenplayRoot, `.upload-journal-${randomUUID()}.json`);
      await journalWriter(screenplayRoot, journalPath, {
        version: 1,
        projectId,
        finalName: safeFilename,
        tempName: basename(temporaryPath),
        backupName: basename(backupPath),
        incomingSize: size,
        incomingSha256: incomingDigest.digest('hex')
      });
      await renameFile(finalPath, backupPath);
      await syncDirectory(screenplayRoot);
    }
    try {
      await renameFile(temporaryPath, finalPath);
      await syncDirectory(screenplayRoot);
    } catch (installError) {
      if (backupPath) {
        try {
          await renameFile(backupPath, finalPath);
          await syncDirectory(screenplayRoot);
          await rm(temporaryPath, { force: true });
          await rm(journalPath, { force: true });
          await syncDirectory(screenplayRoot);
          backupPath = null;
          journalPath = null;
        } catch (restoreError) {
          fail(
            'SCREENPLAY_RECOVERY_REQUIRED',
            `剧本覆盖安装失败，旧剧本已保留为 ${basename(backupPath)}；请保留该备份并重试恢复`,
            new AggregateError([installError, restoreError], '剧本安装与旧文件恢复均失败')
          );
        }
      }
      throw installError;
    }
    if (backupPath) {
      const installedTarget = await lstatOrNull(finalPath);
      if (!installedTarget?.isFile() || installedTarget.isSymbolicLink()) {
        fail(
          'SCREENPLAY_RECOVERY_REQUIRED',
          `剧本覆盖结果无法确认，旧剧本已保留为 ${basename(backupPath)}；请保留该备份并重试恢复`
        );
      }
      await rm(backupPath, { force: true });
      await rm(journalPath, { force: true });
      await syncDirectory(screenplayRoot);
      backupPath = null;
      journalPath = null;
    }
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
  return Object.freeze({ projectId, filename: safeFilename, path: finalPath, size });
};
