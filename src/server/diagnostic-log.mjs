import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_BACKUPS = 3;
const clip = (value, limit) => String(value ?? '').slice(0, limit);

const redactor = () => {
  const secrets = [process.env.KA_DESKTOP_TOKEN, process.env.KA_DESKTOP_NATIVE_TOKEN]
    .filter((value) => typeof value === 'string' && value.length >= 16);
  const profile = String(process.env.USERPROFILE ?? '').trim();
  return (value) => {
    let result = String(value ?? '');
    for (const secret of secrets) result = result.replaceAll(secret, '[REDACTED]');
    if (profile) result = result.replaceAll(profile, '%USERPROFILE%');
    return result;
  };
};

const rotate = async (filePath, backups) => {
  await rm(`${filePath}.${backups}`, { force: true });
  for (let index = backups - 1; index >= 1; index -= 1) {
    await rename(`${filePath}.${index}`, `${filePath}.${index + 1}`).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
  await rename(filePath, `${filePath}.1`).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
};

export const createDiagnosticLogger = ({
  filePath,
  maxBytes = DEFAULT_MAX_BYTES,
  backups = DEFAULT_BACKUPS,
  now = () => new Date()
} = {}) => {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) {
    throw new TypeError('diagnostic log filePath must be absolute');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4096 || maxBytes > 16 * 1024 * 1024) {
    throw new TypeError('diagnostic log maxBytes must be between 4096 and 16777216');
  }
  if (!Number.isSafeInteger(backups) || backups < 1 || backups > 5) {
    throw new TypeError('diagnostic log backups must be between 1 and 5');
  }
  let pending = Promise.resolve();

  const writeError = (event = {}) => {
    pending = pending.then(async () => {
      const redact = redactor();
      const timestamp = now();
      const entry = `${JSON.stringify({
        timestamp: timestamp instanceof Date && Number.isFinite(timestamp.getTime())
          ? timestamp.toISOString()
          : new Date().toISOString(),
        level: 'error',
        incidentId: clip(event.incidentId, 80),
        method: clip(event.method, 16),
        pathname: clip(event.pathname, 1024),
        error: {
          name: clip(event.error?.name || 'Error', 120),
          code: clip(event.error?.code || 'INTERNAL_SERVER_ERROR', 120),
          message: clip(redact(event.error?.message), 2048),
          stack: clip(redact(event.error?.stack), 8192)
        }
      })}\n`;
      await mkdir(dirname(filePath), { recursive: true });
      const currentSize = await stat(filePath).then((info) => info.size, (error) => {
        if (error?.code === 'ENOENT') return 0;
        throw error;
      });
      if (currentSize + Buffer.byteLength(entry, 'utf8') > maxBytes) await rotate(filePath, backups);
      await appendFile(filePath, entry, 'utf8');
    }).catch(() => undefined);
    return pending;
  };

  return Object.freeze({ filePath, writeError });
};

export const reportUnexpectedRequestError = async ({
  diagnosticLogger = null,
  request,
  pathname,
  error,
  incidentId = randomUUID()
}) => {
  if (diagnosticLogger) {
    try {
      await diagnosticLogger.writeError({
        incidentId,
        method: request?.method,
        pathname: pathname ?? String(request?.url ?? '').split('?', 1)[0],
        error
      });
    } catch {
      // Diagnostics must never prevent the bounded public error response.
    }
  }
  return Object.freeze({
    message: `服务暂时无法处理请求（诊断编号：${incidentId}）`,
    details: Object.freeze({ incidentId })
  });
};
