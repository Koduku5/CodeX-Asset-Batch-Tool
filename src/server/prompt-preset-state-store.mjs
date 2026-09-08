import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { validateDerivationPresets } from '../shared/derivation-preset-contract.mjs';

import {
  MAX_PROMPT_PRESET_COUNT,
  MAX_PROMPT_PRESET_NAME_LENGTH,
  MAX_PROMPT_PRESET_SOURCE_LENGTH,
  MAX_PROMPT_PRESET_STATE_BYTES,
  MAX_PROMPT_PRESET_UPDATED_AT_LENGTH,
  PROMPT_PRESET_ID_PATTERN,
  PROMPT_PRESET_STATE_VERSION
} from '../shared/prompt-preset-state-contract.mjs';

export { MAX_PROMPT_PRESET_STATE_BYTES, PROMPT_PRESET_STATE_VERSION };

const STATE_FILENAME = 'prompt-preset-state.v1.json';

export class PromptPresetStateStoreError extends Error {
  constructor(code, message, status = 503) {
    super(message);
    this.name = 'PromptPresetStateStoreError';
    this.code = code;
    this.status = status;
  }
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));

export function validatePromptPresetState(value) {
  if (!isRecord(value)
    || !exactKeys(value, ['version', 'activePresetId', 'presets'])
    || value.version !== PROMPT_PRESET_STATE_VERSION
    || !PROMPT_PRESET_ID_PATTERN.test(String(value.activePresetId || ''))
    || !Array.isArray(value.presets)
    || value.presets.length < 1
    || value.presets.length > MAX_PROMPT_PRESET_COUNT) {
    throw new PromptPresetStateStoreError('INVALID_PRESET_STATE', '预设状态格式无效', 400);
  }
  const ids = new Set();
  for (const preset of value.presets) {
    if (!isRecord(preset)
      || !exactKeys(preset, ['id', 'name', 'revision', 'source', 'updatedAt', 'templates', 'modules', 'derivationPresets'])
      || !PROMPT_PRESET_ID_PATTERN.test(String(preset.id || ''))
      || typeof preset.name !== 'string'
      || !preset.name.trim()
      || preset.name.length > MAX_PROMPT_PRESET_NAME_LENGTH
      || !Number.isInteger(preset.revision)
      || preset.revision < 1
      || typeof preset.source !== 'string'
      || preset.source.length > MAX_PROMPT_PRESET_SOURCE_LENGTH
      || typeof preset.updatedAt !== 'string'
      || preset.updatedAt.length > MAX_PROMPT_PRESET_UPDATED_AT_LENGTH
      || !isRecord(preset.templates)
      || !Array.isArray(preset.modules)
      || ids.has(preset.id)) {
      throw new PromptPresetStateStoreError('INVALID_PRESET_STATE', '预设状态包含无效预设', 400);
    }
    ids.add(preset.id);
    try { validateDerivationPresets(preset.derivationPresets); }
    catch (error) { throw new PromptPresetStateStoreError('INVALID_PRESET_STATE', error.message, 400); }
  }
  if (!ids.has(value.activePresetId)) {
    throw new PromptPresetStateStoreError('INVALID_PRESET_STATE', '当前预设编号不在预设列表中', 400);
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new PromptPresetStateStoreError('INVALID_PRESET_STATE', '预设状态无法序列化', 400);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PROMPT_PRESET_STATE_BYTES) {
    throw new PromptPresetStateStoreError('PRESET_STATE_TOO_LARGE', '预设状态超过 4 MiB 限制', 413);
  }
  return JSON.parse(serialized);
}

const lstatOrNull = async (path) => lstat(path).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});

export function createPromptPresetStateStore({ softwareRoot } = {}) {
  if (typeof softwareRoot !== 'string' || !softwareRoot.trim()) {
    throw new TypeError('softwareRoot is required');
  }
  const storageRoot = resolve(softwareRoot, '.local', 'desktop');
  const statePath = join(storageRoot, STATE_FILENAME);
  let writeQueue = Promise.resolve();
  const checkStorageRoot = async ({ create }) => {
    let current = resolve(softwareRoot);
    for (const segment of [null, '.local', 'desktop']) {
      if (segment) current = join(current, segment);
      let info = await lstatOrNull(current);
      if (!info && segment && create) {
        await mkdir(current);
        info = await lstatOrNull(current);
      }
      if (!info && segment) return false;
      if (!info?.isDirectory() || info.isSymbolicLink()) {
        throw new PromptPresetStateStoreError('UNSAFE_PRESET_STATE_ROOT', '预设状态目录不安全');
      }
    }
    return true;
  };

  return Object.freeze({
    async get() {
      if (!(await checkStorageRoot({ create: false }))) return null;
      const info = await lstatOrNull(statePath);
      if (!info) return null;
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new PromptPresetStateStoreError('UNSAFE_PRESET_STATE_FILE', '预设状态文件不安全');
      }
      let parsed;
      try {
        const text = await readFile(statePath, 'utf8');
        if (Buffer.byteLength(text, 'utf8') > MAX_PROMPT_PRESET_STATE_BYTES) {
          throw new PromptPresetStateStoreError('PRESET_STATE_TOO_LARGE', '预设状态超过 4 MiB 限制', 413);
        }
        parsed = JSON.parse(text);
      } catch (error) {
        if (error instanceof PromptPresetStateStoreError) throw error;
        throw new PromptPresetStateStoreError('INVALID_PRESET_STATE_FILE', '预设状态文件无法读取');
      }
      return validatePromptPresetState(parsed);
    },

    async set(value) {
      const normalized = validatePromptPresetState(value);
      const operation = writeQueue.then(async () => {
        await checkStorageRoot({ create: true });
        await writeJsonFileAtomic(statePath, normalized);
        return normalized;
      });
      writeQueue = operation.catch(() => undefined);
      return operation;
    }
  });
}
