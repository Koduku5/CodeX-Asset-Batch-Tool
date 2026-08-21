import assert from 'node:assert/strict';
import test from 'node:test';

import {
  builtinGenerationRunProgress,
  deriveTaskProgress,
  taskForBuiltinGenerationRun,
  builtinGenerationRunMessage,
  taskProgressForBuiltinGenerationRun
} from '../src/ui/services/task-progress.mjs';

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

test('branch queue preparation publishes a visible zero baseline before the first response', () => {
  const progress = deriveTaskProgress({
    action: 'classify-prompt-branches',
    status: 'running',
    log: { text: '提示词分支判断准备完成（0/107）', truncated: false }
  });

  assert.equal(progress.phase, '判断提示词分支');
  assert.equal(progress.done, 0);
  assert.equal(progress.total, 107);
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

test('supervisor progress remains visible without a legacy active task', () => {
  const task = taskForBuiltinGenerationRun({
    phase: 'preparing', message: '正在准备提示词分支判断', counts: {}
  });
  const progress = deriveTaskProgress(task);
  assert.equal(progress.action, 'builtin-generation');
  assert.equal(progress.isActive, true);
  assert.equal(progress.total, null);
});

test('opening generation before supervisor status loads keeps the fallback task progress', () => {
  const activeTask = {
    action: 'classify-prompt-branches',
    status: 'running',
    log: { text: '正在判断提示词分支（第 2/5 项）' }
  };
  const display = taskProgressForBuiltinGenerationRun(null, activeTask);
  assert.equal(display.task, activeTask);
  assert.equal(display.progress.done, 2);
  assert.equal(display.progress.total, 5);
});

test('opening generation with no supervisor status and no task does not throw', () => {
  const display = taskProgressForBuiltinGenerationRun(null, null);
  assert.equal(display.task, null);
  assert.equal(display.progress.done, null);
  assert.equal(display.progress.total, null);
});

test('idle supervisor status keeps ordinary task progress instead of dereferencing null run progress', () => {
  const activeTask = {
    action: 'build-builtin-queue',
    status: 'queued',
    log: { text: '' }
  };
  const display = taskProgressForBuiltinGenerationRun({ phase: 'idle' }, activeTask);
  assert.equal(display.task, activeTask);
  assert.equal(display.progress.status, 'queued');
  assert.equal(display.progress.done, null);
});

test('supervisor generation progress uses settled queue items', () => {
  const run = {
    phase: 'generating', message: 'Codex 内置 ImageGen 正在处理队列',
    counts: { selected: 10, completed: 3, failed: 1 }
  };
  const task = taskForBuiltinGenerationRun(run);
  assert.doesNotMatch(task.log.text, /4\/10/u, 'UI must not parse progress back from display text');
  const { progress } = taskProgressForBuiltinGenerationRun(run);
  assert.equal(progress.done, 4);
  assert.equal(progress.total, 10);
});

test('supervisor progress is only determinate after queue work can settle', () => {
  const dispatching = builtinGenerationRunProgress({
    phase: 'dispatching', counts: { selected: 10, completed: 0, failed: 0 }
  });
  assert.equal(dispatching.active, true);
  assert.equal(dispatching.total, null);

  const completed = builtinGenerationRunProgress({
    phase: 'completed', counts: { selected: 10, completed: 9, failed: 1 }
  });
  assert.equal(completed.active, false);
  assert.equal(completed.done, 10);
  assert.equal(completed.total, 10);
});

test('recovering status exposes its bounded retry cause without changing queue counts', () => {
  const run = {
    phase: 'recovering',
    message: '连接或会话暂时中断，系统正在自动恢复',
    retry: { lastError: 'Codex 会话未在接管窗口内领取任务' },
    counts: { selected: 10, completed: 3, failed: 0 }
  };
  assert.match(builtinGenerationRunMessage(run), /Codex 会话未在接管窗口内领取任务/u);
  const { progress } = taskProgressForBuiltinGenerationRun(run);
  assert.equal(progress.done, 3);
  assert.equal(progress.total, 10);
});

test('live classification detail takes precedence over supervisor summary', () => {
  const activeTask = { action: 'classify-prompt-branches', status: 'running', log: { text: '正在判断提示词分支（第 2/5 项）' } };
  assert.equal(taskForBuiltinGenerationRun({ phase: 'classifying' }, activeTask), activeTask);
});
