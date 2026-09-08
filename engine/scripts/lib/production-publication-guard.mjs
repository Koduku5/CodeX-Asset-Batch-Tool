import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectOwnerPath } from './project-storage-layout.mjs';
import { assertSafeOutputPath } from './pipeline_runtime.mjs';

export async function readProductionPublication(projectRoot) {
  const target = join(projectOwnerPath(projectRoot, 'screenplay'), 'production-workbench', 'current.json');
  await assertSafeOutputPath(projectRoot, target);
  let info;
  try { info = await lstat(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024 * 1024) throw new Error('制作内容发布记录无效');
  const { hash, ...value } = JSON.parse(await readFile(target, 'utf8'));
  if (value.version !== 1 || hash !== createHash('sha256').update(JSON.stringify(value)).digest('hex')) {
    throw new Error('制作内容发布记录校验失败');
  }
  return value.lock ?? null;
}

// New consumers must never use a half-published catalog. A running batch with
// its own validated snapshot deliberately does not call this admission guard.
export async function assertProductionPublicationReady(projectRoot) {
  const lock = await readProductionPublication(projectRoot);
  if (lock && ['publishing', 'failed'].includes(lock.state)) {
    throw Object.assign(new Error('出图队列的资产表发布尚未完成，请回到检查编辑完成原操作重试。'),
      { code: 'PRODUCTION_PUBLICATION_PENDING', status: 409 });
  }
}
