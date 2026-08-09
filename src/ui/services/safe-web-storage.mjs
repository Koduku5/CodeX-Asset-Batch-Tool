const storageMethod = (storage, method) => {
  try {
    return typeof storage?.[method] === 'function' ? storage[method].bind(storage) : null;
  } catch {
    return null;
  }
};

const resolveStorage = (storage) => {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
};

export function safeStorageGet(key, storage) {
  try {
    return storageMethod(resolveStorage(storage), 'getItem')?.(key) ?? null;
  } catch {
    return null;
  }
}

export function safeStorageSet(key, value, storage) {
  try {
    const setItem = storageMethod(resolveStorage(storage), 'setItem');
    if (!setItem) return false;
    setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function safeStorageRemove(key, storage) {
  try {
    const removeItem = storageMethod(resolveStorage(storage), 'removeItem');
    if (!removeItem) return false;
    removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function safeStorageReadJson(key, fallback, storage) {
  const raw = safeStorageGet(key, storage);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function safeStorageWriteJson(key, value, storage) {
  try {
    return safeStorageSet(key, JSON.stringify(value), storage);
  } catch {
    return false;
  }
}
