export function createGalleryReadScope() {
  const active = new Map();

  const cancel = (key) => {
    const controller = active.get(key);
    if (!controller) return false;
    active.delete(key);
    controller.abort();
    return true;
  };

  return Object.freeze({
    start(key) {
      if (typeof key !== 'string' || !key) throw new TypeError('gallery read key is required');
      cancel(key);
      const controller = new AbortController();
      active.set(key, controller);
      let finished = false;
      return Object.freeze({
        signal: controller.signal,
        finish() {
          if (finished) return;
          finished = true;
          if (active.get(key) === controller) active.delete(key);
        }
      });
    },
    cancel,
    cancelAll() {
      const controllers = [...active.values()];
      active.clear();
      for (const controller of controllers) controller.abort();
    },
    get activeCount() {
      return active.size;
    }
  });
}

export function createGalleryCommitGate() {
  let version = 0;
  return Object.freeze({
    begin(contextKey) {
      if (typeof contextKey !== 'string' || !contextKey) {
        throw new TypeError('gallery commit context is required');
      }
      version += 1;
      return Object.freeze({ version, contextKey });
    },
    invalidate() {
      version += 1;
    },
    isCurrent(token, contextKey) {
      return token?.version === version && token.contextKey === contextKey;
    }
  });
}

export function createSharedGalleryReadPool() {
  const active = new Map();

  return Object.freeze({
    acquire(key, operation) {
      if (typeof key !== 'string' || !key || typeof operation !== 'function') {
        throw new TypeError('shared gallery read requires a key and operation');
      }
      let entry = active.get(key);
      if (!entry) {
        const controller = new AbortController();
        entry = {
          controller,
          consumers: 0,
          settled: false,
          promise: Promise.resolve().then(() => operation(controller.signal))
        };
        active.set(key, entry);
        const settle = () => {
          entry.settled = true;
          if (active.get(key) === entry) active.delete(key);
        };
        entry.promise.then(settle, settle);
      }
      entry.consumers += 1;
      let released = false;
      return Object.freeze({
        promise: entry.promise,
        release() {
          if (released) return;
          released = true;
          entry.consumers -= 1;
          if (!entry.settled && entry.consumers === 0) {
            if (active.get(key) === entry) active.delete(key);
            entry.controller.abort();
          }
        }
      });
    },
    get activeCount() {
      return active.size;
    }
  });
}
