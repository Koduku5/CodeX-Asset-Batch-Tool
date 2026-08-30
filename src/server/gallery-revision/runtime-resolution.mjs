import path from 'node:path';

import { rootPathFromResolution } from './contracts.mjs';

export const createGalleryRevisionRuntimeResolution = ({
  resolveProjectRoot,
  identifyProjectRoot,
  getGalleryConcurrency,
  fail
}) => {
  const resolveRoot = async (projectId) => {
    const resolved = rootPathFromResolution(await resolveProjectRoot(projectId));
    let identified;
    try {
      identified = await identifyProjectRoot(resolved);
    } catch (error) {
      fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503, cause: error });
    }
    if (
      !identified
      || typeof identified.projectRoot !== 'string'
      || !path.isAbsolute(identified.projectRoot)
      || typeof identified.rootIdentity !== 'string'
      || !identified.rootIdentity
    ) {
      fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
    }
    return identified;
  };

  const concurrencyFor = async (projectId) => {
    const value = await getGalleryConcurrency({ projectId });
    if (!Number.isInteger(value) || value < 1 || value > 4) {
      fail('REVISION_CONCURRENCY_INVALID', '图库任务并发配置无效', { status: 503 });
    }
    return value;
  };

  return Object.freeze({ resolveRoot, concurrencyFor });
};
