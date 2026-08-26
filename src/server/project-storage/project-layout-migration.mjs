import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  currentScreenplayStoragePaths,
  legacyProjectOwnerPath,
  legacyProjectStoragePaths,
  legacyScreenplayStoragePaths,
  PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  PROJECT_STORAGE_LAYOUT_VERSION,
  projectOwnerPath,
  projectStoragePaths,
  projectStorageLayoutVersionForScreenplayRoot,
  REQUIRED_SCREENPLAY_DIRECTORIES
} from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { migrateProjectScreenplayStorage } from './screenplay-migration.mjs';


const JOURNAL_VERSION = 1;
const JOURNAL_NAME = '.project-layout-v3-migration.json';
const STAGE_PATTERN = /^\.project-layout-v3-stage-[0-9a-f-]{36}$/u;
const BLOCKING_KEYS = Object.freeze([
  'pipelineLock', 'operationLock', 'executionLock', 'apiGuard', 'mutationLock',
  'transactionGuard', 'transactionJournal', 'transactionStages',
  'workbookDeliveryTransaction', 'promptBranchLock', 'parallelAnalysisProgressLock'
]);
const DROP_KEYS = new Set(['episodeStructures']);
const ALLOW_PREEXISTING_TARGET_KEYS = /^(?:coreference(?:Candidates|Scout|Resolver|Alias)|owner:|project:)/u;
const activeMigrations = new Map();

export class ProjectLayoutMigrationError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ProjectLayoutMigrationError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new ProjectLayoutMigrationError(code, message, cause);
};

const lstatOrNull = async (target) => {
  try { return await lstat(target); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const inside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const projectRelativeSegments = (projectRoot, target) => {
  const offset = relative(projectRoot, target);
  if (!offset || offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
    fail('PROJECT_LAYOUT_SPEC_INVALID', '项目布局迁移路径越出项目根');
  }
  return offset.split(sep);
};

const targetFromSegments = (projectRoot, value, label) => {
  if (!Array.isArray(value) || !value.length
    || value.some((segment) => typeof segment !== 'string' || !segment
      || segment === '.' || segment === '..' || /[/\\]/u.test(segment))) {
    fail('PROJECT_LAYOUT_JOURNAL_INVALID', `${label}包含无效路径`);
  }
  const target = join(projectRoot, ...value);
  if (!inside(projectRoot, target)) fail('PROJECT_LAYOUT_JOURNAL_INVALID', `${label}越出项目根`);
  return target;
};

const assertPlainTree = async (target, label, counter = { value: 0 }) => {
  const info = await lstatOrNull(target);
  if (info === null) return null;
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
    fail('PROJECT_LAYOUT_PATH_UNSAFE', `${label}不是普通文件或目录`);
  }
  counter.value += 1;
  if (counter.value > 250_000) fail('PROJECT_LAYOUT_PATH_UNSAFE', `${label}条目数量超过迁移上限`);
  if (info.isDirectory()) {
    for (const entry of await readdir(target)) {
      await assertPlainTree(join(target, entry), label, counter);
    }
  }
  return info;
};

const assertMarker = async (markerPath) => {
  const info = await lstatOrNull(markerPath);
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 64 * 1024) {
    fail('PROJECT_LAYOUT_MARKER_INVALID', '项目布局标记不是安全普通文件');
  }
  let value;
  try { value = JSON.parse(await readFile(markerPath, 'utf8')); } catch (error) {
    fail('PROJECT_LAYOUT_MARKER_INVALID', '项目布局标记无法读取', error);
  }
  if (value?.version !== PROJECT_STORAGE_LAYOUT_VERSION
    || value?.owner !== PROJECT_STORAGE_LAYOUT_MARKER_OWNER
    || Object.keys(value).sort().join('\0') !== 'owner\0version') {
    fail('PROJECT_LAYOUT_MARKER_INVALID', '项目布局标记版本或所有者无效');
  }
  return value;
};

const expectedMoves = (projectRoot, screenplayRoot) => {
  const legacy = legacyScreenplayStoragePaths(screenplayRoot);
  const current = currentScreenplayStoragePaths(screenplayRoot);
  const entries = [];
  for (const [key, source] of Object.entries(legacy)) {
    const target = current[key];
    if (!target) {
      if (DROP_KEYS.has(key)) entries.push({ key, source, target: null });
      continue;
    }
    if (resolve(source) === resolve(target)) continue;
    entries.push({ key, source, target });
  }
  for (const owner of ['gallery', 'imageRevisions']) {
    entries.push({
      key: `owner:${owner}`,
      source: legacyProjectOwnerPath(projectRoot, owner),
      target: projectOwnerPath(projectRoot, owner)
    });
  }
  const legacyProject = legacyProjectStoragePaths(projectRoot);
  const currentProject = projectStoragePaths(projectRoot);
  for (const [key, source] of Object.entries(legacyProject)) {
    entries.push({ key: `project:${key}`, source, target: currentProject[key] });
  }
  return entries;
};

const journalEntry = (projectRoot, entry, index) => ({
  key: entry.key,
  source: projectRelativeSegments(projectRoot, entry.source),
  target: entry.target ? projectRelativeSegments(projectRoot, entry.target) : null,
  stageName: `entry-${String(index + 1).padStart(3, '0')}`
});

const validateJournal = (value, projectRoot, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0')
      !== 'entries\0fromLayoutVersion\0stageName\0startedAt\0toLayoutVersion\0version'
    || value.version !== JOURNAL_VERSION
    || value.fromLayoutVersion !== 2
    || value.toLayoutVersion !== PROJECT_STORAGE_LAYOUT_VERSION
    || typeof value.stageName !== 'string' || !STAGE_PATTERN.test(value.stageName)
    || !Number.isFinite(Date.parse(value.startedAt))
    || !Array.isArray(value.entries) || !value.entries.length) {
    fail('PROJECT_LAYOUT_JOURNAL_INVALID', '项目布局迁移日志无效');
  }
  const seenKeys = new Set();
  for (const [index, entry] of value.entries.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).sort().join('\0') !== 'key\0source\0stageName\0target'
      || typeof entry.key !== 'string' || seenKeys.has(entry.key)
      || entry.stageName !== `entry-${String(index + 1).padStart(3, '0')}`) {
      fail('PROJECT_LAYOUT_JOURNAL_INVALID', '项目布局迁移条目无效');
    }
    seenKeys.add(entry.key);
    const expected = allowed.get(entry.key);
    if (!expected) fail('PROJECT_LAYOUT_JOURNAL_INVALID', `未知项目布局迁移条目：${entry.key}`);
    const source = targetFromSegments(projectRoot, entry.source, `${entry.key}.source`);
    const target = entry.target === null
      ? null
      : targetFromSegments(projectRoot, entry.target, `${entry.key}.target`);
    if (resolve(source) !== resolve(expected.source)
      || (target === null) !== (expected.target === null)
      || (target && resolve(target) !== resolve(expected.target))) {
      fail('PROJECT_LAYOUT_JOURNAL_INVALID', `项目布局迁移条目与固定规范不一致：${entry.key}`);
    }
  }
  return value;
};

const readJournal = async (journalPath, projectRoot, allowed) => {
  const info = await lstatOrNull(journalPath);
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 1024 * 1024) {
    fail('PROJECT_LAYOUT_JOURNAL_INVALID', '项目布局迁移日志不是安全普通文件');
  }
  try {
    return validateJournal(JSON.parse(await readFile(journalPath, 'utf8')), projectRoot, allowed);
  } catch (error) {
    if (error instanceof ProjectLayoutMigrationError) throw error;
    fail('PROJECT_LAYOUT_JOURNAL_INVALID', '项目布局迁移日志无法读取', error);
  }
};

const ensureRequiredDirectories = async (screenplayRoot) => {
  for (const segments of REQUIRED_SCREENPLAY_DIRECTORIES) {
    const target = join(screenplayRoot, ...segments);
    const info = await lstatOrNull(target);
    if (info === null) await mkdir(target, { recursive: true });
    else if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('PROJECT_LAYOUT_PATH_UNSAFE', `项目布局目录不是普通目录：${segments.join('/')}`);
    }
  }
};

const finishPublishedMigration = async ({ markerPath, journalPath, stageRoot, screenplayRoot }) => {
  await assertMarker(markerPath);
  await ensureRequiredDirectories(screenplayRoot);
  await rm(stageRoot, { recursive: true, force: true });
  await rm(journalPath, { force: true });
};

const migrateProjectStorageLayoutOnce = async (
  projectRootInput,
  { now = () => new Date(), createToken = () => randomUUID() } = {}
) => {
  const declaredRoot = resolve(projectRootInput);
  const rootInfo = await lstatOrNull(declaredRoot);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    fail('PROJECT_LAYOUT_ROOT_UNSAFE', '项目根不是普通目录');
  }
  const projectRoot = await realpath(declaredRoot);
  const rootMigration = await migrateProjectScreenplayStorage(projectRoot, { now, createToken });
  if (rootMigration.deferred || rootMigration.layoutVersion === 1) {
    return Object.freeze({
      migrated: rootMigration.migrated,
      recovered: rootMigration.recovered,
      deferred: true,
      layoutVersion: rootMigration.layoutVersion,
      reason: rootMigration.reason ?? 'active-or-recoverable-state'
    });
  }

  const cacheRoot = join(projectRoot, 'cache');
  const screenplayRoot = projectOwnerPath(projectRoot, 'screenplay');
  const markerPath = join(cacheRoot, '.layout.json');
  const journalPath = join(cacheRoot, JOURNAL_NAME);
  const allMoves = expectedMoves(projectRoot, screenplayRoot);
  const allowed = new Map(allMoves.map((entry) => [entry.key, entry]));
  let journal = await readJournal(journalPath, projectRoot, allowed);
  const marker = await assertMarker(markerPath);
  if (marker) {
    const stageRoot = journal ? join(cacheRoot, journal.stageName) : null;
    if (stageRoot) await finishPublishedMigration({
      markerPath, journalPath, stageRoot, screenplayRoot
    });
    else await ensureRequiredDirectories(screenplayRoot);
    return Object.freeze({
      migrated: false, recovered: Boolean(journal), deferred: false,
      layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
    });
  }

  const recovering = journal !== null;
  if (!journal) {
    const legacy = legacyScreenplayStoragePaths(screenplayRoot);
    const current = currentScreenplayStoragePaths(screenplayRoot);
    const blockers = [];
    for (const key of BLOCKING_KEYS) {
      if (await lstatOrNull(legacy[key]) || await lstatOrNull(current[key])) blockers.push(key);
    }
    for (const entry of await readdir(screenplayRoot)) {
      if (/^\.提示词分支分类-/u.test(entry)) blockers.push(entry);
    }
    if (blockers.length) {
      return Object.freeze({
        migrated: false, recovered: false, deferred: true, layoutVersion: 2,
        reason: 'active-or-recoverable-state'
      });
    }

    const selected = [];
    for (const entry of allMoves) {
      const [sourceInfo, targetInfo] = await Promise.all([
        lstatOrNull(entry.source), entry.target ? lstatOrNull(entry.target) : null
      ]);
      if (sourceInfo && targetInfo) {
        fail('PROJECT_LAYOUT_TARGET_CONFLICT', `新旧项目布局路径同时存在：${entry.key}`);
      }
      if (!sourceInfo && targetInfo && !ALLOW_PREEXISTING_TARGET_KEYS.test(entry.key)) {
        fail('PROJECT_LAYOUT_TARGET_CONFLICT', `发现没有布局标记的新版路径：${entry.key}`);
      }
      if (sourceInfo) {
        await assertPlainTree(entry.source, `项目布局迁移来源 ${entry.key}`);
        selected.push(entry);
      }
    }
    const stageName = `.project-layout-v3-stage-${createToken()}`;
    if (!STAGE_PATTERN.test(stageName)) throw new TypeError('createToken returned an invalid migration token');
    journal = {
      version: JOURNAL_VERSION,
      fromLayoutVersion: 2,
      toLayoutVersion: PROJECT_STORAGE_LAYOUT_VERSION,
      stageName,
      entries: selected.map((entry, index) => journalEntry(projectRoot, entry, index)),
      startedAt: now().toISOString()
    };
    if (!journal.entries.length) {
      await ensureRequiredDirectories(screenplayRoot);
      await writeJsonFileAtomic(markerPath, {
        version: PROJECT_STORAGE_LAYOUT_VERSION,
        owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
      });
      return Object.freeze({
        migrated: true, recovered: false, deferred: false,
        layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
      });
    }
    await writeJsonFileAtomic(journalPath, journal);
  }

  const stageRoot = join(cacheRoot, journal.stageName);
  const stageInfo = await lstatOrNull(stageRoot);
  if (stageInfo === null) await mkdir(stageRoot, { recursive: false });
  else if (!stageInfo.isDirectory() || stageInfo.isSymbolicLink()) {
    fail('PROJECT_LAYOUT_PATH_UNSAFE', '项目布局迁移暂存路径不是普通目录');
  }

  for (const entry of journal.entries) {
    const source = targetFromSegments(projectRoot, entry.source, `${entry.key}.source`);
    const target = entry.target === null
      ? null
      : targetFromSegments(projectRoot, entry.target, `${entry.key}.target`);
    const staged = join(stageRoot, entry.stageName);
    const [sourceInfo, stagedInfo, targetInfo] = await Promise.all([
      lstatOrNull(source), lstatOrNull(staged), target ? lstatOrNull(target) : null
    ]);
    const locations = [sourceInfo, stagedInfo, targetInfo].filter(Boolean).length;
    if (locations !== 1) {
      fail('PROJECT_LAYOUT_TARGET_CONFLICT', `项目布局迁移条目状态冲突：${entry.key}`);
    }
    if (sourceInfo) await rename(source, staged);
  }

  for (const entry of journal.entries) {
    if (entry.target === null) continue;
    const source = targetFromSegments(projectRoot, entry.source, `${entry.key}.source`);
    const target = targetFromSegments(projectRoot, entry.target, `${entry.key}.target`);
    const staged = join(stageRoot, entry.stageName);
    const [sourceInfo, stagedInfo, targetInfo] = await Promise.all([
      lstatOrNull(source), lstatOrNull(staged), lstatOrNull(target)
    ]);
    if (sourceInfo || (stagedInfo && targetInfo) || (!stagedInfo && !targetInfo)) {
      fail('PROJECT_LAYOUT_TARGET_CONFLICT', `项目布局发布状态冲突：${entry.key}`);
    }
    if (stagedInfo) {
      await mkdir(dirname(target), { recursive: true });
      await rename(staged, target);
    }
  }

  await ensureRequiredDirectories(screenplayRoot);
  await writeJsonFileAtomic(markerPath, {
    version: PROJECT_STORAGE_LAYOUT_VERSION,
    owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
  });
  await finishPublishedMigration({ markerPath, journalPath, stageRoot, screenplayRoot });
  return Object.freeze({
    migrated: true, recovered: recovering, deferred: false,
    layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
  });
};

export const migrateProjectStorageLayout = (
  projectRootInput,
  options = {}
) => {
  const declaredRoot = resolve(projectRootInput);
  const key = process.platform === 'win32' ? declaredRoot.toLowerCase() : declaredRoot;
  const active = activeMigrations.get(key);
  if (active) return active;

  let tracked;
  tracked = migrateProjectStorageLayoutOnce(declaredRoot, options).finally(() => {
    if (activeMigrations.get(key) === tracked) activeMigrations.delete(key);
  });
  activeMigrations.set(key, tracked);
  return tracked;
};
