import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStableFileSnapshot } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { productionDigest, productionRoot, readProductionContent } from './production-workbench-storage.mjs';
import { readProductionWorkbenchStatus } from './production-workbench-status.mjs';

// This is a read-only presentation of the current publication. Agent lifecycle
// and recovery receipts are never modified to make delivery appear complete.
export async function readProductionPublicationStatus(project, { workspaceRoot } = {}) {
  const saved = await readProductionContent(project.projectRoot);
  if (!saved?.lock) return null;
  const base = { state: saved.lock.state, verified: false, operationId: saved.lock.operationId,
    result: null, error: saved.lock.error ?? null };
  if (['failed', 'publishing'].includes(base.state)) return base;
  try {
    const workbench = await readProductionWorkbenchStatus(project);
    const lock = workbench?.production?.lock;
    if (!lock) throw new Error('当前制作队列状态缺失，请在工作台核对');
    if (lock.state !== 'published') return { ...base, state: lock.state, error: lock.error };
    const receipt = JSON.parse(await readFile(join(productionRoot(project.projectRoot), 'publications',
      productionDigest(lock.operationId), 'receipt.json'), 'utf8'));
    const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
    if (receipt.workbookPath !== join(project.projectRoot, '输出', '剧本资产制表.xlsx')) throw new Error('资产表发布路径与当前项目不一致');
    const [formal, workbook, world, scope] = await Promise.all([
      storage.formalAssets, receipt.workbookPath, storage.worldOverview, storage.workbookScope
    ].map((path) => readStableFileSnapshot(path)));
    if (formal.sha256 !== receipt.formalAssetsSha256 || workbook.sha256 !== receipt.workbookSha256
      || world.sha256 !== receipt.worldOverviewSha256 || scope.sha256 !== receipt.scopeSha256
      || lock.result?.formalAssetsSha256 !== receipt.formalAssetsSha256 || lock.result?.workbookSha256 !== receipt.workbookSha256) {
      throw new Error('当前制作资料与资产表发布记录不一致，请在工作台核对');
    }
    return { ...base, state: 'published', verified: true, result: lock.result, error: null };
  } catch (error) {
    return { ...base, state: 'failed', error: error.message };
  }
}
