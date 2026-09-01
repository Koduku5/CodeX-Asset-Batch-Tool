import { spawn } from 'node:child_process';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { normalizeExternalRegistrationToFormalAssets } from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { safeChildEnvironment } from './pipeline-task/contracts.mjs';

export const MAX_ASSET_TABLE_WORKBOOK_BYTES = 50 * 1024 * 1024;
const PROJECT_ID = /^(?=.{1,64}$)[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/u;

export class AssetTableQueueServiceError extends Error {
  constructor(code, message, { status = 400, details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AssetTableQueueServiceError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const fail = (code, message, options) => {
  throw new AssetTableQueueServiceError(code, message, options);
};

const isInside = (root, target) => {
  const offset = relative(root, target);
  return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
};

const safeFilename = (value) => {
  if (typeof value !== 'string' || !value || value.length > 180 || basename(value) !== value
    || /[\\/\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_ASSET_TABLE_FILENAME', '资产表文件名无效');
  }
  const filename = value.normalize('NFC').trim();
  if (!filename || extname(filename).toLowerCase() !== '.xlsx') {
    fail('UNSUPPORTED_ASSET_TABLE_TYPE', '只支持 XLSX 格式的资产表');
  }
  return filename;
};

const canonicalProjectRoot = async (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503 });
  }
  try {
    const [info, root] = await Promise.all([lstat(candidate), realpath(candidate)]);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('PROJECT_ROOT_UNSAFE', '项目运行目录不安全', { status: 409 });
    }
    return root;
  } catch (error) {
    if (error instanceof AssetTableQueueServiceError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503, cause: error });
  }
};

const writeUpload = async (stream, target) => {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    fail('INVALID_ASSET_TABLE_UPLOAD', '资产表上传内容无效');
  }
  const handle = await open(target, 'wx', 0o600);
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = typeof raw === 'string'
        ? Buffer.from(raw)
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      size += chunk.byteLength;
      if (size > MAX_ASSET_TABLE_WORKBOOK_BYTES) {
        fail('ASSET_TABLE_WORKBOOK_TOO_LARGE', '资产表不能超过 50 MiB', { status: 413 });
      }
      await handle.write(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
  if (!size) fail('EMPTY_ASSET_TABLE_WORKBOOK', '资产表不能为空');
};

const runProcess = ({ executable, args, cwd, env }) => new Promise((resolvePromise, rejectPromise) => {
  const child = spawn(executable, args, {
    cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-64 * 1024); });
  child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-64 * 1024); });
  child.once('error', rejectPromise);
  child.once('close', (code) => {
    if (code === 0) resolvePromise({ stdout, stderr });
    else rejectPromise(new Error(stderr.trim() || stdout.trim() || `queue builder exited ${code}`));
  });
});

export const runAssetTableQueueBuilder = async ({ projectRoot, scriptsRoot, assetTableSource }) => {
  const tempDirectory = await mkdtemp(join(tmpdir(), 'ka-asset-table-source-'));
  const sourcePath = join(tempDirectory, 'asset-table-source.json');
  try {
    await writeFile(sourcePath, `${JSON.stringify(assetTableSource)}\n`, { encoding: 'utf8', mode: 0o600 });
    const nodeRunner = resolve(scriptsRoot, 'commands', 'node.ps1');
    const buildScript = resolve(scriptsRoot, 'pipeline', 'build_image_queue.mjs');
    if (!isInside(resolve(scriptsRoot), nodeRunner) || !isInside(resolve(scriptsRoot), buildScript)) {
      fail('ASSET_TABLE_QUEUE_RUNTIME_UNSAFE', '出图队列运行组件路径不安全', { status: 503 });
    }
    await runProcess({
      executable: 'powershell.exe',
      args: [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        nodeRunner, '-ProjectRoot', projectRoot, buildScript, projectRoot,
        '--asset-table-source-env'
      ],
      cwd: projectRoot,
      env: {
        ...safeChildEnvironment(process.env),
        KA_ASSET_TABLE_QUEUE_SOURCE_PATH: sourcePath
      }
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
  }
};

export const createAssetTableQueueService = ({
  resolveProjectRoot,
  materializeProjectRuntime,
  now = () => new Date(),
  parseWorkbook,
  buildQueue = runAssetTableQueueBuilder
} = {}) => {
  if (typeof resolveProjectRoot !== 'function' || typeof materializeProjectRuntime !== 'function'
    || typeof parseWorkbook !== 'function' || typeof buildQueue !== 'function' || typeof now !== 'function') {
    throw new TypeError('asset table queue service dependencies are required');
  }

  const buildFromWorkbook = async ({ projectId, filename, stream }) => {
    if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) {
      fail('INVALID_PROJECT_ID', '项目编号格式无效');
    }
    const selectedFilename = safeFilename(filename);
    const importedAt = now();
    if (!(importedAt instanceof Date) || !Number.isFinite(importedAt.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    const projectRoot = await canonicalProjectRoot(await resolveProjectRoot(projectId));
    const runtime = await materializeProjectRuntime({ projectId, projectRoot });
    const tempDirectory = await mkdtemp(join(tmpdir(), 'ka-asset-table-upload-'));
    try {
      const workbookPath = join(tempDirectory, 'workbook.xlsx');
      await writeUpload(stream, workbookPath);
      let registration;
      try {
        registration = await parseWorkbook({
          filePath: workbookPath,
          filename: selectedFilename,
          registeredAt: importedAt.toISOString()
        });
      } catch (error) {
        if (error?.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID') {
          fail(error.code, error.message, { status: error.status ?? 422, details: error.errors, cause: error });
        }
        if (error?.code === 'ARTIFACT_TOOL_UNAVAILABLE') {
          fail('ASSET_TABLE_RUNTIME_UNAVAILABLE', '资产表解析组件不可用', { status: 503, cause: error });
        }
        throw error;
      }
      let document;
      try {
        document = normalizeExternalRegistrationToFormalAssets(registration);
      } catch (cause) {
        fail('EXTERNAL_ASSET_WORKBOOK_INVALID', '资产表字段无法规范化为出图队列输入', {
          status: 422, cause
        });
      }
      const binding = Object.freeze({
        version: 1,
        source: 'selected-asset-workbook',
        filename: registration.filename,
        sha256: registration.sha256,
        importedAt: importedAt.toISOString(),
        assetCount: registration.assetCount
      });
      await buildQueue({
        projectRoot,
        scriptsRoot: runtime?.scriptsRoot,
        assetTableSource: { version: 1, binding, document }
      });
      return Object.freeze({
        projectId,
        queue: Object.freeze({
          filename: binding.filename, sha256: binding.sha256, assetCount: binding.assetCount
        })
      });
    } catch (error) {
      if (error instanceof AssetTableQueueServiceError) throw error;
      fail('ASSET_TABLE_QUEUE_BUILD_FAILED', '根据资产表建立批量队列失败', { status: 503, cause: error });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };

  return Object.freeze({ buildFromWorkbook });
};
