import { PIPELINE_STAGE_DESCRIPTOR_BY_ID } from '../../../shared/pipeline-stage-descriptors.mjs';

const contentState = (state) => state === 'ready' ? 'complete'
  : state === 'generating' ? 'active' : ['failed', 'stale'].includes(state) ? 'warning' : 'waiting';

// The workbench owns draft/review/publication status. File existence alone
// cannot prove that the user has checked and locked the current production list.
export function productionPipelineStages(stages, workbench, { unavailable = false } = {}) {
  const production = workbench?.production;
  const external = workbench?.sourceKind === 'external'
    || stages.some((stage) => stage.id === 'split' && stage.state === 'skipped');
  return stages.map((source) => {
    const descriptor = PIPELINE_STAGE_DESCRIPTOR_BY_ID[source.id];
    const stage = { ...source, label: descriptor?.label ?? source.label };
    if (['world-overview', 'asset-visual-specs', 'excel'].includes(stage.id)) stage.interaction = 'review-production';
    if (stage.id === 'excel') {
      const lock = production?.lock;
      return { ...stage, state: lock?.state === 'published' ? 'complete' : lock?.state === 'publishing' ? 'active'
        : lock?.state === 'failed' || unavailable ? 'warning' : 'waiting',
      statusLabel: unavailable ? '状态读取失败' : !production ? '读取核验状态…'
        : lock?.state === 'published' ? '已锁定' : lock?.state === 'publishing' ? '锁定导出中'
          : lock?.state === 'failed' ? '锁定待重试' : '待核验',
      description: external ? '检查资产表中的名称、类别与制作说明，保存并锁定；外部表没有剧本原文证据。'
        : '在出图队列检查编辑中处理疑点、对照原文与制作内容，核对后锁定并导出资产表。' };
    }
    if (stage.id === 'analysis') {
      stage.description = '按分类逐集提取资产、身份和外观原文，各分类独立推进；无法判断的疑点交由人工核对。';
    }
    if (external) return stage;
    if (production && stage.id === 'world-overview') {
      stage.state = contentState(production.world.state);
      stage.statusLabel = production.phase === 'review' ? '待人工核对' : undefined;
      stage.description = '先在出图队列检查编辑中完成人工核对，再生成世界观及制作说明。';
    }
    if (production && stage.id === 'asset-visual-specs') {
      const notes = Object.values(production.assetsByKey ?? {});
      const summary = production.notes;
      stage.state = summary ? summary.total > 0 && summary.ready === summary.total ? 'complete'
        : summary.failed > 0 || summary.stale > 0 ? 'warning'
          : production.phase === 'generating' ? 'active' : 'waiting'
        : notes.length && notes.every((note) => note.state === 'ready') ? 'complete'
        : notes.some((note) => ['failed', 'stale'].includes(note.state)) ? 'warning'
          : production.phase === 'generating' ? 'active' : 'waiting';
      stage.description = '生成后可以继续查看和修改制作说明，锁定前不会开始出图。';
    }
    return stage;
  });
}

export const stageOpensProductionWorkbench = (stage) => stage?.interaction === 'review-production' || stage?.id === 'excel';

export const stageInteractionDisabled = (stage, { projectBusy, busyAction }) => (
  stageOpensProductionWorkbench(stage) || stage.interaction === 'configure-generation' ? false
    : Boolean(projectBusy || busyAction || ['complete', 'skipped', 'registered'].includes(stage.state))
);

// Share the workbench's current read-only projection with the monitor. The old
// extraction review snapshot does not track subsequent manual revisions.
export function productionCurrentBatch(workbench) {
  const production = workbench?.production;
  if (!production || workbench.sourceKind === 'external'
    || (!workbench.review?.canInitialize && !workbench.review?.sourceRevision)) return null;
  const { completed = 0, failed = 0, total = 0 } = production.progress ?? {};
  const count = workbench.review?.unresolvedCount ?? workbench.review?.cases?.length ?? 0;
  const lock = production.lock;
  const base = { completed, failed, progress: { mode: 'none' } };
  if (lock?.state === 'published') return { ...base, source: 'screenplay-production', phase: 'completed', state: 'complete',
    label: '已锁定并导出', statusLabel: '已锁定', message: '当前核对结果与资产表已保存，可配置出图。' };
  if (lock?.state === 'publishing') return { ...base, source: 'screenplay-production', phase: 'preparing', state: 'running',
    label: '正在锁定并导出资产表', statusLabel: '发布中', message: '正在保存同一次核对结果与资产表。', progress: { mode: 'indeterminate' } };
  if (lock?.state === 'failed') return { ...base, source: 'screenplay-production', failed: Math.max(1, failed), phase: 'attention-required', state: 'failed',
    label: '资产表发布需要处理', statusLabel: '待重试', message: lock.error || '请在工作台核对并重试锁定导出。' };
  if (production.phase === 'generating') return { ...base, source: 'screenplay-production', phase: 'preparing', state: 'running',
    label: '世界观及制作说明', statusLabel: '生成中', message: `制作内容已完成 ${completed} / ${total}${failed ? `，失败 ${failed} 项` : ''}`,
    progress: total > 0 ? { mode: 'determinate', done: completed, total, percent: Math.min(100, Math.round(completed / total * 100)) } : { mode: 'indeterminate' } };
  if (production.error || failed > 0) return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'failed',
    label: '制作内容需要处理', statusLabel: '待重试', message: production.error || `有 ${failed} 项制作内容生成失败，请在工作台查看并重试。` };
  if (production.phase === 'review') return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'paused',
    label: count > 0 ? '等待人工审核' : '待核对出图队列', statusLabel: count > 0 ? '待审核' : '待核对',
    message: count > 0 ? `还有 ${count} 个归并结果待确认` : '请在工作台核对队列后显式生成世界观及制作说明。' };
  return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'paused', label: '制作内容待锁定', statusLabel: '待锁定',
    message: '制作内容已生成，请在工作台核对后锁定并导出资产表。' };
}
