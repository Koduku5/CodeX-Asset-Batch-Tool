import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { projectExecutionChildEnvironment } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  terminateProcessTree,
  waitForProcessTreeTermination
} from './pipeline-task/process-tree.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { canonicalSoftwareScriptsRoot, resolveSoftwareScriptFile } from './software-runtime-layout.mjs';
const PROJECT_ID_PATTERN = /^(?=.{1,64}$)[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/u;
const MAX_CACHE_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PROCESS_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DECISIONS = new Set(['independent', 'merge', 'new_form', 'exclude']);
const OPERATIONS = new Set(['save', 'undo', 'finalize']);
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;
const SOURCE_MANIFEST_FIELDS = new Set(['name', 'size', 'sha256']);
const WORLD_OVERVIEW_FIELDS = new Set([
  'version', 'content', 'factsFingerprint', 'coverageFingerprint', 'finalizedAt'
]);
const CATEGORY_FILES = Object.freeze({
  characters: '角色记录.json',
  creatures: '生物记录.json',
  extras: '群演记录.json',
  scenes: '场景记录.json',
  props: '道具记录.json'
});
const SAFE_ENVIRONMENT_KEYS = Object.freeze([
  'ALLUSERSPROFILE', 'APPDATA', 'CHOCOLATEYINSTALL', 'COMSPEC', 'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'HOMEDRIVE', 'HOMEPATH',
  'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'
]);

export class PendingAssetServiceError extends Error {
  constructor(code, message, { status = 400 } = {}) {
    super(message);
    this.name = 'PendingAssetServiceError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, message, status = 400) => {
  throw new PendingAssetServiceError(code, message, { status });
};
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value, expected) => isObject(value)
  && Object.keys(value).length === expected.size
  && Object.keys(value).every((key) => expected.has(key));
const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
const canonicalFingerprint = (value) => createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
const escapesRoot = (value) => value === '..' || value.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(value);
const safeEnvironment = (source) => Object.fromEntries(SAFE_ENVIRONMENT_KEYS.flatMap((name) => {
  const matched = Object.keys(source).find((key) => key.toUpperCase() === name);
  return matched && typeof source[matched] === 'string' ? [[matched, source[matched]]] : [];
}));

const assertProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

const canonicalProjectRoot = async (value) => {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', 503);
  }
  const root = resolve(value);
  let info;
  let canonical;
  try {
    [info, canonical] = await Promise.all([lstat(root), realpath(root)]);
  } catch {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', 503);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('PROJECT_ROOT_UNSAFE', '项目运行目录不安全', 409);
  }
  return canonical;
};

const readProjectJson = async (projectRoot, targetValue, label, { optional = false } = {}) => {
  const target = resolve(targetValue);
  let info;
  let canonical;
  try {
    info = await lstat(target);
    canonical = await realpath(target);
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    fail('PENDING_STATE_UNAVAILABLE', `${label}暂时不可读取`, 503);
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_CACHE_JSON_BYTES
    || escapesRoot(relative(projectRoot, canonical))) {
    fail('PENDING_STATE_UNSAFE', `${label}不是安全的项目 JSON 文件`, 409);
  }
  let raw;
  try {
    raw = await readFile(canonical, 'utf8');
  } catch {
    fail('PENDING_STATE_UNAVAILABLE', `${label}暂时不可读取`, 503);
  }
  if (Buffer.byteLength(raw, 'utf8') !== info.size) {
    fail('PENDING_STATE_CHANGED', `${label}在读取期间发生变化，请重试`, 409);
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail('PENDING_STATE_INVALID', `${label}不是有效 JSON`, 409);
  }
};

const validateSourceManifest = (value) => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_000) {
    fail('INVALID_PENDING_DECISION', 'expectedSourceManifest 必须是非空来源数组');
  }
  const names = new Set();
  return value.map((item, index) => {
    if (!sameKeys(item, SOURCE_MANIFEST_FIELDS)) {
      fail('INVALID_PENDING_DECISION', `expectedSourceManifest[${index + 1}] 字段无效`);
    }
    const name = cleanText(item.name);
    if (!name || name.length > 255 || name.includes('/') || name.includes('\\') || names.has(name)
      || !Number.isSafeInteger(item.size) || item.size < 1
      || typeof item.sha256 !== 'string' || !FINGERPRINT_PATTERN.test(item.sha256)) {
      fail('INVALID_PENDING_DECISION', `expectedSourceManifest[${index + 1}] 内容无效`);
    }
    names.add(name);
    return { name, size: item.size, sha256: item.sha256 };
  });
};

const validateFingerprint = (value, label) => {
  if (typeof value !== 'string' || !FINGERPRINT_PATTERN.test(value)) {
    fail('INVALID_PENDING_DECISION', `${label} 必须是小写 SHA-256`);
  }
  return value;
};

const validateOperationInput = (value, operation) => {
  if (!OPERATIONS.has(operation)) fail('INVALID_PENDING_DECISION', '人工确认操作无效');
  if (!isObject(value)) fail('INVALID_PENDING_DECISION', '人工确认提交必须是对象');
  const common = [
    'operation', 'expectedSourceManifest', 'expectedWorldOverviewFingerprint', 'expectedDecisionRevision'
  ];
  const allowed = new Set(operation === 'save'
    ? [...common, 'pendingId', 'decision', 'resolution', 'targetAssetId', 'targetPendingId', 'finalAsset']
    : operation === 'undo' ? [...common, 'pendingId'] : common);
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length) fail('INVALID_PENDING_DECISION', `人工确认提交包含不允许的字段：${extra.join('、')}`);
  const normalized = {
    operation,
    expectedSourceManifest: validateSourceManifest(value.expectedSourceManifest),
    expectedWorldOverviewFingerprint: validateFingerprint(
      value.expectedWorldOverviewFingerprint,
      'expectedWorldOverviewFingerprint'
    ),
    expectedDecisionRevision: validateFingerprint(
      value.expectedDecisionRevision,
      'expectedDecisionRevision'
    )
  };
  if (operation !== 'finalize') {
    const pendingId = cleanText(value.pendingId);
    if (!pendingId || pendingId.length > 96) fail('INVALID_PENDING_DECISION', 'pendingId 无效');
    normalized.pendingId = pendingId;
  }
  if (operation === 'save') {
    const decision = cleanText(value.decision);
    const resolution = cleanText(value.resolution);
    if (!DECISIONS.has(decision)) fail('INVALID_PENDING_DECISION', 'decision 无效');
    if (!resolution || resolution.length > 32767) fail('INVALID_PENDING_DECISION', 'resolution 无效');
    const hasTargetAssetId = Object.hasOwn(value, 'targetAssetId');
    const hasTargetPendingId = Object.hasOwn(value, 'targetPendingId');
    const targetAssetId = cleanText(value.targetAssetId);
    const targetPendingId = cleanText(value.targetPendingId);
    if (hasTargetAssetId && (!targetAssetId || targetAssetId.length > 96)) {
      fail('INVALID_PENDING_DECISION', 'targetAssetId 无效');
    }
    if (hasTargetPendingId && (!targetPendingId || targetPendingId.length > 96)) {
      fail('INVALID_PENDING_DECISION', 'targetPendingId 无效');
    }
    const targetCount = Number(hasTargetAssetId) + Number(hasTargetPendingId);
    const hasFinalAsset = Object.hasOwn(value, 'finalAsset');
    if ((decision === 'merge' || decision === 'new_form') && targetCount !== 1) {
      fail('INVALID_PENDING_DECISION', '复用已有形态或同实体新形态必须且只能提供一个目标');
    }
    if ((decision === 'independent' || decision === 'exclude') && targetCount !== 0) {
      fail('INVALID_PENDING_DECISION', '全新实体或排除决定不得提供目标');
    }
    const requiresFinalAsset = decision === 'independent'
      || decision === 'new_form'
      || (decision === 'merge' && hasTargetAssetId);
    if (requiresFinalAsset && !isObject(value.finalAsset)) {
      fail('INVALID_PENDING_DECISION', '当前决定必须提供最终完整记录');
    }
    if (requiresFinalAsset
      && (Object.hasOwn(value.finalAsset, 'assetId') || Object.hasOwn(value.finalAsset, 'entityId'))) {
      fail('INVALID_PENDING_DECISION', '最终记录不得填写 entityId 或 assetId');
    }
    if (!requiresFinalAsset && hasFinalAsset) {
      fail('INVALID_PENDING_DECISION', '当前决定不得提供最终记录');
    }
    normalized.decision = decision;
    normalized.resolution = resolution;
    if (hasTargetAssetId) normalized.targetAssetId = targetAssetId;
    if (hasTargetPendingId) normalized.targetPendingId = targetPendingId;
    if (requiresFinalAsset) normalized.finalAsset = value.finalAsset;
  }
  let encoded;
  try {
    encoded = JSON.stringify(normalized);
  } catch {
    fail('INVALID_PENDING_DECISION', '人工确认提交无法序列化');
  }
  if (Buffer.byteLength(encoded, 'utf8') > 128 * 1024) {
    fail('INVALID_PENDING_DECISION', '人工确认提交超过大小上限', 413);
  }
  return JSON.parse(encoded);
};

const pendingStateSnapshot = (pending, progress, overview) => {
  const pendingRecords = pending === null ? [] : pending;
  if (!Array.isArray(pendingRecords)) fail('PENDING_STATE_INVALID', '待确认记录顶层必须是数组', 409);
  let sourceManifest = null;
  try {
    sourceManifest = validateSourceManifest(progress?.sourceManifest);
  } catch (error) {
    if (!(error instanceof PendingAssetServiceError) || error.code !== 'INVALID_PENDING_DECISION') throw error;
  }
  const discovered = Array.isArray(progress?.discoveredEpisodes) ? progress.discoveredEpisodes : [];
  const analysisComplete = progress?.status === 'complete'
    && Array.isArray(progress?.completedEpisodes)
    && JSON.stringify(progress.completedEpisodes) === JSON.stringify(discovered)
    && discovered.length > 0
    && sourceManifest !== null;
  const overviewComplete = sameKeys(overview, WORLD_OVERVIEW_FIELDS)
    && overview.version === 2
    && cleanText(overview.content).length > 0
    && typeof overview.factsFingerprint === 'string'
    && FINGERPRINT_PATTERN.test(overview.factsFingerprint)
    && typeof overview.coverageFingerprint === 'string'
    && FINGERPRINT_PATTERN.test(overview.coverageFingerprint)
    && cleanText(overview.finalizedAt).length > 0;
  return {
    pendingRecords,
    analysisComplete,
    overviewComplete,
    sourceManifest: sourceManifest ?? [],
    worldOverviewFingerprint: overviewComplete ? canonicalFingerprint(overview) : null,
    decisionRevision: canonicalFingerprint(pendingRecords),
    ready: analysisComplete && overviewComplete
  };
};

const collectProcess = (child, { timeoutMs, projectRoot, terminateChild }) => new Promise((resolvePromise, rejectPromise) => {
  let stdout = '';
  let stderr = '';
  let outputBytes = 0;
  let settled = false;
  let timer = null;
  let abortError = null;
  let childClosed = false;
  let terminationDone = true;
  const finish = (callback) => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    callback();
  };
  const finishAbortWhenStopped = () => {
    if (abortError && childClosed && terminationDone) {
      finish(() => rejectPromise(abortError));
    }
  };
  const abort = (error) => {
    if (settled || abortError) return;
    abortError = error;
    terminationDone = false;
    let termination;
    try {
      termination = terminateChild(child, { force: true });
    } catch {
      try { child.kill?.('SIGKILL'); } catch {}
    }
    waitForProcessTreeTermination(termination).finally(() => {
      terminationDone = true;
      finishAbortWhenStopped();
    });
  };
  const append = (channel, chunk) => {
    if (abortError) return;
    outputBytes += chunk.length;
    if (outputBytes > MAX_PROCESS_OUTPUT_BYTES) {
      abort(new PendingAssetServiceError(
        'PENDING_RESOLUTION_OUTPUT_TOO_LARGE',
        '待确认处理脚本输出超过安全上限',
        { status: 500 }
      ));
      return;
    }
    if (channel === 'stdout') stdout += chunk.toString('utf8');
    else stderr += chunk.toString('utf8');
  };
  child.stdout?.on('data', (chunk) => append('stdout', chunk));
  child.stderr?.on('data', (chunk) => append('stderr', chunk));
  child.once('error', () => {
    if (abortError) return;
    finish(() => rejectPromise(new PendingAssetServiceError(
      'PENDING_RESOLUTION_UNAVAILABLE',
      '待确认处理脚本无法启动',
      { status: 503 }
    )));
  });
  child.once('close', (code) => {
    if (abortError) {
      childClosed = true;
      finishAbortWhenStopped();
      return;
    }
    finish(() => {
      if (code !== 0) {
        const publicMessage = (stderr || stdout)
          .replaceAll(projectRoot, '<project>')
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean)
          .at(-1)
          ?.replace(/^错误：待确认资产处理失败：/u, '')
          .slice(0, 2000);
        const stale = /(?:已经过期|已经被其他操作修订|剧本来源已变化|在提交过程中发生变化)/u.test(publicMessage || '');
        rejectPromise(new PendingAssetServiceError(
          stale ? 'PENDING_STATE_STALE' : 'PENDING_RESOLUTION_FAILED',
          publicMessage || '人工确认提交未通过固定脚本校验',
          { status: 409 }
        ));
        return;
      }
      try {
        const receipt = JSON.parse(stdout);
        if (!isObject(receipt) || receipt.ok !== true) throw new Error('invalid receipt');
        resolvePromise(receipt);
      } catch {
        rejectPromise(new PendingAssetServiceError(
          'PENDING_RESOLUTION_INVALID_RECEIPT',
          '待确认处理脚本没有返回有效回执',
          { status: 500 }
        ));
      }
    });
  });
  timer = setTimeout(() => {
    abort(new PendingAssetServiceError(
      'PENDING_RESOLUTION_TIMEOUT',
      '待确认处理超时，请检查项目锁后重试',
      { status: 504 }
    ));
  }, timeoutMs);
});

export function createPendingAssetService({
  resolveProjectRoot,
  materializeProjectRuntime,
  withProjectIdle = async (_projectId, operation) => operation(),
  spawnImpl = nodeSpawn,
  terminateProcessTreeImpl = terminateProcessTree,
  environment = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  if (
    typeof resolveProjectRoot !== 'function'
    || typeof materializeProjectRuntime !== 'function'
    || typeof withProjectIdle !== 'function'
    || typeof terminateProcessTreeImpl !== 'function'
  ) {
    throw new TypeError('resolveProjectRoot, materializeProjectRuntime, and withProjectIdle are required');
  }
  const prepare = async (projectId) => {
    const id = assertProjectId(projectId);
    const runtime = await materializeProjectRuntime({ projectId: id });
    const projectRoot = await canonicalProjectRoot(await resolveProjectRoot(id));
    try {
      return { projectRoot, scriptsRoot: await canonicalSoftwareScriptsRoot(runtime?.scriptsRoot, { projectRoot }) };
    } catch (error) {
      throw new PendingAssetServiceError('PENDING_RUNTIME_UNAVAILABLE', '待确认处理的软件脚本根不可用',
        { status: 503, cause: error });
    }
  };
  const getState = async ({ projectId } = {}) => {
    const id = assertProjectId(projectId);
    const projectRoot = await canonicalProjectRoot(await resolveProjectRoot(id));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const storage = screenplayStoragePaths(cacheRoot);
    const [pending, progress, overview, ...groups] = await Promise.all([
      readProjectJson(cacheRoot, storage.pendingRecords, '待确认记录', { optional: true }),
      readProjectJson(cacheRoot, storage.readingProgress, '阅读进度', { optional: true }),
      readProjectJson(cacheRoot, storage.worldOverview, '世界观总览', { optional: true }),
      ...Object.values(CATEGORY_FILES).map((filename) => readProjectJson(
        cacheRoot, join(storage.cumulativeRecords, filename), filename, { optional: true }
      ))
    ]);
    const snapshot = pendingStateSnapshot(pending, progress, overview);
    const { pendingRecords } = snapshot;
    const items = pendingRecords.filter((item) => isObject(item)
      && isObject(item.draftAsset)
      && (cleanText(item.status) === 'pending' || !cleanText(item.appliedAt)));
    const targets = [];
    const targetKeys = new Set();
    Object.keys(CATEGORY_FILES).forEach((category, index) => {
      const records = groups[index];
      if (records === null) return;
      if (!Array.isArray(records)) fail('PENDING_STATE_INVALID', `${CATEGORY_FILES[category]} 顶层必须是数组`, 409);
      records.forEach((record) => {
        if (!isObject(record) || !cleanText(record.assetId) || !cleanText(record.assetName)) return;
        const key = `asset:${record.assetId}`;
        if (targetKeys.has(key)) fail('PENDING_STATE_INVALID', `正式资产目标 ${record.assetId} 重复`, 409);
        targetKeys.add(key);
        targets.push({
          targetKind: 'asset', category,
          assetId: record.assetId, assetName: record.assetName, record
        });
      });
    });
    items.forEach((item) => {
      const decision = cleanText(item.decision);
      if (cleanText(item.status) !== 'resolved'
        || !['independent', 'new_form'].includes(decision)) return;
      const pendingId = cleanText(item.pendingId);
      const category = cleanText(item.proposedCategory);
      const record = item.finalAsset;
      if (!pendingId || pendingId.length > 96 || !Object.hasOwn(CATEGORY_FILES, category)
        || !isObject(record) || !cleanText(record.assetName)
        || Object.hasOwn(record, 'assetId') || Object.hasOwn(record, 'entityId')) {
        fail('PENDING_STATE_INVALID', `待确认目标 ${pendingId || '未知'} 无效`, 409);
      }
      const key = `pending:${pendingId}`;
      if (targetKeys.has(key)) fail('PENDING_STATE_INVALID', `待确认目标 ${pendingId} 重复`, 409);
      targetKeys.add(key);
      targets.push({
        targetKind: 'pending', category,
        pendingId, assetName: record.assetName, record
      });
    });
    return {
      version: 1,
      projectId: id,
      ready: snapshot.ready,
      analysisComplete: snapshot.analysisComplete,
      overviewComplete: snapshot.overviewComplete,
      sourceManifest: snapshot.sourceManifest,
      worldOverviewFingerprint: snapshot.worldOverviewFingerprint,
      decisionRevision: snapshot.decisionRevision,
      pendingCount: items.filter((item) => cleanText(item.status) === 'pending').length,
      decidedCount: items.filter((item) => cleanText(item.status) === 'resolved').length,
      items,
      targets
    };
  };
  const resolvePending = async ({ projectId, decision } = {}) => {
    const id = assertProjectId(projectId);
    try {
      return await withProjectIdle(id, async () => {
        const { projectRoot, scriptsRoot } = await prepare(id);
        const pythonRunner = await resolveSoftwareScriptFile(scriptsRoot, ['commands', 'python.ps1']);
        const resolver = await resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'resolve_pending_asset.py']);
        if (!isObject(decision)) fail('INVALID_PENDING_DECISION', '人工确认提交必须是对象');
        const operation = cleanText(decision.operation) || 'save';
        const expectedFields = [
          'expectedSourceManifest', 'expectedWorldOverviewFingerprint', 'expectedDecisionRevision'
        ];
        const expectedCount = expectedFields.filter((field) => Object.hasOwn(decision, field)).length;
        const legacy = !Object.hasOwn(decision, 'operation') && expectedCount === 0;
        if (!legacy && expectedCount !== expectedFields.length) {
          fail('INVALID_PENDING_DECISION', '人工确认提交必须完整提供来源、世界观和决定集版本');
        }
        let candidate = decision;
        if (legacy) {
          const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
          const storage = screenplayStoragePaths(cacheRoot);
          const [pending, progress, overview] = await Promise.all([
            readProjectJson(cacheRoot, storage.pendingRecords, '待确认记录'),
            readProjectJson(cacheRoot, storage.readingProgress, '阅读进度'),
            readProjectJson(cacheRoot, storage.worldOverview, '世界观总览')
          ]);
          const snapshot = pendingStateSnapshot(pending, progress, overview);
          if (!snapshot.ready) {
            fail('PENDING_STATE_INCOMPLETE', '必须先完成全部单集分析和世界观总览', 409);
          }
          candidate = {
            ...decision,
            expectedSourceManifest: snapshot.sourceManifest,
            expectedWorldOverviewFingerprint: snapshot.worldOverviewFingerprint,
            expectedDecisionRevision: snapshot.decisionRevision
          };
        }
        const input = validateOperationInput(candidate, operation);
        const invokeResolver = async (payload) => {
          const child = spawnImpl('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
            pythonRunner, resolver, projectRoot
          ], {
            cwd: projectRoot,
            env: projectExecutionChildEnvironment(safeEnvironment(environment)),
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
          });
          child.stdin.end(JSON.stringify(payload));
          return collectProcess(child, {
            timeoutMs,
            projectRoot,
            terminateChild: terminateProcessTreeImpl
          });
        };
        let receipt = await invokeResolver(input);
        if (legacy && receipt.finalized !== true && receipt.readyToFinalize === true) {
          receipt = await invokeResolver(validateOperationInput({
            operation: 'finalize',
            expectedSourceManifest: input.expectedSourceManifest,
            expectedWorldOverviewFingerprint: input.expectedWorldOverviewFingerprint,
            expectedDecisionRevision: receipt.decisionRevision
          }, 'finalize'));
        }
        return { projectId: id, ...receipt };
      });
    } catch (error) {
      if (error instanceof PendingAssetServiceError) throw error;
      if (error?.code === 'PROJECT_TASK_BUSY') {
        fail('PROJECT_TASK_BUSY', '流水线仍在运行，请等待当前步骤安全停止后再提交人工决定', 409);
      }
      throw error;
    }
  };

  return Object.freeze({ getState, resolvePending });
}
