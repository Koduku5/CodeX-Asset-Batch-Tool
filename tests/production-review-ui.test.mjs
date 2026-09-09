import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';

const fixture = () => {
  const evidence = (episodeIndex, text) => ({ episodeIndex, sceneIndex: 1, text });
  const asset = (key, assetName, isReuse = false) => ({ key, draftAssetId: key, assetId: null,
    entityId: key, entityName: assetName, assetName, category: 'characters', sourceOrder: 1, isReuse,
    scriptSetting: `${assetName}原文设定`, productionNotes: `${assetName}完整制作说明末段`,
    occurrences: [evidence(1, `${assetName}第一次出场`), evidence(30, `${assetName}第三十集再出场`)],
    scriptEvidence: [evidence(1, `${assetName}身份原文`)], importance: { level: 'important', status: 'assessed', reason: `${assetName}剧情原因`, focus: '伤疤位置', stale: false },
    importanceEvidence: [evidence(30, `${assetName}剧情支撑末段`)], evidenceUnavailableReason: null, candidateIds: [`candidate-${key}`] });
  const assets = [asset('ming', '小明'), asset('hat', '黑帽子', true), asset('unrelated', '无关同名角色')];
  return { assets, review: { canEdit: true, sourceRevision: { revisionId: 'saved', draftHash: 'hash' }, canUndo: true, entityTargets: [],
    cases: [{ caseId: 'real-comparison', draftAssetIds: ['ming', 'hat'], conflictTypes: ['identity'],
      sides: assets.slice(0, 2).map((item) => ({ ...item })), comparisonUnavailableReason: null }] } };
};

test('review UI renders saved opposing evidence completely without guessing another name match', async () => {
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', plugins: [react()],
    root: resolve('.'), resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null } });
  try {
    const { ProductionReviewPanel, reviewCaseActions } = await server.ssrLoadModule('/src/ui/features/workbench/production-review-panel.tsx');
    const { assets, review } = fixture();
    const render = (value) => renderToStaticMarkup(createElement(ProductionReviewPanel, { ...value, busy: false,
      mutate: async () => true, onEdit() {}, onQueue() {} }));
    const html = render({ assets, review });
    for (const name of ['小明', '黑帽子']) for (const suffix of ['第一次出场', '第三十集再出场']) {
      assert.equal(html.includes(`${name}${suffix}`), false, 'long evidence belongs in the reader, not the comparison cards');
    }
    for (const hidden of ['完整制作说明末段', '剧情支撑末段', '剧情原因', '伤疤位置', '复用 · 生产资料只读']) assert.equal(html.includes(hidden), false, `identity review excludes ${hidden}`);
    assert.ok(html.includes('原记录未保存具体疑点说明'));
    for (const redundant of ['身份待核对', '身份待确认', '造型待确认']) assert.equal(html.includes(redundant), false);
    assert.equal(html.includes('主体：'), false);
    assert.equal(html.includes('无关同名角色'), false, 'only backend sides enter the comparison');
    assert.equal(html.includes('锁定出图队列'), false);
    assert.equal(html.includes('生成世界观'), false);
    assert.ok(html.includes('剩余 1 组'));
    assert.equal(html.includes('选择审核疑点'), false);
    assert.equal(html.includes('上一组'), false);
    assert.equal(html.includes('下一组'), false);
    const multiple = structuredClone(review);
    multiple.cases.push({ ...multiple.cases[0], caseId: 'second-case' });
    const multipleHtml = render({ assets, review: multiple });
    assert.ok(multipleHtml.includes('第 1 组 / 共 2 组'));
    assert.ok(multipleHtml.includes('搜索待核对对象'));
    assert.ok(multipleHtml.includes('aria-label="小明 与 黑帽子"'));
    assert.equal(multipleHtml.includes('下一组'), false);
    for (const label of ['将小明保留为独立实体', '将小明归入黑帽子', '将小明与黑帽子合并']) assert.equal((html.match(new RegExp(label, 'g')) ?? []).length, 1);
    assert.equal(html.includes('处理这组关系'), false);
    assert.ok(html.includes('正在处理：小明'));
    assert.ok(html.includes('对照对象：黑帽子'));
    assert.equal(html.includes('对照 1'), false);
    assert.equal(html.includes('对照 2'), false);
    assert.equal((html.match(/aria-label="删除「小明」"/g) ?? []).length, 1, 'delete names the current editable subject');
    assert.ok(html.indexOf('删除「小明」') > html.indexOf('<footer'), 'delete belongs to the unified action area');
    assert.equal(render({ assets, review: { ...review, canEdit: false } }).includes('删除「'), false);
    assert.deepEqual(reviewCaseActions(review, review.cases[0], assets).independent, { type: 'keep_independent', draftAssetIds: ['ming'] }, 'independence never changes the comparison asset');
    assert.deepEqual(reviewCaseActions(review, review.cases[0], assets).assign, { type: 'assign_entity', draftAssetId: 'ming', targetDraftAssetId: 'hat' });
    assert.equal(html.includes('修正关系'), false, 'comparison sides are read-only');
    assert.equal(html.includes('确认“'), false, 'a case is resolved as a relationship, not a vague single-side confirmation');
    const { IdentityReviewSide } = await server.ssrLoadModule('/src/ui/features/workbench/identity-review-side.tsx');
    const side = { ...review.cases[0].sides[0], observedName: '小明', identityEvidence: [{ text: '黑帽男子摘帽，说我就是小明。', episodeIndex: 30 }],
      aliases: [{ name: '黑帽男子', evidence: [{ text: '他们叫他黑帽男子。', episodeIndex: 3 }] }, { name: '无依据别名', evidence: [] }] };
    const focused = renderToStaticMarkup(createElement(IdentityReviewSide, { side }));
    assert.ok(focused.includes('黑帽男子摘帽，说我就是小明。'));
    assert.ok(focused.includes('他们叫他黑帽男子。'));
    assert.equal(focused.includes('无依据别名'), false);
    assert.ok(focused.includes('全部集数 · 2 条'));
    assert.ok(focused.includes('第 30 集 · 1 条'));
    assert.equal(focused.includes('<details open'), false, 'evidence and appearance start collapsed');
    const { AssetDetails } = await server.ssrLoadModule('/src/ui/features/workbench/production-workbench-evidence.tsx');
    const full = renderToStaticMarkup(createElement(AssetDetails, { asset: assets[0] }));
    assert.ok(full.includes('完整制作说明末段'));
    assert.ok(full.includes('剧情支撑末段'));

    const historical = structuredClone(review);
    historical.cases[0].draftAssetIds = ['ming'];
    historical.cases[0].sides[1].draftAssetId = null;
    historical.cases[0].sides[1].entityId = 'historical-entity';
    historical.entityTargets = [{ key: 'history', entityId: 'historical-entity', category: 'characters', draftAssetIds: [], visuals: [] }];
    const allowed = reviewCaseActions(historical, historical.cases[0], assets);
    assert.deepEqual(allowed.independent, { type: 'keep_independent', draftAssetIds: ['ming'] }, 'only current-season subject changes against history');
    assert.equal(allowed.pairEditable, false, 'history cannot be detached or merged as two editable local rows');
    assert.deepEqual(allowed.assign, { type: 'assign_entity', draftAssetId: 'ming', entityId: 'historical-entity' });
    historical.entityTargets = [];
    assert.equal(reviewCaseActions(historical, historical.cases[0], assets).assign, null, 'an unknown historical entity is not a writable target');

    const single = structuredClone(review);
    single.cases[0].sides = [single.cases[0].sides[0]];
    single.cases[0].draftAssetIds = ['ming'];
    single.cases[0].comparisonUnavailableReason = '缺少已保存对照，请明确选择。';
    const missingHtml = render({ assets, review: single });
    assert.deepEqual(reviewCaseActions(single, single.cases[0], assets).independent,
      { type: 'keep_independent', draftAssetIds: ['ming'] }, 'an explicit independent decision does not invent a comparison');
    const categoryReview = structuredClone(single);
    categoryReview.cases[0].conflictTypes = ['category'];
    assert.ok(render({ assets, review: categoryReview }).includes('确认类别为角色'));
    assert.ok(missingHtml.includes('缺少已保存对照，请明确选择。'));
    assert.ok(missingHtml.includes('选择对照条目'));
    assert.ok(missingHtml.includes('保存对照'));
    assert.equal(missingHtml.includes('黑帽子第三十集再出场'), false);
    const button = missingHtml.match(/<button[^>]+disabled=""[^>]*>[\s\S]*?将小明与对照条目合并/)?.[0];
    assert.ok(button, 'case processing is unavailable until a real counterpart is saved');
  } finally { await server.close(); }
});
