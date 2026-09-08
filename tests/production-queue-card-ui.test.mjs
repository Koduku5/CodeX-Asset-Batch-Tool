import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';

test('queue card shares identity layout, routes long evidence to reader and respects definition permissions', async () => {
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', plugins: [react()],
    root: resolve('.'), resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null } });
  try {
    const { ProductionQueueAssetCard } = await server.ssrLoadModule('/src/ui/features/workbench/production-queue-asset-card.tsx');
    const asset = { key: 'a', draftAssetId: 'a', entityId: 'entity', entityName: '小明', assetName: '小明（校服）', assetId: null,
      category: 'characters', isReuse: false, sourceOrder: 1, candidateIds: ['candidate'], scriptSetting: '长造型描述末段', productionNotes: '保留的制作说明正文',
      occurrences: [{ episodeIndex: 30, text: '第三十集出场原文末段' }], scriptEvidence: [{ text: '身份原文末段' }],
      importance: { level: 'important', reason: '剧情重要性', focus: '衣料关注点', stale: false }, importanceEvidence: [{ text: '重要性原文末段' }] };
    const render = (changes = {}, canEdit = true) => renderToStaticMarkup(createElement(ProductionQueueAssetCard, { asset: { ...asset, ...changes }, canEdit, busy: false, mutate: async () => true, onRead() {} }));
    const html = render();
    assert.ok(html.includes('修改资产名称：小明（校服）'));
    assert.ok(html.includes('aria-label="资产类别"'));
    for (const evidence of ['长造型描述末段', '第三十集出场原文末段', '身份原文末段', '重要性原文末段']) assert.equal(html.includes(evidence), false, 'reader-only evidence is absent from card DOM');
    for (const title of ['主体与设定原文', '出场事实', '造型描述', '重要性与制作关注点']) assert.ok(html.includes(title));
    assert.ok(html.includes('保留的制作说明正文'));
    assert.equal(html.includes('删除'), false, 'relationship actions belong below cards');
    for (const locked of [render({ isReuse: true }), render({}, false), render({ draftAssetId: null }, true)]) {
      assert.equal(locked.includes('修改资产名称：'), false);
      assert.equal(locked.includes('aria-label="资产类别"'), false);
    }
  } finally { await server.close(); }
});
