import path from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  readImagegenPoolConfig,
  writeImagegenPoolConfig
} from '../../engine/scripts/lib/imagegen-pool-config.mjs';
import {
  readImagegenPoolState,
  reconcileImagegenPoolState
} from '../../engine/scripts/lib/imagegen-pool-state.mjs';
import {
  ensureImageRevisionCache,
  getImageRevisionPaths
} from '../../engine/scripts/lib/image-revision/paths.mjs';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryImagegenPoolConfigStoreError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryImagegenPoolConfigStoreError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new GalleryImagegenPoolConfigStoreError(code, message, options);
};

const requireProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

const requireConcurrency = (value) => {
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    fail('INVALID_GALLERY_CONCURRENCY', '图库任务并发必须为 1 至 4');
  }
  return value;
};

const resolveRootPath = (value) => {
  const root = typeof value === 'string' ? value : value?.rootPath;
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) {
    fail('GALLERY_POOL_CONFIG_UNAVAILABLE', '图库任务并发配置不可用', { status: 503 });
  }
  return path.resolve(root);
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const releaseConfigLock = async (lockPath, token) => {
  let lastError;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await releasePipelineLock(lockPath, { token });
      return;
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
      lastError = error;
      await wait(25 + Math.min(attempt, 10) * 10);
    }
  }
  throw lastError;
};

export function createGalleryImagegenPoolConfigStore({
  resolveProjectRoot,
  defaultConcurrency = 3,
  migrateProjectLayout = null
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot is required');
  requireConcurrency(defaultConcurrency);
  if (migrateProjectLayout !== null && typeof migrateProjectLayout !== 'function') {
    throw new TypeError('migrateProjectLayout must be a function');
  }

  const pathsFor = async (projectId) => {
    const projectRoot = resolveRootPath(await resolveProjectRoot(requireProjectId(projectId)));
    if (migrateProjectLayout !== null) {
      const migration = await migrateProjectLayout(projectRoot);
      if (migration?.deferred) {
        fail('GALLERY_POOL_CONFIG_BUSY', '项目存储正在被活动任务占用，暂时无法读取图库任务并发配置', {
          status: 409
        });
      }
    }
    return ensureImageRevisionCache(getImageRevisionPaths(projectRoot));
  };

  const publicConfig = async (paths, configuredConcurrency) => {
    const pool = await readImagegenPoolState(paths.poolStatePath, configuredConcurrency);
    return Object.freeze({
      version: 1,
      configured: configuredConcurrency,
      effective: pool.effectiveConcurrency
    });
  };

  const get = async ({ projectId } = {}) => {
    try {
      const paths = await pathsFor(projectId);
      const config = await readImagegenPoolConfig(paths.poolConfigPath, defaultConcurrency);
      return await publicConfig(paths, config.configuredConcurrency);
    } catch (error) {
      if (error instanceof GalleryImagegenPoolConfigStoreError) throw error;
      fail('GALLERY_POOL_CONFIG_UNAVAILABLE', '读取图库任务并发配置失败', { status: 503, cause: error });
    }
  };

  const update = async ({ projectId, concurrency } = {}) => {
    const configuredConcurrency = requireConcurrency(concurrency);
    try {
      const paths = await pathsFor(projectId);
      let lock;
      for (let attempt = 0; attempt < 40 && !lock; attempt += 1) {
        try {
          lock = await acquirePipelineLock(paths.queueMutationLockPath, {
            kind: 'gallery_pool_config', key: projectId, leaseMode: 'transient'
          });
        } catch (error) {
          if (error?.code !== 'PIPELINE_LOCKED') throw error;
          await wait(25 + Math.min(attempt, 10) * 10);
        }
      }
      if (!lock) fail('GALLERY_POOL_CONFIG_BUSY', '图库任务池正忙，请稍后重试', { status: 409 });
      try {
        await writeImagegenPoolConfig(paths.poolConfigPath, configuredConcurrency);
        const pool = await reconcileImagegenPoolState(paths.poolStatePath, configuredConcurrency);
        return Object.freeze({ version: 1, configured: configuredConcurrency, effective: pool.effectiveConcurrency });
      } finally {
        await releaseConfigLock(paths.queueMutationLockPath, lock.token);
      }
    } catch (error) {
      if (error instanceof GalleryImagegenPoolConfigStoreError) throw error;
      fail('GALLERY_POOL_CONFIG_UNAVAILABLE', '保存图库任务并发配置失败', { status: 503, cause: error });
    }
  };

  const getConfiguredConcurrency = async ({ projectId } = {}) => (
    (await get({ projectId })).configured
  );

  return Object.freeze({ get, update, getConfiguredConcurrency });
}
