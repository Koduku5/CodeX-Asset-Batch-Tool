import { parentPort } from 'node:worker_threads';

import { loadArtifactTool } from '../../engine/scripts/lib/load_artifact_tool.mjs';
import { parseExternalAssetWorkbook } from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';

if (!parentPort) throw new Error('external asset workbook parser requires a worker parent port');

const serializeError = (error) => ({
  name: typeof error?.name === 'string' ? error.name : 'Error',
  code: typeof error?.code === 'string' ? error.code : null,
  message: typeof error?.message === 'string' ? error.message : '外部资产表解析失败',
  status: Number.isInteger(error?.status) ? error.status : null,
  errors: Array.isArray(error?.errors) ? error.errors : null
});

parentPort.on('message', async (message) => {
  const id = message?.id;
  if (!Number.isSafeInteger(id) || id < 1) return;
  try {
    const result = message.type === 'warmup'
      ? await loadArtifactTool().then(() => ({ ready: true }))
      : message.type === 'parse'
        ? await parseExternalAssetWorkbook(message.input)
        : (() => { throw new TypeError('unsupported external workbook parser request'); })();
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: serializeError(error) });
  }
});
