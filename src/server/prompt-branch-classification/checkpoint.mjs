import { createHash } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { exactKeys, fail, SHA256_PATTERN } from './contracts.mjs';

const CHECKPOINT_VERSION = 2;
const LEGACY_CHECKPOINT_VERSION = 1;
const MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_ITEMS = 50_000;

const outside = (root, candidate) => {
  const offset = relative(root, candidate);
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const assertPlain = async (root, target, kind) => {
  if (outside(root, target)) fail('UNSAFE_PROJECT_PATH', '提示词分支分类缓存路径越出项目根');
  const offset = relative(root, target);
  let cursor = root;
  for (const part of offset ? offset.split(sep) : []) {
    cursor = resolve(cursor, part);
    const info = await lstatOrNull(cursor);
    if (info === null || info.isSymbolicLink()) {
      fail('UNSAFE_PROJECT_PATH', '提示词分支分类缓存路径不安全');
    }
  }
  const info = await lstatOrNull(target);
  if (kind === 'file' && !info?.isFile()) fail('UNSAFE_PROJECT_PATH', '提示词分支分类缓存不是普通文件');
  if (kind === 'directory' && !info?.isDirectory()) fail('UNSAFE_PROJECT_PATH', '提示词分支分类缓存目录不可用');
  return info;
};

const sha256Json = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const makeClassificationFingerprint = (item) => sha256Json(item);
const legacySemanticItem = ({
  sourceInputFingerprint: _sourceInputFingerprint,
  routeFingerprint: _routeFingerprint,
  referenceAnalysisFingerprint: _referenceAnalysisFingerprint,
  candidateRegistryFingerprint: _candidateRegistryFingerprint,
  ...item
}) => item;
const makeLegacyInputFingerprint = (catalogApi, semanticItems) => sha256Json({
  catalogFingerprint: catalogApi.catalogFingerprint,
  conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
  items: semanticItems.map(legacySemanticItem)
});

const validPlaceholderValue = (value) => exactKeys(value, ['field', 'occurrence', 'marker', 'value'])
  && typeof value.field === 'string' && value.field.length > 0
  && Number.isSafeInteger(value.occurrence) && value.occurrence > 0
  && typeof value.marker === 'string' && value.marker.length > 0
  && typeof value.value === 'string' && value.value.length > 0;

const validCachedAssignment = (value, key) => exactKeys(
  value,
  ['key', 'selectedConditionModuleIds', 'placeholderValues']
)
  && value.key === key
  && Array.isArray(value.selectedConditionModuleIds)
  && value.selectedConditionModuleIds.every((id) => typeof id === 'string' && id.length > 0)
  && new Set(value.selectedConditionModuleIds).size === value.selectedConditionModuleIds.length
  && Array.isArray(value.placeholderValues)
  && value.placeholderValues.every(validPlaceholderValue);

const parseV2Entries = (document) => {
  if (!exactKeys(document, [
    'version', 'catalogFingerprint', 'conditionRegistryFingerprint', 'items'
  ])
    || document.version !== CHECKPOINT_VERSION
    || !SHA256_PATTERN.test(document.catalogFingerprint)
    || !SHA256_PATTERN.test(document.conditionRegistryFingerprint)
    || !Array.isArray(document.items)
    || document.items.length > MAX_CACHE_ITEMS) return null;
  const entries = new Map();
  for (const saved of document.items) {
    if (!exactKeys(saved, ['key', 'classificationFingerprint', 'assignment'])
      || typeof saved.key !== 'string' || !saved.key || saved.key.length > 200
      || !SHA256_PATTERN.test(saved.classificationFingerprint)
      || entries.has(saved.key)
      || !validCachedAssignment(saved.assignment, saved.key)) return null;
    entries.set(saved.key, saved);
  }
  return entries;
};

const migrateV1Entries = ({ document, legacyInputFingerprint, pages, validateAssignments, fingerprints }) => {
  if (!exactKeys(document, [
    'version', 'inputFingerprint', 'catalogFingerprint', 'conditionRegistryFingerprint', 'results'
  ])
    || document.version !== LEGACY_CHECKPOINT_VERSION
    || document.inputFingerprint !== legacyInputFingerprint
    || !Array.isArray(document.results)) return null;
  const entries = new Map();
  try {
    for (const saved of document.results) {
      if (!exactKeys(saved, ['page', 'assignments']) || !Number.isInteger(saved.page)) return null;
      const page = pages.find((candidate) => candidate.page === saved.page);
      if (!page) return null;
      for (const assignment of validateAssignments(page, saved.assignments)) {
        entries.set(assignment.key, {
          key: assignment.key,
          classificationFingerprint: fingerprints.get(assignment.key),
          assignment
        });
      }
    }
  } catch {
    return null;
  }
  return entries;
};

const restoreCurrentPages = ({ entries, pages, fingerprints, validateAssignments }) => {
  const results = new Map();
  for (const page of pages) {
    const saved = page.items.map((item) => entries.get(item.key));
    if (saved.some((entry, index) => !entry
      || entry.classificationFingerprint !== fingerprints.get(page.items[index].key))) continue;
    try {
      results.set(page.page, validateAssignments(page, saved.map(({ assignment }) => assignment)));
    } catch {
      for (const item of page.items) entries.delete(item.key);
    }
  }
  return results;
};

async function loadClassificationCache({
  projectRoot, target, catalogApi, semanticItems, pages, validateAssignments, onProgress
}) {
  const fingerprints = new Map(semanticItems.map((item) => [item.key, makeClassificationFingerprint(item)]));
  const initialInfo = await lstatOrNull(target);
  if (initialInfo === null) return { entries: new Map(), fingerprints, results: new Map() };
  const info = await assertPlain(projectRoot, target, 'file');
  let document = null;
  if (info.size > 0 && info.size <= MAX_CHECKPOINT_BYTES) {
    try { document = JSON.parse(await readFile(target, 'utf8')); } catch { /* handled below */ }
  }
  let entries = parseV2Entries(document);
  let migrated = false;
  if (!entries) {
    entries = migrateV1Entries({
      document,
      legacyInputFingerprint: makeLegacyInputFingerprint(catalogApi, semanticItems),
      pages,
      validateAssignments,
      fingerprints
    });
    migrated = entries !== null;
  }
  if (!entries) {
    await rm(target, { force: true });
    onProgress('上次提示词分支缓存无效，当前所选资产将重新判断');
    return { entries: new Map(), fingerprints, results: new Map(), migrated: false };
  }
  const results = restoreCurrentPages({ entries, pages, fingerprints, validateAssignments });
  if (results.size) onProgress(`已复用 ${results.size}/${pages.length} 项提示词分支判断缓存`);
  return { entries, fingerprints, results, migrated };
}

async function writeClassificationCache({ projectRoot, target, token, catalogApi, entries }) {
  if (entries.size > MAX_CACHE_ITEMS) fail('CLASSIFICATION_TOO_LARGE', '提示词分支缓存项超过 50000 条限制');
  await assertPlain(projectRoot, resolve(target, '..'), 'directory');
  await writeJsonFileAtomic(target, {
    version: CHECKPOINT_VERSION,
    catalogFingerprint: catalogApi.catalogFingerprint,
    conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
    items: [...entries.values()].sort((left, right) => left.key.localeCompare(right.key, 'zh-CN'))
  }, { createToken: () => token });
}

export async function createClassificationCheckpointStore({
  projectRoot, target, token, catalogApi, semanticItems, pages, validateAssignments, onProgress
}) {
  const { entries, fingerprints, results, migrated } = await loadClassificationCache({
    projectRoot, target, catalogApi, semanticItems, pages, validateAssignments, onProgress
  });
  if (migrated) {
    await writeClassificationCache({ projectRoot, target, token, catalogApi, entries });
    onProgress('已将旧版提示词分支断点升级为逐资产缓存');
  }
  let tail = Promise.resolve();
  const save = (page, assignments) => {
    const operation = tail.then(async () => {
      const next = new Map(entries);
      for (const assignment of assignments) next.set(assignment.key, {
        key: assignment.key,
        classificationFingerprint: fingerprints.get(assignment.key),
        assignment
      });
      await writeClassificationCache({ projectRoot, target, token, catalogApi, entries: next });
      for (const [key, value] of next) entries.set(key, value);
      results.set(page.page, assignments);
      return assignments;
    });
    tail = operation.catch(() => {});
    return operation;
  };
  return Object.freeze({ results, save, wait: () => tail });
}
