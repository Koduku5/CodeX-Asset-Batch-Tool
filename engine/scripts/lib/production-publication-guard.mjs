import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectOwnerPath, screenplayStoragePaths } from './project-storage-layout.mjs';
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
export async function assertProductionPublicationReady(projectRoot, { requireExternalReview = false } = {}) {
  const lock = await readProductionPublication(projectRoot);
  if (lock && ['publishing', 'failed'].includes(lock.state)) {
    throw Object.assign(new Error('出图队列的资产表发布尚未完成，请回到检查编辑完成原操作重试。'),
      { code: 'PRODUCTION_PUBLICATION_PENDING', status: 409 });
  }
  if (!requireExternalReview) return;
  const storage = screenplayStoragePaths(projectOwnerPath(projectRoot, 'screenplay'));
  await assertSafeOutputPath(projectRoot, storage.externalAssetRegistration);
  let registration;
  try { registration = JSON.parse(await readFile(storage.externalAssetRegistration, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const reviewed = lock?.snapshot?.externalRegistration;
  await assertSafeOutputPath(projectRoot, storage.formalAssets);
  const currentFormalSha256 = createHash('sha256').update(await readFile(storage.formalAssets)).digest('hex');
  if (lock?.state !== 'published' || lock.snapshot?.sourceKind !== 'external'
    || reviewed?.sha256 !== registration.sha256 || reviewed?.registeredAt !== registration.registeredAt
    || lock.result?.formalAssetsSha256 !== currentFormalSha256) {
    throw Object.assign(new Error('外部资产表尚未核对锁定，请先进入出图队列检查编辑，保存并锁定后再配置出图。'),
      { code: 'PRODUCTION_REVIEW_REQUIRED', status: 409 });
  }
}
