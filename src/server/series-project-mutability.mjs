import { readScreenplayPipelineState } from './screenplay-pipeline/state-store.mjs';
import { readMergeBlocks } from './screenplay-pipeline/first-merge-block-state.mjs';
import { readScreenplayRun } from './screenplay-pipeline/run-control.mjs';
import { fail } from './software-workspace/contracts.mjs';
import { join } from 'node:path';
import { readSafeJson } from './gallery/path-safety.mjs';

export const assertProjectSeriesMutable = async (project) => {
  const root = project.projectRoot;
  const current = await readSafeJson(root, join(root, 'cache/asset-engine/state/current-run.json'), { optional: true });
  if (current) {
    const active = await readSafeJson(root, join(root, 'cache/asset-engine/state/active-run.json'), { optional: true });
    const progress = await readSafeJson(root, join(root, 'cache/screenplay/元数据/阅读进度.json'), { optional: true });
    if (typeof current.runId === 'string' && current.runId === active?.runId && progress?.status === 'complete') return;
    fail('PROJECT_TASK_BUSY', '当前 Python 分析尚未完成正式发布，暂时不能改变季设置');
  }
  const state = await readScreenplayPipelineState(project.projectRoot, project.projectId).catch((error) => {
    if (error.code === 'SCREENPLAY_NOT_PREPARED') return null;
    throw error;
  });
  if (state?.document?.phase !== 'frozen') return;
  const blocks = await readMergeBlocks(project.projectRoot, state.document);
  if (!blocks) return;
  const run = await readScreenplayRun(project.projectRoot, state.document, blocks);
  if (run && !['completed', 'cancelled'].includes(run.lifecycle)) {
    fail('PROJECT_TASK_BUSY', '当前剧本任务尚未结束，不能改变已冻结的跨季设置');
  }
};
