import { lstat, readFile } from 'node:fs/promises';

const RETRIES = 3;
const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

export const createJsonSourceReader = ({ absolute, cache, retryDelayMs }) => {
  const sourceEntry = async (key, warnings) => {
    try {
      const info = await lstat(await absolute(key));
      if (info.isSymbolicLink()) {
        warnings.push(`SOURCE_LINK_REJECTED:${key}`);
        return { state: 'rejected', mtimeMs: null, size: 0 };
      }
      return {
        state: info.isFile() ? 'present' : info.isDirectory() ? 'directory' : 'rejected',
        mtimeMs: info.mtimeMs,
        size: info.size
      };
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'missing', mtimeMs: null, size: 0 };
      warnings.push(`SOURCE_UNREADABLE:${key}`);
      return { state: 'unreadable', mtimeMs: null, size: 0 };
    }
  };

  const readJson = async (key, warnings) => {
    const source = await sourceEntry(key, warnings);
    if (source.state !== 'present') return { value: null, source };
    const cached = cache.get(key);
    if (cached && cached.mtimeMs === source.mtimeMs && cached.size === source.size) {
      return { value: cached.value, source };
    }
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      try {
        const value = JSON.parse(await readFile(await absolute(key), 'utf8'));
        cache.set(key, { mtimeMs: source.mtimeMs, size: source.size, value });
        return { value, source };
      } catch {
        if (attempt + 1 < RETRIES) await delay(retryDelayMs);
      }
    }
    warnings.push(`SOURCE_INVALID_JSON:${key}`);
    return { value: null, source: { ...source, state: 'invalid' } };
  };

  return Object.freeze({ readJson, sourceEntry });
};
