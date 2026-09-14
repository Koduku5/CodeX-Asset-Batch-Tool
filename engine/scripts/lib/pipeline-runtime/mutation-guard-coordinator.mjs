// Only short physical lock mutations enter this queue, never model work.
// Remember failed guard cleanup by exact owner so a live process can recover
// without guessing that a lock belonging to another operation is stale.
export const createMutationGuardCoordinator = ({ keyFor, acquire, release }) => {
  const tails = new Map();
  const pending = new Map();
  const releaseOwned = async (key, guard) => {
    let cause;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await release(guard);
        pending.delete(key);
        return null;
      } catch (error) {
        cause = error;
        pending.set(key, guard);
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return Object.assign(new Error('流水线锁变更守卫尚未释放，已保留原持有者凭证', { cause }), {
      code: 'PIPELINE_MUTATION_GUARD_RELEASE_PENDING'
    });
  };
  return async (target, operation, { returnAcquiredOwner = false } = {}) => {
    const key = keyFor(target);
    const previous = tails.get(key);
    let finish;
    const tail = new Promise(resolve => { finish = resolve; });
    tails.set(key, tail);
    try {
      await previous;
      const retained = pending.get(key);
      if (retained) {
        const error = await releaseOwned(key, retained);
        if (error) throw error;
      }
      const guard = await acquire(target);
      let value;
      let failed = false;
      let primary;
      try { value = await operation(); }
      catch (error) { failed = true; primary = error; }
      const cleanupError = await releaseOwned(key, guard);
      if (failed) {
        if (cleanupError && primary && typeof primary === 'object') primary.guardReleaseError = cleanupError;
        throw primary;
      }
      // The target lock already exists. Its owner MUST receive its token even
      // if guard cleanup needs recovery; throwing here abandons a live lock.
      // Releases keep strict semantics: success proves the guard was drained.
      if (cleanupError && !returnAcquiredOwner) throw cleanupError;
      return value;
    } finally {
      finish();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
};
