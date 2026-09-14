import { ProductionNoteDraftStore } from './screenplay-pipeline/production-note-draft-store.mjs';
import { projectProductionLock } from './production-workbench-publication.mjs';
import { WorldOverviewStore } from './screenplay-pipeline/world-overview-store.mjs';
import { noteFitsAsset, productionAuthority, productionBasisRoot, productionDigest,
  readProductionBasis, readProductionContent } from './production-workbench-storage.mjs';

export const activeProductionRuns = new Set();
export function productionJobIsRunning(job) {
  if (job?.status !== 'running' || !Number.isInteger(job.ownerPid)) return false;
  if (job.ownerPid === process.pid) return activeProductionRuns.has(job.runId);
  try { process.kill(job.ownerPid, 0); return true; } catch { return false; }
}

export async function readProductionContentView(project, data) {
  const saved = await readProductionContent(project.projectRoot);
  const publishing = saved?.lock && ['publishing', 'failed'].includes(saved.lock.state);
  const state = saved?.authority === productionAuthority(data) || publishing ? saved : null;
  const job = state?.job;
  let basis = null; let notes = null; let generatedWorld = null;
  if (job) {
    basis = await readProductionBasis(project.projectRoot, job.basisId);
    const root = productionBasisRoot(project.projectRoot, job.basisId);
    [notes, generatedWorld] = await Promise.all([
      new ProductionNoteDraftStore(root).readCurrent(), new WorldOverviewStore(root).readCurrent()
    ]);
  }
  const running = productionJobIsRunning(job);
  const interrupted = job?.status === 'running' && !running;
  const needsRecovery = interrupted || job?.outcomeUnknown === true;
  const error = interrupted ? '生成服务已中断，已成功的内容仍保留；重试将先核对原任务。' : job?.error ?? null;
  const contentFor = (asset) => {
    if (asset.isReuse) return null;
    const edited = state?.notes[asset.key];
    if (edited) return edited;
    const source = basis?.assets.find((item) => item.key === asset.key);
    const entry = notes?.document.entries.find((item) => item.assetId === asset.key);
    return source && entry?.completed ? { text: entry.productionNotes,
      category: source.category, candidateIds: source.candidateIds } : null;
  };
  const assetsByKey = {};
  const assets = data.assets.map((asset) => {
    const note = contentFor(asset);
    const text = note?.text ?? asset.productionNotes;
    const entry = notes?.document.entries.find((item) => item.assetId === asset.key);
    const stale = note && !noteFitsAsset(note, asset);
    const failed = !running && !text && (entry?.retryState?.failures > 0 || job?.failures?.[asset.key]);
    const status = stale ? 'stale' : text.trim() ? 'ready' : running ? 'generating' : failed ? 'failed' : 'missing';
    assetsByKey[asset.key] = { state: status, canEdit: !running && !needsRecovery && !asset.isReuse,
      error: stale ? '条目类别或来源已改变，请核对并保存制作说明。'
        : failed ? job?.failures?.[asset.key] ?? '该项制作说明尚未生成成功，可以重试。' : null };
    return { ...asset, productionNotes: text };
  });
  const world = state?.world ?? (generatedWorld ? { text: generatedWorld.content, genre: generatedWorld.genre }
    : data.worldOverview ? { text: data.worldOverview.text, genre: data.worldOverview.genre ?? '' } : { text: '', genre: '' });
  const worldState = world.text.trim() ? 'ready' : running ? 'generating' : job && error ? 'failed' : 'missing';
  const production = {
    phase: running ? 'generating' : state || data.sourceKind === 'external' || world.text ? 'editing' : 'review',
    revision: productionDigest([data.revision, state?.revision, notes?.sha256, generatedWorld?.worldHash, running]),
    canGenerate: false, canRetry: false, blockedReason: null,
    progress: { total: assets.length + (data.sourceKind === 'external' ? 0 : 1),
      completed: Object.values(assetsByKey).filter((item) => item.state === 'ready').length
        + (worldState === 'ready' && data.sourceKind !== 'external' ? 1 : 0),
      failed: Object.values(assetsByKey).filter((item) => item.state === 'failed').length + (worldState === 'failed' ? 1 : 0) },
    error, world: { ...world, state: worldState, canEdit: !running && !needsRecovery && (Boolean(state) || Boolean(world.text)),
      error: worldState === 'failed' ? error : null }, assetsByKey
  };
  const unresolved = data.review.cases.length > 0 || assets.some((asset) => asset.identity?.decision === 'pending');
  const missing = worldState !== 'ready' || Object.values(assetsByKey).some((item) => ['missing', 'failed'].includes(item.state));
  production.blockedReason = running ? '正在生成制作内容。' : data.sourceKind === 'external'
    ? '已导入的资产表直接核对和编辑，不重新生成其制作内容。'
    : !data.analysisReady || !data.review.sourceRevision ? '请先完成全部逐集提交、主角识别与人工核对。' : unresolved ? '请先处理剩余的身份与造型疑点。'
      : !assets.length ? '当前没有需要制作的资产。' : !missing && !needsRecovery ? '制作内容已齐全，可继续核对和修改。' : null;
  production.canGenerate = !production.blockedReason;
  production.canRetry = production.canGenerate && Boolean(job && error);
  production.lock = projectProductionLock({ ...data, assets, production }, state, { running, needsRecovery, unresolved });
  if (publishing) {
    production.canGenerate = false; production.canRetry = false;
    production.world.canEdit = false;
    for (const item of Object.values(assetsByKey)) item.canEdit = false;
  }
  return { data: { ...data, assets,
    review: running || needsRecovery || publishing ? { ...data.review, canEdit: false } : data.review,
    worldOverview: world.text ? { text: world.text, genre: world.genre, revision: production.revision } : null,
    production }, state, basis, notes, generatedWorld };
}
