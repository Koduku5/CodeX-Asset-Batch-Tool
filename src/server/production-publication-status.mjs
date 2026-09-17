import { readProductionContent } from './production-workbench-storage.mjs';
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
    return { ...base, state: 'published', verified: true, result: lock.result, error: null };
  } catch (error) {
    return { ...base, state: 'failed', error: error.message };
  }
}
