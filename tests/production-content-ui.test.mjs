import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';

test('content controls respect server stage, preserve conflicting input, and expose full read-only source text', async () => {
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', plugins: [react()], root: resolve('.'), resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null } });
  try {
    const { ProductionContentEditor, ProductionStageControl } = await server.ssrLoadModule('/src/ui/features/workbench/production-content-editors.tsx');
    const render = (component, props) => renderToStaticMarkup(createElement(component, props));
    const { WorkbenchStageCard } = await server.ssrLoadModule('/src/ui/features/workbench/workbench-stage-card.tsx');
    const stageProps = { index: 4, activeProjectAvailable: true, activePipelineStageId: 'excel',
      activeStageElapsedSeconds: 125, completedElapsedSeconds: 90, interactionDisabled: false,
      onActivate() {}, pipelineActuallyRunning: true };
    for (const state of ['active', 'complete']) {
      const reviewCard = render(WorkbenchStageCard, { ...stageProps, stage: { id: 'excel', label: '核验', state } });
      assert.doesNotMatch(reviewCard, /用时|已运行|lucide-timer/u, 'manual review has no timer, including export and locked states');
    }
    const automaticCard = render(WorkbenchStageCard, { ...stageProps, stage: { id: 'analysis', label: '资产提取与消解', state: 'complete' } });
    assert.match(automaticCard, /用时/u, 'automatic stages retain their duration');
    const status = { state: 'ready', canEdit: false, error: null };
    const readOnly = render(ProductionContentEditor, { title: '制作说明', text: '来源说明首段\n来源完整末段', status, busy: false, onChange() {}, onDiscard() {}, onSave: async () => true });
    assert.ok(readOnly.includes('来源完整末段'));
    assert.equal(readOnly.includes('<textarea'), false);
    assert.equal(readOnly.includes('保存制作说明'), false);
    const conflict = render(ProductionContentEditor, { title: '制作说明', text: '服务器新的正文', status: { ...status, canEdit: true }, busy: false,
      draft: { text: '用户正在写的完整末段', genre: '', baseText: '旧正文', baseGenre: '', acknowledged: false }, onChange() {}, onDiscard() {}, onSave: async () => false });
    assert.ok(conflict.includes('用户正在写的完整末段'));
    assert.ok(conflict.includes('服务器新的正文'));
    assert.ok(conflict.includes('保存的正文已变化'));
    assert.ok(conflict.match(/<button[^>]*disabled=""[^>]*>[\s\S]*?保存制作说明/));
    const production = { phase: 'review', canGenerate: false, canRetry: false, progress: { total: 3, completed: 0, failed: 0 }, blockedReason: '还有身份疑点待处理', error: null };
    const blocked = render(ProductionStageControl, { production, busy: false, hasUnsaved: false, onGenerate() {} });
    assert.ok(blocked.includes('还有身份疑点待处理'));
    assert.ok(blocked.match(/<button[^>]*disabled=""[^>]*>生成世界观及制作说明/));
    const retry = render(ProductionStageControl, { production: { ...production, phase: 'editing', canRetry: true, progress: { total: 3, completed: 2, failed: 1 }, blockedReason: null }, busy: false, hasUnsaved: false, onGenerate() {} });
    assert.ok(retry.includes('重试失败及补充缺失内容'));
    const missing = render(ProductionStageControl, { production: { ...production, phase: 'editing', canGenerate: true, canRetry: false, blockedReason: null }, busy: false, hasUnsaved: false, onGenerate() {} });
    assert.ok(missing.includes('补充缺失制作内容'), 'newly split missing items can be generated without a failure retry');
    assert.equal(retry.includes('生成世界观及制作说明'), false);
    assert.equal(retry.includes('锁定出图队列'), false);
    const lockable = { ...production, phase: 'editing', blockedReason: null, lock: { state: 'idle', canLock: true, blockedReason: null, error: null, operationId: null, result: null } };
    const locking = (extra) => render(ProductionStageControl, { production: lockable, busy: false, hasUnsaved: false, onGenerate() {}, onLock() {}, ...extra });
    assert.match(locking({}), /锁定出图队列并导出资产表/);
    assert.match(locking({ hasUnsaved: true }), /<button[^>]*disabled=""[^>]*>锁定出图队列并导出资产表/);
    assert.match(locking({ production: { ...lockable, lock: { ...lockable.lock, canLock: false, blockedReason: '还有说明未保存' } } }), /还有说明未保存/);
    assert.match(locking({ production: { ...lockable, lock: { ...lockable.lock, state: 'publishing' } } }), /<button[^>]*disabled=""[^>]*>正在锁定并导出资产表/);
  } finally { await server.close(); }
});
