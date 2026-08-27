import { Worker } from 'node:worker_threads';

const workerUrl = new URL('./external-asset-workbook-parser-worker.mjs', import.meta.url);

const parserUnavailable = (message = '外部资产表解析组件暂时不可用') => {
  const error = new Error(message);
  error.name = 'ArtifactToolLoadError';
  error.code = 'ARTIFACT_TOOL_UNAVAILABLE';
  return error;
};

const restoreError = (value) => {
  const error = new Error(typeof value?.message === 'string' ? value.message : '外部资产表解析失败');
  error.name = typeof value?.name === 'string' ? value.name : 'Error';
  if (typeof value?.code === 'string') error.code = value.code;
  if (Number.isInteger(value?.status)) error.status = value.status;
  if (Array.isArray(value?.errors)) error.errors = value.errors;
  return error;
};

export const createExternalAssetWorkbookParser = ({ WorkerClass = Worker } = {}) => {
  if (typeof WorkerClass !== 'function') throw new TypeError('WorkerClass must be a constructor');
  let worker = null;
  let workerPromise = null;
  let requestId = 0;
  let queue = Promise.resolve();
  let warmupPromise = null;
  let closing = false;
  const pending = new Map();

  const rejectPending = (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  const resetWorker = (failedWorker, error) => {
    if (worker !== failedWorker) return;
    worker = null;
    workerPromise = null;
    warmupPromise = null;
    rejectPending(error);
  };

  const ensureWorker = () => {
    if (closing) return Promise.reject(parserUnavailable('外部资产表解析组件正在关闭'));
    if (workerPromise) return workerPromise;
    workerPromise = Promise.resolve().then(() => {
      const created = new WorkerClass(workerUrl, {
        type: 'module',
        // The fixed parser module needs no parent runtime flags. Test runners,
        // packaged launchers, and embedders may carry process-only flags that
        // Worker rejects, so use an explicit empty execution-flag policy.
        execArgv: []
      });
      worker = created;
      created.on('message', (message) => {
        const request = pending.get(message?.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.ok === true) request.resolve(message.result);
        else request.reject(restoreError(message.error));
      });
      created.once('error', (error) => {
        resetWorker(created, parserUnavailable(error?.message));
      });
      created.once('exit', (code) => {
        if (!closing) {
          resetWorker(created, parserUnavailable(`外部资产表解析进程异常退出（${code}）`));
        } else if (worker === created) {
          worker = null;
          workerPromise = null;
        }
      });
      return created;
    }).catch((error) => {
      workerPromise = null;
      throw error?.code === 'ARTIFACT_TOOL_UNAVAILABLE' ? error : parserUnavailable(error?.message);
    });
    return workerPromise;
  };

  const request = async (type, input = null) => {
    const activeWorker = await ensureWorker();
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        activeWorker.postMessage({ id, type, ...(input ? { input } : {}) });
      } catch (error) {
        pending.delete(id);
        reject(parserUnavailable(error?.message));
      }
    });
  };

  const enqueue = (operation) => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };

  const prewarm = () => {
    if (!warmupPromise) {
      warmupPromise = enqueue(() => request('warmup')).catch((error) => {
        warmupPromise = null;
        throw error;
      });
    }
    return warmupPromise;
  };

  const parseWorkbook = async (input) => {
    await prewarm();
    return enqueue(() => request('parse', input));
  };

  const close = async () => {
    closing = true;
    const activeWorker = worker;
    worker = null;
    workerPromise = null;
    warmupPromise = null;
    rejectPending(parserUnavailable('外部资产表解析组件已关闭'));
    if (activeWorker) await activeWorker.terminate();
  };

  return Object.freeze({ parseWorkbook, prewarm, close });
};
