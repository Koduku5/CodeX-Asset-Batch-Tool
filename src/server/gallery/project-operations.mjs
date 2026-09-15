import { fail } from './errors.mjs';

const READ_FRESHNESS = new Set(['cached', 'existing', 'reconciled', 'source']);

export function createGalleryProjectOperations({
  assertProjectId,
  prepare,
  indexCache,
  preparedLayouts,
  reconcileInternal,
  serializeWithCacheSafety,
}) {
  const cacheContext = (context) => {
    const cached = Object.freeze(context);
    indexCache.set(context.id, cached);
    return cached;
  };

  const reconcileAndCache = async (prepared, options) => cacheContext(
    await reconcileInternal(prepared, options)
  );

  const sameRootIdentity = (cached, prepared) => Boolean(
    prepared.rootIdentity
      && cached?.projectRoot === prepared.projectRoot
      && cached.rootIdentity === prepared.rootIdentity
  );

  const invalidateChangedRoot = (id, prepared) => {
    const cached = indexCache.get(id);
    if (cached && !sameRootIdentity(cached, prepared)) {
      indexCache.delete(id);
      preparedLayouts.delete(cached.projectRoot);
    }
    return cached && sameRootIdentity(cached, prepared) ? cached : null;
  };

  const assertRootIdentityUnchanged = async (context) => {
    if (!context.rootIdentity) return;
    const current = await prepare(context.id);
    if (!sameRootIdentity(context, current)) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录在图库操作期间发生变化', { status: 409 });
    }
  };

  const runWithRootCheckpoint = async (context, operation) => {
    let result;
    try {
      result = await operation(context);
    } catch (error) {
      await assertRootIdentityUnchanged(context);
      throw error;
    }
    await assertRootIdentityUnchanged(context);
    return result;
  };

  const read = async (
    projectId,
    operation,
    { freshness = 'cached', onMissing = null } = {}
  ) => {
    if (!READ_FRESHNESS.has(freshness)) {
      throw new TypeError('gallery project read freshness is invalid');
    }
    const id = assertProjectId(projectId);
    const refresh = freshness === 'reconciled' || freshness === 'source';
    return serializeWithCacheSafety(id, async (prepared) => {
      const cached = invalidateChangedRoot(id, prepared);
      let context = cached;
      if (freshness === 'existing' && !context) {
        if (typeof onMissing !== 'function') {
          throw new TypeError('gallery existing project read requires an onMissing handler');
        }
        return onMissing();
      }
      if (refresh || !context) {
        context = await reconcileAndCache(prepared, { allowStored: freshness !== 'source' });
      }
      return runWithRootCheckpoint(context, operation);
    }, refresh ? { invalidateOnError: true } : undefined);
  };

  const change = async (projectId, operation) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => runWithRootCheckpoint(
      prepared,
      () => operation(Object.freeze({
        id,
        projectRoot: prepared.projectRoot,
        checkpoint: (context = prepared) => assertRootIdentityUnchanged(context),
        reconcile: async (options = {}) => {
          invalidateChangedRoot(id, prepared);
          return reconcileAndCache(prepared, options);
        }
      }))
    ), { invalidateOnError: true });
  };

  return Object.freeze({
    read,
    change,
    cacheContext,
    assertRootIdentityUnchanged
  });
}
