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
      stage.description = '提取资产与剧情片段，判断身份、整理造型；无法判断的疑点交由人工核对。';
      if (!external && (workbench?.review?.canInitialize || workbench?.review?.sourceRevision)) stage.state = 'complete';
    }
    if (external) return stage;
    if (production && stage.id === 'world-overview') {
      stage.state = contentState(production.world.state);
      stage.statusLabel = production.phase === 'review' ? '待人工核对' : undefined;
      stage.description = '先在出图队列检查编辑中完成人工核对，再生成世界观及制作说明。';
    }
    if (production && stage.id === 'asset-visual-specs') {
      const notes = Object.values(production.assetsByKey);
      stage.state = notes.length && notes.every((note) => note.state === 'ready') ? 'complete'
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
