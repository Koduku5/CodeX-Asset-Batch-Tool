import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  rm
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import {
  isValidScreenplaySourceManifest,
  validateScreenplayManifest
} from '../../../engine/scripts/lib/screenplay-manifest.mjs';


const SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../engine/scripts/lib/screenplay_storage_layout.json'
);
const SPEC = JSON.parse(await readFile(SPEC_PATH, 'utf8'));
const JOURNAL_FIELDS = Object.freeze([
  'version', 'fromLayoutVersion', 'toLayoutVersion', 'stageName', 'entries', 'startedAt'
]);
const STAGE_PATTERN = /^\.screenplay-layout-v2-stage-[0-9a-f-]{36}$/u;

export class ScreenplayStorageMigrationError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ScreenplayStorageMigrationError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new ScreenplayStorageMigrationError(code, message, cause);
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const isInside = (root, target) => {
  const offset = relative(root, target);
  return offset && offset !== '..' && !offset.startsWith(`..${sep}`);
};

const exactKeys = (value, fields) => value
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');

const assertOwnedEntryName = (name) => {
  if (typeof name !== 'string' || !name || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\')) {
    fail('MIGRATION_SPEC_INVALID', `剧本存储迁移条目无效：${name}`);
  }
  return name;
};

const ownedEntries = Object.freeze(SPEC.migrationEntries.map(assertOwnedEntryName));
const blockingEntries = Object.freeze(SPEC.migrationBlockingEntries.map(assertOwnedEntryName));

const assertPlainEntry = async (target, label) => {
  const info = await lstatOrNull(target);
  if (info === null) return null;
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
    fail('MIGRATION_PATH_UNSAFE', `${label}不是普通文件或目录`);
  }
  return info;
};

const validateJournal = (value) => {
  if (!exactKeys(value, JOURNAL_FIELDS)
    || value.version !== SPEC.migrationVersion
    || value.fromLayoutVersion !== 1
    || value.toLayoutVersion !== 2
    || typeof value.stageName !== 'string'
    || !STAGE_PATTERN.test(value.stageName)
    || !Array.isArray(value.entries)
    || new Set(value.entries).size !== value.entries.length
    || value.entries.some((name) => !ownedEntries.includes(name))
    || !Number.isFinite(Date.parse(value.startedAt))) {
    fail('MIGRATION_JOURNAL_INVALID', '剧本存储迁移日志无效');
  }
  return value;
};

const readJournal = async (journalPath) => {
  const info = await assertPlainEntry(journalPath, '剧本存储迁移日志');
  if (info === null) return null;
  if (!info.isFile() || info.size < 1 || info.size > 1024 * 1024) {
    fail('MIGRATION_JOURNAL_INVALID', '剧本存储迁移日志大小或类型无效');
  }
  try {
    return validateJournal(JSON.parse(await readFile(journalPath, 'utf8')));
  } catch (error) {
    if (error instanceof ScreenplayStorageMigrationError) throw error;
    fail('MIGRATION_JOURNAL_INVALID', '剧本存储迁移日志无法读取', error);
  }
};

const readJsonObject = async (target, label) => {
  const info = await assertPlainEntry(target, label);
  if (!info?.isFile() || info.size < 1 || info.size > 16 * 1024 * 1024) {
    fail('MIGRATION_STATE_INVALID', `${label}不是有效的普通 JSON 文件`);
  }
  try {
    const value = JSON.parse((await readFile(target, 'utf8')).replace(/^\uFEFF/u, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch (error) {
    fail('MIGRATION_STATE_INVALID', `${label}无法解析`, error);
  }
};

const sourceManifestFrom = (value) => isValidScreenplaySourceManifest(value?.sourceManifest)
  ? value.sourceManifest
  : null;

const validateLegacyManifest = (manifest) => {
  try {
    return validateScreenplayManifest(manifest, {
      protocolVersion: Number(SPEC.protocolVersion),
      owner: SPEC.manifestOwner,
      supportedLayoutVersions: [1, 2],
      expectedLayoutVersion: 1
    });
  } catch {
    fail('MIGRATION_STATE_INVALID', '旧版剧本存储 manifest 与 layout v1 不一致');
  }
};

const assertMigratableSourceOwnership = async (legacyRoot) => {
  const manifestPath = join(legacyRoot, SPEC.manifestFilename);
  const progressPath = join(legacyRoot, '阅读进度.json');
  const [manifestInfo, progressInfo] = await Promise.all([
    assertPlainEntry(manifestPath, '旧版剧本存储 manifest'),
    assertPlainEntry(progressPath, '旧版阅读进度')
  ]);
  if (manifestInfo && !progressInfo) {
    fail('MIGRATION_STATE_INVALID', '旧版剧本存储 manifest 缺少对应阅读进度');
  }
  const manifest = manifestInfo
    ? validateLegacyManifest(await readJsonObject(manifestPath, '旧版剧本存储 manifest'))
    : null;
  const progress = progressInfo
    ? await readJsonObject(progressPath, '旧版阅读进度')
    : null;
  const progressSourceManifest = progress ? sourceManifestFrom(progress) : null;
  if (progress && !progressSourceManifest) {
    fail('MIGRATION_STATE_INVALID', '旧版阅读进度缺少有效 sourceManifest');
  }
  if (manifest && JSON.stringify(manifest.sourceManifest) !== JSON.stringify(progressSourceManifest)) {
    fail('MIGRATION_STATE_INVALID', '旧版 manifest 与阅读进度的 sourceManifest 不一致');
  }
};

const finalizeManifest = async (targetRoot, now) => {
  const manifestPath = join(targetRoot, SPEC.manifestFilename);
  const manifestInfo = await assertPlainEntry(manifestPath, '剧本存储 manifest');
  if (manifestInfo !== null) {
    const manifest = await readJsonObject(manifestPath, '剧本存储 manifest');
    validateLegacyManifest(manifest);
    await writeJsonFileAtomic(manifestPath, {
      ...manifest,
      layoutVersion: 2,
      updatedAt: now().toISOString()
    });
    return true;
  }
  const progressPath = join(targetRoot, '阅读进度.json');
  if (await lstatOrNull(progressPath) === null) return false;
  const progress = await readJsonObject(progressPath, '阅读进度');
  const sourceManifest = sourceManifestFrom(progress);
  if (!sourceManifest) {
    fail('MIGRATION_STATE_INVALID', '阅读进度缺少有效 sourceManifest，无法建立所有权 manifest');
  }
  const timestamp = now().toISOString();
  await writeJsonFileAtomic(manifestPath, {
    protocolVersion: Number(SPEC.protocolVersion),
    layoutVersion: 2,
    owner: SPEC.manifestOwner,
    sourceManifest,
    createdAt: timestamp,
    updatedAt: timestamp
  });
  return true;
};

const rollbackStage = async (legacyRoot, stageRoot, entries) => {
  let complete = true;
  for (const name of [...entries].reverse()) {
    const source = join(legacyRoot, name);
    const staged = join(stageRoot, name);
    const [sourceInfo, stagedInfo] = await Promise.all([
      lstatOrNull(source),
      lstatOrNull(staged)
    ]);
    if (sourceInfo && stagedInfo) {
      complete = false;
      continue;
    }
    if (!sourceInfo && stagedInfo) {
      try { await rename(staged, source); } catch { complete = false; }
    }
  }
  if (complete) await rm(stageRoot, { recursive: true, force: true }).catch(() => { complete = false; });
  return complete;
};

export const migrateProjectScreenplayStorage = async (
  projectRootInput,
  { now = () => new Date(), createToken = () => randomUUID() } = {}
) => {
  const declaredRoot = resolve(projectRootInput);
  const rootInfo = await lstatOrNull(declaredRoot);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    fail('MIGRATION_ROOT_UNSAFE', '项目根不是普通目录');
  }
  const projectRoot = await realpath(declaredRoot);
  const legacyRoot = join(projectRoot, ...SPEC.layouts['1']);
  const targetRoot = join(projectRoot, ...SPEC.layouts['2']);
  const legacyInfo = await assertPlainEntry(legacyRoot, '旧版剧本存储根');
  if (!legacyInfo?.isDirectory()) fail('MIGRATION_ROOT_UNSAFE', '旧版剧本存储根不存在或不是目录');
  if (!isInside(projectRoot, targetRoot)) fail('MIGRATION_SPEC_INVALID', '新版剧本存储根越出项目');
  const journalPath = join(legacyRoot, SPEC.migrationJournalFilename);
  let journal = await readJournal(journalPath);
  const recovering = journal !== null;

  if (!journal) {
    let targetInfo = await assertPlainEntry(targetRoot, '新版剧本存储根');
    const entries = [];
    for (const name of ownedEntries) {
      if (await assertPlainEntry(join(legacyRoot, name), `旧版剧本存储条目 ${name}`)) entries.push(name);
    }
    if (targetInfo !== null) {
      if (!targetInfo.isDirectory()) fail('MIGRATION_TARGET_CONFLICT', '新版剧本存储根不是目录');
      if (entries.length) {
        if ((await readdir(targetRoot)).length) {
          fail('MIGRATION_TARGET_CONFLICT', '新旧剧本存储根同时含有所有者数据');
        }
        await rmdir(targetRoot);
        targetInfo = null;
      } else {
        return Object.freeze({ migrated: false, recovered: false, deferred: false, layoutVersion: 2 });
      }
    }
    if (!entries.length) {
      return Object.freeze({ migrated: false, recovered: false, deferred: false, layoutVersion: null });
    }
    await assertMigratableSourceOwnership(legacyRoot);
    const blockers = [];
    for (const name of blockingEntries) {
      if (await lstatOrNull(join(legacyRoot, name))) blockers.push(name);
    }
    for (const entry of await readdir(legacyRoot)) {
      if (/^\.提示词分支分类-/u.test(entry)) blockers.push(entry);
    }
    if (blockers.length) {
      return Object.freeze({
        migrated: false,
        recovered: false,
        deferred: true,
        layoutVersion: 1,
        reason: 'active-or-recoverable-state'
      });
    }
    const stageName = `.screenplay-layout-v2-stage-${createToken()}`;
    if (!STAGE_PATTERN.test(stageName)) throw new TypeError('createToken returned an invalid migration token');
    journal = {
      version: SPEC.migrationVersion,
      fromLayoutVersion: 1,
      toLayoutVersion: 2,
      stageName,
      entries,
      startedAt: now().toISOString()
    };
    await writeJsonFileAtomic(journalPath, journal);
  }

  const stageRoot = join(legacyRoot, journal.stageName);
  const targetInfo = await assertPlainEntry(targetRoot, '新版剧本存储根');
  if (targetInfo !== null) {
    if (!targetInfo.isDirectory()) fail('MIGRATION_TARGET_CONFLICT', '新版剧本存储根不是目录');
    if (await lstatOrNull(stageRoot)) fail('MIGRATION_TARGET_CONFLICT', '迁移发布后仍存在暂存目录');
    for (const name of journal.entries) {
      if (await lstatOrNull(join(legacyRoot, name))) {
        fail('MIGRATION_TARGET_CONFLICT', '迁移发布后旧目录又出现所有者数据');
      }
    }
    await finalizeManifest(targetRoot, now);
    await rm(journalPath, { force: true });
    return Object.freeze({ migrated: true, recovered: true, deferred: false, layoutVersion: 2 });
  }

  let published = false;
  try {
    const stageInfo = await assertPlainEntry(stageRoot, '剧本存储迁移暂存目录');
    if (stageInfo === null) await mkdir(stageRoot, { recursive: false });
    else if (!stageInfo.isDirectory()) fail('MIGRATION_PATH_UNSAFE', '剧本存储迁移暂存路径不是目录');

    for (const name of journal.entries) {
      const source = join(legacyRoot, name);
      const staged = join(stageRoot, name);
      const [sourceInfo, stagedInfo] = await Promise.all([
        assertPlainEntry(source, `旧版剧本存储条目 ${name}`),
        assertPlainEntry(staged, `迁移暂存条目 ${name}`)
      ]);
      if (sourceInfo && stagedInfo) fail('MIGRATION_TARGET_CONFLICT', `迁移条目重复：${name}`);
      if (!sourceInfo && !stagedInfo) fail('MIGRATION_STATE_INVALID', `迁移条目丢失：${name}`);
      if (sourceInfo) await rename(source, staged);
    }
    await rename(stageRoot, targetRoot);
    published = true;
    await finalizeManifest(targetRoot, now);
    await rm(journalPath, { force: true });
    return Object.freeze({ migrated: true, recovered: recovering, deferred: false, layoutVersion: 2 });
  } catch (error) {
    if (!published) {
      const rolledBack = await rollbackStage(legacyRoot, stageRoot, journal.entries);
      if (rolledBack) await rm(journalPath, { force: true }).catch(() => {});
    }
    if (error instanceof ScreenplayStorageMigrationError) throw error;
    fail('MIGRATION_FAILED', '剧本存储布局迁移失败', error);
  }
};
