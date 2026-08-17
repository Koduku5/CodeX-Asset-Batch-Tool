import { randomUUID } from 'node:crypto';
import { open, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { fail } from './contracts.mjs';
import {
  assertPathInside,
  assertPlainExistingEntry,
  assertSafeTargetChain,
  assertTreeHasNoReparsePoints,
  lstatOrNull
} from './path-safety.mjs';

export const PROJECT_INTERNAL_DIRECTORY = '.ka';
export const PROJECT_METADATA_FILENAME = 'project.json';
export const PROJECT_STATE_DIRECTORY = 'state';
export const PROJECT_ENVELOPE_LAYOUT_VERSION = 1;
export const PROJECT_ENVELOPE_LAYOUT_OWNER = 'ka-project-envelope';

const MARKER_FILENAME = 'layout.json';
const JOURNAL_FILENAME = '.ka-migration.json';
const JOURNAL_VERSION = 1;
const STAGE_PATTERN = /^\.ka\.stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const projectEnvelopePaths = (projectRootInput) => {
  const projectRoot = resolve(projectRootInput);
  const internalRoot = join(projectRoot, PROJECT_INTERNAL_DIRECTORY);
  return Object.freeze({
    projectRoot,
    internalRoot,
    metadataPath: join(internalRoot, PROJECT_METADATA_FILENAME),
    stateRoot: join(internalRoot, PROJECT_STATE_DIRECTORY),
    markerPath: join(internalRoot, MARKER_FILENAME),
    legacyMetadataPath: join(projectRoot, PROJECT_METADATA_FILENAME),
    legacyStateRoot: join(projectRoot, PROJECT_STATE_DIRECTORY),
    journalPath: join(projectRoot, JOURNAL_FILENAME)
  });
};

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const assertMarker = async (markerPath) => {
  const info = await assertPlainExistingEntry(markerPath, '项目内部目录布局标记', 'file');
  if (info.size < 1 || info.size > 64 * 1024) fail('PROJECT_ENVELOPE_INVALID', '项目内部目录布局标记大小无效');
  let value;
  try { value = JSON.parse(await readFile(markerPath, 'utf8')); } catch (error) {
    fail('PROJECT_ENVELOPE_INVALID', '项目内部目录布局标记无法读取', error);
  }
  if (!exactKeys(value, ['owner', 'version'])
    || value.owner !== PROJECT_ENVELOPE_LAYOUT_OWNER
    || value.version !== PROJECT_ENVELOPE_LAYOUT_VERSION) {
    fail('PROJECT_ENVELOPE_INVALID', '项目内部目录布局标记版本或所有者无效');
  }
};

export const assertProjectEnvelope = async (projectRootInput) => {
  const paths = projectEnvelopePaths(projectRootInput);
  await assertPlainExistingEntry(paths.internalRoot, '项目内部目录', 'directory');
  await Promise.all([
    assertMarker(paths.markerPath),
    assertPlainExistingEntry(paths.metadataPath, '项目元数据', 'file'),
    assertPlainExistingEntry(paths.stateRoot, '项目状态目录', 'directory')
  ]);
  return paths;
};

export const createProjectEnvelope = async (projectRoot, metadata) => {
  const paths = projectEnvelopePaths(projectRoot);
  await mkdir(paths.internalRoot, { recursive: false });
  await mkdir(paths.stateRoot, { recursive: false });
  await Promise.all([
    writeFile(paths.markerPath, `${JSON.stringify({
      version: PROJECT_ENVELOPE_LAYOUT_VERSION,
      owner: PROJECT_ENVELOPE_LAYOUT_OWNER
    }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 }),
    writeFile(paths.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, {
      encoding: 'utf8', flag: 'wx', mode: 0o600
    })
  ]);
  return paths;
};

const validateJournal = (value) => {
  if (!exactKeys(value, ['owner', 'stageName', 'startedAt', 'version'])
    || value.version !== JOURNAL_VERSION
    || value.owner !== PROJECT_ENVELOPE_LAYOUT_OWNER
    || typeof value.stageName !== 'string' || !STAGE_PATTERN.test(value.stageName)
    || !Number.isFinite(Date.parse(value.startedAt))) {
    fail('PROJECT_ENVELOPE_JOURNAL_INVALID', '项目内部目录迁移日志无效');
  }
  return value;
};

const readJournal = async (journalPath) => {
  const info = await lstatOrNull(journalPath);
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 64 * 1024) {
    fail('PROJECT_ENVELOPE_JOURNAL_INVALID', '项目内部目录迁移日志不是安全普通文件');
  }
  try { return validateJournal(JSON.parse(await readFile(journalPath, 'utf8'))); } catch (error) {
    if (error?.code === 'PROJECT_ENVELOPE_JOURNAL_INVALID') throw error;
    fail('PROJECT_ENVELOPE_JOURNAL_INVALID', '项目内部目录迁移日志无法读取', error);
  }
};

const writeJournalExclusive = async (journalPath, value) => {
  let handle;
  try {
    handle = await open(journalPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
};

const stageNames = async (projectRoot) => (await readdir(projectRoot))
  .filter((name) => STAGE_PATTERN.test(name));

const assertNoForeignStages = (found, expected = null) => {
  const foreign = found.filter((name) => name !== expected);
  if (foreign.length || (!expected && found.length)) {
    fail('PROJECT_ENVELOPE_RECOVERY_REQUIRED', '项目内部目录存在无法归属的迁移暂存目录');
  }
};

const moveMetadataToStage = async (paths, stageRoot, renameImpl) => {
  const staged = join(stageRoot, PROJECT_METADATA_FILENAME);
  const [sourceInfo, stagedInfo] = await Promise.all([
    lstatOrNull(paths.legacyMetadataPath), lstatOrNull(staged)
  ]);
  if (sourceInfo && stagedInfo) fail('PROJECT_ENVELOPE_CONFLICT', '新旧项目元数据同时存在');
  if (!sourceInfo && !stagedInfo) fail('MISSING_SOURCE', '项目元数据不存在');
  if (sourceInfo) {
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) fail('INVALID_PROJECT_METADATA', '旧项目元数据不是安全普通文件');
    await renameImpl(paths.legacyMetadataPath, staged);
  }
};

const moveStateToStage = async (paths, stageRoot, renameImpl) => {
  const staged = join(stageRoot, PROJECT_STATE_DIRECTORY);
  const [sourceInfo, stagedInfo] = await Promise.all([
    lstatOrNull(paths.legacyStateRoot), lstatOrNull(staged)
  ]);
  if (sourceInfo && stagedInfo) fail('PROJECT_ENVELOPE_CONFLICT', '新旧项目状态目录同时存在');
  if (sourceInfo) {
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) fail('INVALID_DIRECTORY', '旧项目状态不是安全普通目录');
    await assertTreeHasNoReparsePoints(paths.legacyStateRoot, '旧项目状态');
    await renameImpl(paths.legacyStateRoot, staged);
  } else if (!stagedInfo) {
    await mkdir(staged, { recursive: false });
  } else if (!stagedInfo.isDirectory() || stagedInfo.isSymbolicLink()) {
    fail('INVALID_DIRECTORY', '迁移暂存状态不是安全普通目录');
  }
};

const writeStageMarker = async (stageRoot) => {
  const markerPath = join(stageRoot, MARKER_FILENAME);
  const info = await lstatOrNull(markerPath);
  if (info) return assertMarker(markerPath);
  await writeFile(markerPath, `${JSON.stringify({
    version: PROJECT_ENVELOPE_LAYOUT_VERSION,
    owner: PROJECT_ENVELOPE_LAYOUT_OWNER
  }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
};

export const migrateProjectEnvelope = async (softwareRoot, projectRootInput, {
  now = () => new Date(),
  createToken = () => randomUUID(),
  renameImpl = rename,
  removeImpl = rm
} = {}) => {
  const declaredRoot = resolve(projectRootInput);
  assertPathInside(softwareRoot, declaredRoot, '项目目录');
  await assertSafeTargetChain(softwareRoot, declaredRoot, '项目目录');
  await assertPlainExistingEntry(declaredRoot, '项目目录', 'directory');
  const projectRoot = await realpath(declaredRoot);
  const paths = projectEnvelopePaths(projectRoot);
  const foundStages = await stageNames(projectRoot);
  let journal = await readJournal(paths.journalPath);
  const hadJournal = journal !== null;
  const internalInfo = await lstatOrNull(paths.internalRoot);

  if (internalInfo) {
    if (!internalInfo.isDirectory() || internalInfo.isSymbolicLink()) fail('PROJECT_ENVELOPE_INVALID', '.ka 不是安全普通目录');
    assertNoForeignStages(foundStages, journal?.stageName ?? null);
    if (journal && foundStages.includes(journal.stageName)) {
      fail('PROJECT_ENVELOPE_CONFLICT', '正式项目内部目录与迁移暂存目录同时存在');
    }
    if (await lstatOrNull(paths.legacyMetadataPath) || await lstatOrNull(paths.legacyStateRoot)) {
      fail('PROJECT_ENVELOPE_CONFLICT', '新旧项目内部布局同时存在');
    }
    await assertProjectEnvelope(projectRoot);
    if (journal) await removeImpl(paths.journalPath, { force: true });
    return Object.freeze({ migrated: false, recovered: Boolean(journal), internalRoot: paths.internalRoot });
  }

  if (!journal) {
    assertNoForeignStages(foundStages);
    const token = createToken();
    const stageName = `.ka.stage-${token}`;
    if (!STAGE_PATTERN.test(stageName)) throw new TypeError('createToken returned an invalid envelope migration token');
    journal = {
      version: JOURNAL_VERSION,
      owner: PROJECT_ENVELOPE_LAYOUT_OWNER,
      stageName,
      startedAt: now().toISOString()
    };
    await writeJournalExclusive(paths.journalPath, journal);
  } else {
    assertNoForeignStages(foundStages, journal.stageName);
  }

  const recovering = hadJournal;
  const stageRoot = join(projectRoot, journal.stageName);
  const stageInfo = await lstatOrNull(stageRoot);
  if (!stageInfo) await mkdir(stageRoot, { recursive: false });
  else if (!stageInfo.isDirectory() || stageInfo.isSymbolicLink()) {
    fail('PROJECT_ENVELOPE_RECOVERY_REQUIRED', '项目内部目录迁移暂存路径不安全');
  }
  await moveMetadataToStage(paths, stageRoot, renameImpl);
  await moveStateToStage(paths, stageRoot, renameImpl);
  await writeStageMarker(stageRoot);
  const entries = (await readdir(stageRoot)).sort();
  if (entries.join('\0') !== [MARKER_FILENAME, PROJECT_METADATA_FILENAME, PROJECT_STATE_DIRECTORY].sort().join('\0')) {
    fail('PROJECT_ENVELOPE_RECOVERY_REQUIRED', '项目内部目录迁移暂存内容无效');
  }
  await renameImpl(stageRoot, paths.internalRoot);
  await assertProjectEnvelope(projectRoot);
  await removeImpl(paths.journalPath, { force: true });
  return Object.freeze({ migrated: true, recovered: recovering, internalRoot: paths.internalRoot });
};
