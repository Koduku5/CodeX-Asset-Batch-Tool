import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CLASSIFICATION_VERSION,
  SHA256_PATTERN,
  PromptBranchClassificationError,
  exactKeys,
  fail,
  pageSchema,
  validateBaseQueue
} from './prompt-branch-classification/contracts.mjs';
import {
  CLASSIFICATION_JOURNAL_NAME,
  CLASSIFICATION_TRANSACTION_VERSION,
  classificationCheckpointPath,
  classificationStageRoot,
  prepareClassificationOperation,
  releaseClassificationOperation
} from './prompt-branch-classification/recovery.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import {
  classificationFailuresAreValid,
  makeImageQueueClassificationBindingFingerprint,
  normalizeClassificationFailureReasonCode
} from '../../engine/scripts/lib/image_queue_item_builder.mjs';
import { validateFinalBuiltinRequest } from '../../engine/scripts/lib/image-job/final-request.mjs';
import { createClassificationCheckpointStore } from './prompt-branch-classification/checkpoint.mjs';
import { runFixedBuildQueue } from './prompt-branch-classification/queue-builder.mjs';
import { outside, safeTarget } from './prompt-branch-classification/safe-path.mjs';
import {
  makeClassificationMatching,
  validateClassificationPageResult,
  validatePlaceholderValues
} from './prompt-branch-classification/result-contracts.mjs';
import { createReferenceAnalysisStore, prepareReferenceAnalysisGroups } from './prompt-branch-classification/reference-analysis.mjs';
import { buildSemanticClassificationItems } from './prompt-branch-classification/semantic-items.mjs';
import {
  canonicalSoftwareScriptsRoot,
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';

export { PromptBranchClassificationError } from './prompt-branch-classification/contracts.mjs';
export { runFixedBuildQueue } from './prompt-branch-classification/queue-builder.mjs';
// Production notes originate from screenplay-derived content. Keep each Agent turn
// scoped to one queue item so one item's text cannot influence another assignment.
const ITEMS_PER_AGENT_TURN = 1;
const MAX_JSON_BYTES = 512 * 1024 * 1024;
const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const assertPlain = async (root, target, kind, label) => {
  if (outside(root, target)) fail('UNSAFE_PROJECT_PATH', `${label} 越出项目根`);
  const offset = relative(root, target);
  let cursor = root;
  for (const part of offset ? offset.split(sep) : []) {
    cursor = join(cursor, part);
    const info = await lstatOrNull(cursor);
    if (info === null) fail('REQUIRED_FILE_MISSING', `${label} 不存在`);
    if (info.isSymbolicLink()) fail('UNSAFE_PROJECT_PATH', `${label} 路径中含有符号链接或目录联接`);
  }
  const info = await lstatOrNull(target);
  if (info === null) fail('REQUIRED_FILE_MISSING', `${label} 不存在`);
  if (kind === 'file' && !info.isFile()) fail('INVALID_PROJECT_FILE', `${label} 不是普通文件`);
  if (kind === 'directory' && !info.isDirectory()) fail('INVALID_PROJECT_FILE', `${label} 不是普通目录`);
  return info;
};

const readJsonBounded = async (root, target, label) => {
  const info = await assertPlain(root, target, 'file', label);
  if (info.size <= 0 || info.size > MAX_JSON_BYTES) fail('INVALID_PROJECT_FILE', `${label} 大小无效`);
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('INVALID_PROJECT_FILE', `${label} 不是有效 JSON`, error);
  }
};

const writeJsonAtomic = async (root, target, value, token) => {
  if (outside(root, target)) fail('UNSAFE_PROJECT_PATH', '提示词分支分类写入路径越出项目根');
  const parent = resolve(target, '..');
  await assertPlain(root, parent, 'directory', '提示词分支分类写入目录');
  await writeJsonFileAtomic(target, value, { createToken: () => token });
};

const loadProjectCatalog = async ({ projectRoot, promptCatalogModule, catalogPath, token }) => {
  let api;
  try {
    api = await import(`${pathToFileURL(promptCatalogModule).href}?branch-classification=${token}`);
  } catch (error) {
    fail('PROMPT_CATALOG_UNAVAILABLE', '无法载入项目 Prompt Catalog 解析器', error);
  }
  for (const name of [
    'loadPromptCatalog',
    'makeCatalogFingerprint',
    'makeConditionModuleRegistryFingerprint',
    'resolveSelectedConditionModules'
  ]) {
    if (typeof api[name] !== 'function') fail('PROMPT_CATALOG_UNAVAILABLE', '项目 Prompt Catalog 解析器接口不完整');
  }
  let loaded;
  try {
    loaded = await api.loadPromptCatalog(catalogPath);
  } catch (error) {
    fail('PROMPT_CATALOG_INVALID', '项目 Prompt Catalog 未通过正式校验', error);
  }
  return {
    loaded,
    catalogFingerprint: api.makeCatalogFingerprint(loaded),
    conditionRegistryFingerprint: api.makeConditionModuleRegistryFingerprint(loaded),
    resolveSelectedConditionModules: api.resolveSelectedConditionModules
  };
};

const replaceFromBackup = async (root, backup, target, token) => {
  const temporary = `${target}.restore-${token}`;
  if (outside(root, backup) || outside(root, target)) {
    fail('ROLLBACK_UNSAFE', '提示词分支分类回滚路径越出项目根');
  }
  const staleTemporary = await lstatOrNull(temporary);
  if (staleTemporary) {
    if (!staleTemporary.isFile() || staleTemporary.isSymbolicLink()) {
      fail('ROLLBACK_UNSAFE', '提示词分支分类回滚临时文件不安全');
    }
    await rm(temporary, { force: true });
  }
  await copyFile(backup, temporary, fsConstants.COPYFILE_EXCL);
  try {
    const current = await lstatOrNull(target);
    if (current) {
      if (!current.isFile() || current.isSymbolicLink()) fail('ROLLBACK_UNSAFE', '提示词分支分类回滚目标不安全');
    }
    // Keep the current target readable until one atomic replacement succeeds.
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
};

export async function createPromptBranchClassificationSession(projectRootInput, {
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  signal = null,
  spawnImpl = null,
  runBuildQueue = null,
  loadCatalog = null,
  classificationScope = null,
  candidateSnapshotReference = null,
  createToken = () => randomUUID(),
  onProgress = () => {}
} = {}) {
  if (typeof createToken !== 'function'
    || typeof onProgress !== 'function'
    || (spawnImpl !== null && typeof spawnImpl !== 'function')) {
    throw new TypeError('classification dependencies are invalid');
  }
  if ((classificationScope === null) !== (candidateSnapshotReference === null)) {
    fail(
      'CLASSIFICATION_SCOPE_REQUIRED',
      '提示词分支分类必须同时绑定冻结范围和候选快照'
    );
  }
  if (runBuildQueue === null && classificationScope === null) {
    fail(
      'CLASSIFICATION_SCOPE_REQUIRED',
      '正式提示词分支分类禁止在没有冻结候选范围时建队'
    );
  }
  if (typeof projectRootInput !== 'string' || !isAbsolute(projectRootInput)) {
    fail('INVALID_PROJECT_ROOT', '提示词分支分类项目根必须是绝对路径');
  }
  const requestedRoot = resolve(projectRootInput);
  const rootInfo = await lstatOrNull(requestedRoot);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) fail('INVALID_PROJECT_ROOT', '提示词分支分类项目根不可用');
  const projectRoot = await realpath(requestedRoot);
  let scriptsRoot;
  try {
    scriptsRoot = await canonicalSoftwareScriptsRoot(softwareScriptsRoot, { projectRoot });
  } catch (error) {
    fail('SOFTWARE_SCRIPTS_UNAVAILABLE', '提示词分支分类的软件脚本根不可用', error);
  }
  const token = createToken();
  if (typeof token !== 'string' || !/^[A-Za-z0-9-]{8,80}$/u.test(token)) throw new TypeError('createToken returned an invalid token');
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot, { create: true });
  await assertPlain(projectRoot, cacheRoot, 'directory', '项目 cache');
  const storage = screenplayStoragePaths(cacheRoot);
  const lockPath = storage.promptBranchLock;
  const stageRoot = classificationStageRoot(cacheRoot, token);
  const checkpointPath = classificationCheckpointPath(cacheRoot);
  const paths = { matching: storage.promptBranchMatches, queue: storage.imageQueue, progress: storage.imageProgress };
  const runtime = {
    nodeRunner: await resolveSoftwareScriptFile(scriptsRoot, ['commands', 'node.ps1']),
    buildScript: await resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'build_image_queue.mjs']),
    promptCatalogModule: await resolveSoftwareScriptFile(scriptsRoot, ['lib', 'prompt_catalog.mjs']),
    catalogPath: safeTarget(projectRoot, 'assets', '图片生成', 'prompts', 'catalog.json')
  };
  await assertPlain(projectRoot, runtime.catalogPath, 'file', 'catalogPath');

  const classificationLock = await prepareClassificationOperation({
    projectRoot,
    cacheRoot,
    lockPath,
    paths,
    sessionToken: token,
    onProgress
  });

  try {
    await mkdir(stageRoot, { recursive: false });
  } catch (error) {
    await releaseClassificationOperation({ lockPath, lock: classificationLock, sessionToken: token })
      .catch(() => {});
    throw error;
  }
  const snapshots = {};
  let closed = false;
  let committed = false;

  const releaseLock = () => releaseClassificationOperation({
    lockPath,
    lock: classificationLock,
    sessionToken: token
  });

  const snapshot = async (name, target) => {
    const info = await lstatOrNull(target);
    snapshots[name] = { existed: info !== null, backup: join(stageRoot, `${name}.backup.json`) };
    if (info === null) return;
    if (!info.isFile() || info.isSymbolicLink()) fail('UNSAFE_PROJECT_PATH', `项目 ${name} 状态文件不安全`);
    await copyFile(target, snapshots[name].backup, fsConstants.COPYFILE_EXCL);
  };

  const restoreSnapshot = async (name) => {
    const state = snapshots[name];
    if (!state) return;
    if (state.existed) await replaceFromBackup(projectRoot, state.backup, paths[name], token);
    else await rm(paths[name], { force: true });
  };

  const restore = async () => {
    if (closed) return;
    const errors = [];
    for (const name of ['queue', 'progress', 'matching']) {
      try {
        await restoreSnapshot(name);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      // Keep the journal, snapshots and owning lock intact. Every restore is
      // idempotent, so this process can retry or a later startup can recover it.
      throw new AggregateError(errors, '提示词分支分类回滚失败');
    }
    try { await rm(stageRoot, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    try { await releaseLock(); } catch (error) { errors.push(error); }
    closed = true;
    if (errors.length) throw new AggregateError(errors, '提示词分支分类回滚失败');
  };

  const buildQueue = runBuildQueue ?? ((input) => runFixedBuildQueue({
    ...input,
    ...(spawnImpl ? { spawnImpl } : {})
  }));
  let catalogApi, base, pages, semanticReferenceItems, automaticAssignments;
  try {
    await snapshot('matching', paths.matching);
    await snapshot('queue', paths.queue);
    await snapshot('progress', paths.progress);
    await writeJsonAtomic(projectRoot, join(stageRoot, CLASSIFICATION_JOURNAL_NAME), {
      version: CLASSIFICATION_TRANSACTION_VERSION,
      sessionToken: token,
      snapshots: Object.fromEntries(Object.entries(snapshots).map(([name, state]) => [name, {
        existed: state.existed,
        backup: `${name}.backup.json`
      }]))
    }, token);
    await rm(paths.matching, { force: true });
    onProgress('正在建立无分支的基础队列候选');
    await buildQueue({
      projectRoot,
      ...runtime,
      signal,
      ...(classificationScope ? {
        scope: { ...classificationScope, version: 1 },
        candidateSnapshotReference
      } : {})
    });
    if (signal?.aborted) fail('CLASSIFICATION_INTERRUPTED', '提示词分支分类已中断');
    onProgress('基础队列候选已建立，正在读取并校验待判断项目');
    const baseQueue = await readJsonBounded(projectRoot, paths.queue, '基础出图队列');
    catalogApi = loadCatalog
      ? await loadCatalog({ projectRoot, ...runtime, token })
      : await loadProjectCatalog({ projectRoot, ...runtime, token });
    if (!catalogApi?.loaded?.catalog || !catalogApi?.loaded?.conditionModules) {
      fail('PROMPT_CATALOG_UNAVAILABLE', '项目 Prompt Catalog 分类接口不完整');
    }
    if (!SHA256_PATTERN.test(catalogApi.catalogFingerprint)
      || !SHA256_PATTERN.test(catalogApi.conditionRegistryFingerprint)) {
      fail('PROMPT_CATALOG_INVALID', '项目 Prompt Catalog 指纹无效');
    }
    base = validateBaseQueue(baseQueue, catalogApi.loaded.catalog);
    const semantic = buildSemanticClassificationItems(base, catalogApi.loaded.conditionModules.modules);
    ({ automaticAssignments, semanticReferenceItems } = semantic);
    const { semanticItems } = semantic;
    pages = [];
    for (let offset = 0; offset < semanticItems.length; offset += ITEMS_PER_AGENT_TURN) {
      const items = semanticItems.slice(offset, offset + ITEMS_PER_AGENT_TURN);
      const pageNumber = pages.length + 1;
      const requestPath = join(stageRoot, `request-${String(pageNumber).padStart(5, '0')}.json`);
      await writeJsonAtomic(projectRoot, requestPath, {
        version: CLASSIFICATION_VERSION,
        page: pageNumber,
        totalPages: Math.ceil(semanticItems.length / ITEMS_PER_AGENT_TURN),
        catalogFingerprint: catalogApi.catalogFingerprint,
        conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
        items
      }, token);
      pages.push(Object.freeze({
        page: pageNumber,
        count: items.length,
        relativeRequestPath: relative(projectRoot, requestPath).split(sep).join('/'),
        items: Object.freeze(items),
        outputSchema: pageSchema(items)
      }));
    }
  } catch (error) {
    await restore().catch((rollbackError) => {
      throw new AggregateError([error, rollbackError], '提示词分支分类准备失败且回滚失败');
    });
    throw error;
  }

  const validateAssignments = (page, assignments) => {
    if (!pages.includes(page)) fail('INVALID_CLASSIFICATION_PAGE', '提示词分支分类分页无效');
    if (!Array.isArray(assignments) || assignments.length !== page.items.length) {
      fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类项数量无效');
    }
    const byKey = new Map(page.items.map((item) => [item.key, item]));
    const seen = new Set();
    return assignments.map((assignment) => {
      const item = typeof assignment?.key === 'string' ? byKey.get(assignment.key) : null;
      const allowsLegacyEmptyPlaceholderValues = item?.placeholderPlan?.length === 0
        && exactKeys(assignment, ['key', 'selectedConditionModuleIds']);
      if (!(exactKeys(assignment, ['key', 'selectedConditionModuleIds', 'placeholderValues'])
        || allowsLegacyEmptyPlaceholderValues)
        || typeof assignment.key !== 'string'
        || !byKey.has(assignment.key)
        || seen.has(assignment.key)
        || !Array.isArray(assignment.selectedConditionModuleIds)
        || (assignment.placeholderValues !== undefined && !Array.isArray(assignment.placeholderValues))) {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类项结构无效');
      }
      seen.add(assignment.key);
      const candidates = new Set(item.candidates.map(({ id }) => id));
      if (assignment.selectedConditionModuleIds.some((id) => typeof id !== 'string' || !candidates.has(id))
        || new Set(assignment.selectedConditionModuleIds).size !== assignment.selectedConditionModuleIds.length) {
        fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类为 ${assignment.key} 选择了无效分支`);
      }
      let resolvedModules;
      try {
        resolvedModules = catalogApi.resolveSelectedConditionModules(
          catalogApi.loaded,
          assignment.selectedConditionModuleIds,
          {
            style: item.style,
            asset: item.asset,
            referenceMode: item.referenceMode,
            promptPresetId: item.promptPresetId,
            customFieldSchemaFingerprint: item.customFieldSchemaFingerprint,
          }
        );
      } catch (error) {
        fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类为 ${assignment.key} 选择了冲突分支`, error);
      }
      const placeholderValues = validatePlaceholderValues({ assignment, item, fail });
      return Object.freeze({
        key: assignment.key,
        selectedConditionModuleIds: resolvedModules.map(({ id }) => id),
        placeholderValues
      });
    });
  };

  const validatePageResult = (page, value) => {
    return validateClassificationPageResult({ value, validateAssignments, page, fail });
  };

  const checkpointStore = await createClassificationCheckpointStore({
    projectRoot,
    target: checkpointPath,
    token,
    catalogApi,
    semanticItems: pages.flatMap(({ items }) => items),
    pages,
    validateAssignments,
    onProgress
  });
  const { results: checkpointResults } = checkpointStore;
  const pendingPages = pages.filter((page) => !checkpointResults.has(page.page));
  const pendingKeys = new Set(pendingPages.flatMap(({ items }) => items.map(({ key }) => key)));
  const referenceGroups = await prepareReferenceAnalysisGroups(
    projectRoot,
    semanticReferenceItems.filter(({ key }) => pendingKeys.has(key))
  );
  const referenceStore = await createReferenceAnalysisStore({
    projectRoot,
    target: join(resolve(checkpointPath, '..'), 'reference-analysis.v1.json'),
    token,
    groups: referenceGroups,
    onProgress
  });

  const savePageResult = (page, result) => {
    const validated = validateAssignments(page, result);
    return checkpointStore.save(page, validated);
  };

  const normalizeCommitFailures = (rawFailures) => {
    if (!Array.isArray(rawFailures)) {
      fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类失败结果必须是数组');
    }
    const semanticKeys = new Set(pages.flatMap(({ items }) => items.map(({ key }) => key)));
    const byKey = new Map();
    for (const raw of rawFailures) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类失败结果结构无效');
      }
      if (raw.kind === 'reference') {
        if (raw.outcome !== 'classification_failed' || typeof raw.key !== 'string' || !raw.key) {
          fail('INVALID_CLASSIFICATION_RESULT', '提示词参考图分析失败结果结构无效');
        }
        continue;
      }
      if (raw.kind !== undefined && raw.kind !== 'page') {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类失败结果类型无效');
      }
      if (raw.outcome !== undefined && raw.outcome !== 'classification_failed') {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类失败结果终态无效');
      }
      const key = typeof raw.key === 'string' ? raw.key : '';
      if (!semanticKeys.has(key) || byKey.has(key)) {
        fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类失败 key 无效或重复：${key || '未知资产'}`);
      }
      byKey.set(key, Object.freeze({
        key,
        reasonCode: normalizeClassificationFailureReasonCode(raw.reasonCode ?? raw.code)
      }));
    }
    const normalized = base.items
      .filter(({ key }) => byKey.has(key))
      .map(({ key }) => byKey.get(key));
    if (!classificationFailuresAreValid(normalized, { scopeItemKeys: base.scope.itemKeys })) {
      fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类失败结果未通过有界窗口合同');
    }
    return Object.freeze(normalized);
  };

  const commit = async (pageResults = null, rawClassificationFailures = []) => {
    if (closed) fail('CLASSIFICATION_SESSION_CLOSED', '提示词分支分类会话已结束');
    try {
      if (pageResults !== null && !Array.isArray(pageResults)) {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类分页结果必须是数组或 null');
      }
      const classificationFailures = normalizeCommitFailures(rawClassificationFailures);
      const failedKeys = new Set(classificationFailures.map(({ key }) => key));
      await Promise.all([checkpointStore.wait(), referenceStore.wait()]);
      referenceStore.assertReadyForPages(pendingPages.filter((page) => (
        page.items.every(({ key }) => !failedKeys.has(key))
      )));
      const checkpointPageResults = pages.map((page) => checkpointResults.get(page.page));
      const completedResults = pageResults === null
        ? checkpointPageResults
        : [
            ...checkpointPageResults.filter((group) => group !== undefined),
            ...pageResults
          ];
      const assignments = new Map(automaticAssignments);
      for (const group of completedResults) {
        if (group === undefined && classificationFailures.length > 0) continue;
        if (!Array.isArray(group)) fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类分页结果无效');
        for (const item of group) {
          const normalizedAssignment = {
            selectedConditionModuleIds: [...item.selectedConditionModuleIds],
            placeholderValues: [...item.placeholderValues]
          };
          if (assignments.has(item.key)) {
            if (JSON.stringify(assignments.get(item.key)) === JSON.stringify(normalizedAssignment)) continue;
            fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类 key 重复且结果冲突：${item.key}`);
          }
          assignments.set(item.key, normalizedAssignment);
        }
      }
      if ([...failedKeys].some((key) => assignments.has(key))) {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类成功与失败结果不能指向同一资产');
      }
      if (assignments.size + classificationFailures.length !== base.items.length
        || base.items.some(({ key }) => !assignments.has(key) && !failedKeys.has(key))) {
        fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类没有与基础队列逐项对应');
      }
      const items = Object.fromEntries(base.items
        .filter(({ key }) => assignments.has(key))
        .map(({ key }) => [key, assignments.get(key)]));
      const matching = makeClassificationMatching({
        base,
        items,
        classificationFailures,
        catalogApi
      });
      // The base candidate build deliberately omits condition assignments, so
      // its transient progress cannot prove that a previously completed final
      // Prompt is reusable. Restore the transaction's original queue/progress
      // before the formal build; the canonical builder will then preserve only
      // entries whose asset and final Prompt fingerprints still match.
      await restoreSnapshot('queue');
      await restoreSnapshot('progress');
      await writeJsonAtomic(projectRoot, paths.matching, matching, token);
      onProgress('正在用正式建队脚本校验并应用提示词分支匹配');
      await buildQueue({
        projectRoot,
        ...runtime,
        signal,
        ...(classificationScope ? {
          scope: { ...classificationScope, version: 2 },
          candidateSnapshotReference
        } : {})
      });
      if (signal?.aborted) fail('CLASSIFICATION_INTERRUPTED', '提示词分支分类已中断');
      onProgress('最终出图队列已建立，正在执行分支匹配一致性校验');
      const finalQueue = await readJsonBounded(projectRoot, paths.queue, '最终出图队列');
      const baseItemKeys = new Set(base.items.map(({ key }) => key));
      const expectedBindingFingerprint = makeImageQueueClassificationBindingFingerprint({
        candidateSnapshot: base.candidateSnapshot,
        activeScope: { ...base.scope, version: 2 }
      });
      if (finalQueue.conditionMatching?.version !== 3
        || finalQueue.conditionMatching?.catalogFingerprint !== catalogApi.catalogFingerprint
        || finalQueue.conditionMatching?.conditionRegistryFingerprint !== catalogApi.conditionRegistryFingerprint
        || finalQueue.conditionMatching?.bindingFingerprint !== expectedBindingFingerprint
        || JSON.stringify(finalQueue.classificationFailures) !== JSON.stringify(classificationFailures)
        || !Array.isArray(finalQueue.items)
        || finalQueue.items.filter((item) => baseItemKeys.has(item?.key)).length !== base.items.length) {
        fail('FINAL_QUEUE_VALIDATION_FAILED', '最终队列没有绑定当前提示词分支匹配');
      }
      const finalByKey = new Map(finalQueue.items.map((item) => [item?.key, item]));
      for (const [key, expected] of Object.entries(items)) {
        const actual = finalByKey.get(key);
        if (!actual
          || JSON.stringify(actual.selectedConditionModuleIds) !== JSON.stringify(expected.selectedConditionModuleIds)
          || !validateFinalBuiltinRequest(actual.builtinRequest)) {
          fail('FINAL_QUEUE_VALIDATION_FAILED', `最终队列的提示词分支匹配不一致：${key}`);
        }
      }
      for (const { key } of classificationFailures) {
        const actual = finalByKey.get(key);
        if (!actual
          || Object.hasOwn(actual, 'selectedConditionModuleIds')
          || Object.hasOwn(actual, 'builtinRequest')) {
          fail('FINAL_QUEUE_VALIDATION_FAILED', `最终队列错误地定稿了分类失败资产：${key}`);
        }
      }
      await releaseLock();
      closed = true;
      committed = true;
      await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      onProgress('提示词分支判断与最终队列建立已完成');
      return Object.freeze({
        processedCount: base.items.length,
        semanticPageCount: pages.length,
        classificationFailureCount: classificationFailures.length
      });
    } catch (error) {
      await restore().catch((rollbackError) => {
        throw new AggregateError([error, rollbackError], '提示词分支分类提交失败且回滚失败');
      });
      throw error;
    }
  };

  return Object.freeze({
    projectRoot,
    pages: Object.freeze(pages),
    pendingPages: Object.freeze(pendingPages),
    completedPageCount: checkpointResults.size,
    pendingReferenceAnalyses: referenceStore.pending,
    saveReferenceAnalysis: referenceStore.save,
    referenceObservationsForPage: referenceStore.observationsForPage,
    totalItems: base.items.length,
    automaticCount: automaticAssignments.size,
    validatePageResult,
    savePageResult,
    commit,
    rollback: restore,
    get committed() { return committed; }
  });
}
