import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveTaskProgress } from '../src/ui/services/task-progress.mjs';

test('task progress exposes the current branch page and phase from real task output', () => {
  const progress = deriveTaskProgress({
    action: 'classify-prompt-branches',
    status: 'running',
    log: { text: '正在建立无分支的基础队列候选\n正在判断提示词分支（第 2/5 项）\n', truncated: false }
  });

  assert.equal(progress.phase, '判断提示词分支');
  assert.equal(progress.done, 2);
  assert.equal(progress.total, 5);
  assert.equal(progress.message, '正在判断提示词分支（第 2/5 项）');
});

test('task progress keeps final queue validation indeterminate instead of inventing a percentage', () => {
  const progress = deriveTaskProgress({
    action: 'classify-prompt-branches',
    status: 'running',
    log: { text: '最终出图队列已建立，正在执行分支匹配一致性校验\n', truncated: false }
  });

  assert.equal(progress.phase, '建立最终队列');
  assert.equal(progress.done, null);
  assert.equal(progress.total, null);
});
