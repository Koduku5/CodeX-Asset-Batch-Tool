import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { transactionalCommitJson } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { handleAssetIdentityApiRoute } from '../src/server/routes/api/asset-identity-api-route.mjs';
import { buildCurrentFormalWorkbook } from '../engine/scripts/lib/workbook/current-formal-workbook.mjs';
import { validateExternalAssetWorkbookMatrices, FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';

export const explicitMatrices = () => ({ sheets: FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((definition) => ({
  name: definition.sheetName,
  rows: [definition.targetSheetName === '角色' ? [...definition.coreHeaders, '基础形态'] : definition.coreHeaders, ...(definition.targetSheetName === '角色' ? [
    ['CHAR-001', ' 林舟 ', '常服', '青色长衫', '是'],
    ['CHAR-002', '林舟', '铠甲', '银色甲胄', '否']
  ] : [])]
})) });

test('explicit workbook identity retains subject, form, source row and original cells outside formal records', () => {
  const parsed = validateExternalAssetWorkbookMatrices(explicitMatrices());
  assert.equal(parsed.identityRows.length, 2);
  assert.equal(parsed.identityRows[0].subjectName, '林舟');
  assert.equal(parsed.identityRows[0].formName, '常服');
  assert.equal(parsed.identityRows[1].formName, '铠甲');
  assert.equal(parsed.identityRows[0].sheetName, '角色资产');
  assert.equal(parsed.identityRows[0].rowNumber, 2);
  assert.equal(parsed.identityRows[0].originalRow[1], ' 林舟 ');
  assert.equal(Object.hasOwn(parsed.assets['角色'][0], 'subjectName'), false);
});

const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'explicit-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const matrices = explicitMatrices();
  let source = 'a';
  const options = { resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {},
    parseWorkbook: async () => ({ version: 1, source: 'external-workbook', filename: '人物.xlsx',
      registeredAt: '2026-09-06T00:00:00Z', sha256: source.repeat(64),
      ...validateExternalAssetWorkbookMatrices(matrices) }) };
  const service = createExternalAssetRegistrationService(options);
  const upload = (target = service) => target.registerWorkbook({ projectId: 'p', filename: '人物.xlsx', stream: Readable.from(['xlsx']) });
  const storage = screenplayStoragePaths(await realpath(join(root, 'cache/screenplay')));
  return { root, matrices, options, service, upload, storage, replace: () => { source = 'b'; } };
};

test('import, restart and replacement preserve grouped stable styles and chosen base without extending formal records', async (t) => {
  const f = await fixture(t);
  await f.upload();
  const first = await f.service.getIdentity({ projectId: 'p' });
  assert.equal(first.groups.length, 1);
  assert.equal(first.groups[0].styles.length, 2);
  assert.equal(first.groups[0].defaultStyleId, first.groups[0].styles[0].galleryStyleId);
  assert.equal(first.groups[0].defaultSource, 'column');
  const group = first.groups[0];
  const chosen = await f.service.setDefaultStyle({ projectId: 'p', entityId: group.entityId,
    galleryStyleId: group.styles[1].galleryStyleId, expectedRevision: first.revision });
  assert.equal(chosen.groups[0].defaultStyleId, group.styles[1].galleryStyleId);
  await assert.rejects(f.service.setDefaultStyle({ projectId: 'p', entityId: group.entityId,
    galleryStyleId: group.styles[0].galleryStyleId, expectedRevision: first.revision }), { code: 'ASSET_IDENTITY_CONFLICT' });
  f.replace(); f.matrices.sheets[0].rows[1][3] = '修改后的青衫';
  await f.upload();
  const restarted = await createExternalAssetRegistrationService(f.options).getIdentity({ projectId: 'p' });
  assert.deepEqual(restarted.groups, chosen.groups);
  const stored = JSON.parse(await readFile(f.storage.externalAssetIdentity, 'utf8'));
  assert.equal(stored.source.sha256, 'b'.repeat(64));
  assert.equal(stored.rows[0].originalRow[3], '修改后的青衫');
  const gallery = createGalleryService({ resolveProjectRoot: async () => f.root });
  assert.equal((await gallery.getStyle({ projectId: 'p', galleryStyleId: group.styles[0].galleryStyleId })).description, '修改后的青衫');
  const formal = JSON.parse(await readFile(f.storage.formalAssets, 'utf8'));
  assert.equal(JSON.stringify(formal).includes('entityId'), false);
});

test('three-column import groups names containing subject and costume without a review operation', async (t) => {
  const f = await fixture(t);
  f.matrices.sheets = ['角色', '生物', '群演', '场景', '道具'].map((name) => ({ name,
    rows: [['资产ID', '资产名称', '制作说明'], ...(name === '角色' ? [
      ['CHAR-001', '小明（校服）', '蓝白校服，保留人工说明'],
      ['CHAR-002', '小明(礼服)', '黑色礼服，保留人工说明']
    ] : [])] }));
  await f.upload();
  const listing = await f.service.getIdentity({ projectId: 'p' });
  assert.equal(listing.pending.length, 0);
  assert.equal(listing.groups.length, 1);
  assert.equal(listing.groups[0].subjectName, '小明');
  assert.deepEqual(listing.groups[0].styles.map((style) => style.name), ['校服', '礼服']);
  const formal = JSON.parse(await readFile(f.storage.formalAssets, 'utf8'));
  assert.deepEqual(formal.assets.map(({ assetName, productionNotes }) => ({ assetName, productionNotes })), [
    { assetName: '小明（校服）', productionNotes: '蓝白校服，保留人工说明' },
    { assetName: '小明(礼服)', productionNotes: '黑色礼服，保留人工说明' }
  ]);
  const restarted = createExternalAssetRegistrationService(f.options);
  assert.deepEqual(await restarted.getIdentity({ projectId: 'p' }), listing);
  await f.upload(restarted);
  assert.deepEqual((await restarted.getIdentity({ projectId: 'p' })).groups, listing.groups);
});

test('name parsing keeps three required columns and preserves explicit identities when present', () => {
  const standard = (name) => ({ sheets: ['角色', '生物', '群演', '场景', '道具'].map((sheet) => ({ name: sheet,
    rows: [['资产ID', '资产名称', '制作说明'], ...(sheet === '角色' ? [['CHAR-001', name, '人工说明']] : [])] })) });
  const row = validateExternalAssetWorkbookMatrices(standard(' 小明 （ 夏季校服 ） ')).identityRows[0];
  assert.equal(row.subjectName, '小明'); assert.equal(row.formName, '夏季校服'); assert.deepEqual(row.reasons, []);
  const explicit = standard('小明（校服）');
  explicit.sheets[0].rows[0].push('主体', '造型');
  explicit.sheets[0].rows[1].push('小明老师', '工作服');
  const explicitRow = validateExternalAssetWorkbookMatrices(explicit).identityRows[0];
  assert.equal(explicitRow.subjectName, '小明老师'); assert.equal(explicitRow.formName, '工作服');
  for (const name of ['小明（校服)', '小明（ ）', '（校服）']) {
    const malformed = validateExternalAssetWorkbookMatrices(standard(name)).identityRows[0];
    assert.equal(malformed.subjectName, null); assert.equal(malformed.formName, null);
  }
  for (let index = 0; index < 3; index++) {
    const missing = standard('小明（校服）'); missing.sheets[0].rows[1][index] = '';
    assert.throws(() => validateExternalAssetWorkbookMatrices(missing), { code: 'EXTERNAL_ASSET_WORKBOOK_INVALID' });
  }
});

test('real three-column XLSX imports its name identities through the existing upload service', async (t) => {
  const f = await fixture(t);
  const { loadArtifactTool } = await import('../engine/scripts/lib/load_artifact_tool.mjs');
  const { Workbook, SpreadsheetFile } = await loadArtifactTool();
  const workbook = Workbook.create();
  for (const name of ['角色', '生物', '群演', '场景', '道具']) {
    const sheet = workbook.worksheets.add(name);
    sheet.getRange('A1:C1').values = [['资产ID', '资产名称', '制作说明']];
    if (name === '角色') sheet.getRange('A2:C3').values = [
      ['CHAR-001', '小明（校服）', '蓝色校服'], ['CHAR-002', '小明（礼服）', '黑色礼服']
    ];
  }
  const xlsx = await SpreadsheetFile.exportXlsx(workbook);
  const service = createExternalAssetRegistrationService({ resolveProjectRoot: async () => f.root,
    materializeProjectRuntime: async () => {} });
  await service.registerWorkbook({ projectId: 'p', filename: '人物.xlsx', stream: Readable.from([Buffer.from(xlsx.data)]) });
  const view = await service.getIdentity({ projectId: 'p' });
  assert.equal(view.pending.length, 0);
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].subjectName, '小明');
  assert.deepEqual(view.groups[0].styles.map((style) => style.name), ['校服', '礼服']);
});

for (const usageFile of ['series-usage.json', 'asset-identity-usage.json']) {
test(`${usageFile}: upstream semantic default survives actual Excel export and import without renaming a school uniform or asking for a new choice`, async (t) => {
  const source = await fixture(t);
  source.matrices.sheets[0].rows[1][2] = '校服形态';
  source.matrices.sheets[0].rows[2][2] = '礼服形态';
  await source.upload();
  // Exercise both internal evidence sources without an imported ledger.
  await rm(source.storage.externalAssetIdentity);
  await rm(source.storage.externalAssetRegistration);
  await mkdir(join(source.root, 'cache/screenplay/世界观'), { recursive: true });
  await writeFile(source.storage.worldOverview, JSON.stringify({ genre: '校园', content: '林舟日常穿校服，毕业典礼换礼服。' }));
  await writeFile(join(source.root, 'cache/screenplay', usageFile), JSON.stringify({ version: 1,
    sourceFingerprint: 'c'.repeat(64), assets: [
      { assetId: 'CHAR-001', category: 'characters', entityName: '林舟', internalEntityId: 'ENT-1', assetName: '林舟（校服形态）', isDefault: true, decision: 'new', reason: '贯穿日常校园生活' },
      { assetId: 'CHAR-002', category: 'characters', entityName: '林舟', internalEntityId: 'ENT-1', assetName: '林舟（礼服形态）', isDefault: false, decision: 'new', reason: '仅毕业典礼使用' }
    ] }));
  const workbook = await buildCurrentFormalWorkbook({ projectRoot: source.root });
  const destination = await fixture(t);
  const importer = createExternalAssetRegistrationService({ ...destination.options, parseWorkbook: undefined });
  await importer.registerWorkbook({ projectId: 'p', filename: '已确认资产.xlsx', stream: Readable.from([await readFile(workbook.workbookPath)]) });
  const view = await importer.getIdentity({ projectId: 'p' });
  assert.equal(view.groups.length, 1);
  const group = view.groups[0];
  assert.equal(group.styles.find((style) => style.galleryStyleId === group.defaultStyleId).name, '校服形态');
  assert.equal(group.defaultSource, 'column');
  assert.equal(view.pending.length, 0);
  assert.match(group.defaultReason, /贯穿日常校园生活/u);
  await assert.rejects(buildCurrentFormalWorkbook({ projectRoot: source.root, commit: async (operation) => {
    const target = join(source.root, 'cache/screenplay', usageFile);
    const usage = JSON.parse(await readFile(target, 'utf8'));
    usage.assets[0].isDefault = false; usage.assets[1].isDefault = true;
    await writeFile(target, JSON.stringify(usage));
    return operation();
  } }), /基础形态判断.*变化/u);
});
}

test('default follows the upstream semantic decision, never a costume keyword or a first-row guess', async (t) => {
  const f = await fixture(t);
  f.matrices.sheets[0].rows[1][4] = '否';
  f.matrices.sheets[0].rows[2][2] = '校服形态'; f.matrices.sheets[0].rows[2][4] = '是';
  await f.upload();
  let group = (await f.service.getIdentity({ projectId: 'p' })).groups[0];
  assert.equal(group.styles.find((style) => style.galleryStyleId === group.defaultStyleId).name, '校服形态');
  f.matrices.sheets[0].rows[1][4] = '是'; await f.upload();
  group = (await f.service.getIdentity({ projectId: 'p' })).groups[0];
  assert.equal(group.defaultStyleId, null); assert.match(group.defaultReason, /多个基础形态/u);
  for (const row of f.matrices.sheets[0].rows) row.pop();
  await f.upload(); group = (await f.service.getIdentity({ projectId: 'p' })).groups[0];
  assert.equal(group.defaultStyleId, null, 'a name containing 常服 does not replace an upstream judgment');
});

test('a present but null identity ledger is rejected instead of silently creating legacy identities', async (t) => {
  const f = await fixture(t); await f.upload();
  await writeFile(f.storage.externalAssetIdentity, 'null');
  await assert.rejects(f.service.getIdentity({ projectId: 'p' }), { code: 'ASSET_IDENTITY_INVALID' });
  const gallery = createGalleryService({ resolveProjectRoot: async () => f.root });
  await assert.rejects(gallery.listStyles({ projectId: 'p' }), { code: 'ASSET_IDENTITY_INVALID' });
});

test('identity contradictions remain visible and replacement failures roll back all three documents', async (t) => {
  const f = await fixture(t); await f.upload();
  const before = await f.service.getIdentity({ projectId: 'p' });
  const paths = [f.storage.formalAssets, f.storage.externalAssetRegistration, f.storage.externalAssetIdentity];
  const bytes = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
  f.replace(); f.matrices.sheets[0].rows[1][1] = '另一个人';
  const failing = createExternalAssetRegistrationService({ ...f.options,
    transactionalCommit: (root, kind, values, options) => transactionalCommitJson(root, kind, values, {
      ...options, onEvent: (event, { index }) => { if (event === 'target-applied' && index === 2) throw new Error('interrupted'); }
    }) });
  await assert.rejects(f.upload(failing));
  assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, 'utf8'))), bytes);
  assert.deepEqual(await f.service.getIdentity({ projectId: 'p' }), before);
  await f.upload();
  const after = await f.service.getIdentity({ projectId: 'p' });
  assert.equal(after.pending.length, 1);
  assert.equal(after.pending[0].assetId, 'CHAR-001');
  assert.match(after.pending[0].reasons.join(''), /身份/u);
  await f.upload();
  assert.equal((await f.service.getIdentity({ projectId: 'p' })).pending.length, 1, 'retry cannot erase the earlier binding conflict');
});

test('replacement cannot silently rebind an explicit source identity even when names and public IDs are unchanged', async (t) => {
  const f = await fixture(t);
  f.matrices.sheets[0].rows[0].push('主体标识');
  for (const row of f.matrices.sheets[0].rows.slice(1)) row.push('ENT-1');
  await f.upload();
  assert.equal((await f.service.getIdentity({ projectId: 'p' })).pending.length, 0);
  for (const row of f.matrices.sheets[0].rows.slice(1)) row[row.length - 1] = 'ENT-2';
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.upload();
    const view = await f.service.getIdentity({ projectId: 'p' });
    assert.equal(view.pending.length, 2);
    assert.ok(view.pending.every((row) => row.entityId === null && row.reasons.some((reason) => reason.includes('来源身份'))));
  }
  for (const row of f.matrices.sheets[0].rows.slice(1)) row[row.length - 1] = 'ENT-1';
  await f.upload();
  assert.equal((await f.service.getIdentity({ projectId: 'p' })).pending.length, 0);
});

test('actual Excel round trip preserves conflicting source identities instead of confirming same-name subjects', async (t) => {
  const source = await fixture(t);
  source.matrices.sheets[0].rows[0].push('主体标识');
  source.matrices.sheets[0].rows[1].push('ENT-A');
  source.matrices.sheets[0].rows[2].push('ENT-B');
  await source.upload();
  assert.equal((await source.service.getIdentity({ projectId: 'p' })).pending.length, 2);
  await mkdir(join(source.root, 'cache/screenplay/世界观'), { recursive: true });
  await writeFile(source.storage.worldOverview, JSON.stringify({ genre: '古装', content: '两个同名对象的来源身份待确认。' }));
  const workbook = await buildCurrentFormalWorkbook({ projectRoot: source.root });
  const destination = await fixture(t);
  const importer = createExternalAssetRegistrationService({ ...destination.options, parseWorkbook: undefined });
  await importer.registerWorkbook({ projectId: 'p', filename: '待确认.xlsx', stream: Readable.from([await readFile(workbook.workbookPath)]) });
  const after = await importer.getIdentity({ projectId: 'p' });
  assert.equal(after.groups.length, 0);
  assert.equal(after.pending.length, 2);
  assert.deepEqual(after.pending.map((row) => row.subjectSourceId), ['ENT-A', 'ENT-B']);
  assert.ok(after.pending.every((row) => row.reasons.some((reason) => reason.includes('来源身份'))));
});

test('exact explicit names are category isolated and duplicate forms reject import without replacing current data', async (t) => {
  const f = await fixture(t);
  f.matrices.sheets[4].rows = [['资产ID', '道具名称', '视觉描述', '造型'], ['PROP-001', '林舟', '雕像', '常服']];
  f.matrices.sheets[0].rows.push(['CHAR-003', '林 舟', '常服', '另一个明确主体']);
  await f.upload();
  let view = await f.service.getIdentity({ projectId: 'p' });
  assert.equal(view.groups.length, 3);
  assert.equal(new Set(view.groups.map((group) => group.entityId)).size, 3);
  f.matrices.sheets[0].rows.push(['CHAR-004', '林舟', '常服', '重复造型']);
  await assert.rejects(f.upload(), { code: 'EXTERNAL_ASSET_WORKBOOK_INVALID' });
  assert.deepEqual(await f.service.getIdentity({ projectId: 'p' }), view);
  f.matrices.sheets[0].rows.pop();
  f.matrices.sheets[4].rows[0].pop(); f.matrices.sheets[4].rows[1].pop();
  await f.upload(); view = await f.service.getIdentity({ projectId: 'p' });
  assert.equal(view.pending.length, 1);
  assert.ok(view.pending.every((row) => row.entityId === null && row.galleryStyleId === null));
});

test('three-column import rejects the same subject and form even with different IDs and bracket styles', () => {
  const sheets = ['角色', '生物', '群演', '场景', '道具'].map((name) => ({ name,
    rows: [['资产ID', '资产名称', '制作说明'], ...(name === '角色' ? [
      ['CHAR-001', '小明（校服）', '制作说明 A'], ['CHAR-002', '小明(校服)', '制作说明 B']
    ] : [])] }));
  assert.throws(() => validateExternalAssetWorkbookMatrices({ sheets }), (error) =>
    error.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID' && error.errors.some((item) => item.reason.includes('重复造型')));
});

test('Gallery reads the same imported stable styles before and after image registration without duplicating its catalog', async (t) => {
  const f = await fixture(t); await f.upload();
  const view = await f.service.getIdentity({ projectId: 'p' });
  const gallery = createGalleryService({ resolveProjectRoot: async () => f.root });
  const first = (await gallery.listStyles({ projectId: 'p' })).styles;
  assert.deepEqual(first.map((style) => style.galleryStyleId), view.groups[0].styles.map((style) => style.galleryStyleId));
  assert.deepEqual(first[0].currentFormalBinding, { assetId: 'CHAR-001', assetType: 'characters' });
  const free = await gallery.registerStyle({ projectId: 'p', style: { entityId: view.groups[0].entityId,
    assetType: 'characters', name: '自由礼服', description: '礼服' } });
  const catalog = JSON.parse(await readFile(join(f.root, '.ka/state/gallery/styles.json'), 'utf8'));
  assert.deepEqual(catalog.styles.map((style) => style.galleryStyleId), [free.galleryStyleId]);
  f.matrices.sheets[0].rows[1][0] = 'CHAR-005'; await f.upload();
  const renamed = (await gallery.listStyles({ projectId: 'p' })).styles.find((style) => style.galleryStyleId === first[0].galleryStyleId);
  assert.equal(renamed.firstFormalBinding.assetId, 'CHAR-001');
  assert.equal(renamed.currentFormalBinding.assetId, 'CHAR-005');
  assert.deepEqual(renamed.creationSource, first[0].creationSource);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const sourcePath = '输出/资产图/角色/CHAR-005_test.png';
  await mkdir(join(f.root, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(f.root, sourcePath), png);
  const imageId = `img-${createHash('sha256').update('identity-image').digest('hex')}`;
  await gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: 'CHAR-005',
    assetKey: 'characters:CHAR-005', assetType: 'characters', assetName: '林舟（常服）',
    parentImageId: null, sourcePath, originKind: 'generation', backend: 'builtin', status: 'current',
    prompt: '原始提示词', promptSource: 'exact', inputFingerprint: 'c'.repeat(64) } });
  const pictured = (await gallery.listStyles({ projectId: 'p' })).styles;
  assert.equal(pictured.length, 3);
  assert.equal(pictured.find((style) => style.galleryStyleId === renamed.galleryStyleId).images[0].imageId, imageId);
  assert.deepEqual(await readFile(join(f.root, sourcePath)), png);
});

test('actual XLSX parsing and registration retains all original identities through the application service', async (t) => {
  const f = await fixture(t);
  const bytes = await readFile(new URL('./fixtures/external-assets/synthetic-production-schema-415.xlsx', import.meta.url));
  const service = createExternalAssetRegistrationService({ ...f.options, parseWorkbook: undefined });
  await service.registerWorkbook({ projectId: 'p', filename: 'synthetic.xlsx', stream: Readable.from([bytes]) });
  const view = await service.getIdentity({ projectId: 'p' });
  const yuan = view.groups.find((group) => group.subjectName === '袁基');
  assert.ok(yuan.styles.some((style) => style.name === '太仆朝会礼服'));
  assert.ok(yuan.styles.some((style) => style.name === '雨夜便服'));
  const document = JSON.parse(await readFile(f.storage.externalAssetIdentity, 'utf8'));
  assert.equal(document.rows.length, 415);
  assert.equal(document.rows[0].rowNumber, 6);
  assert.equal(document.source.sha256, createHash('sha256').update(bytes).digest('hex'));
});

test('a process interrupted during replacement is recovered before reading the identity and formal pair', async (t) => {
  const f = await fixture(t); await f.upload();
  const before = await f.service.getIdentity({ projectId: 'p' });
  const paths = [f.storage.formalAssets, f.storage.externalAssetRegistration, f.storage.externalAssetIdentity];
  const bytes = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
  f.replace(); f.matrices.sheets[0].rows[1][3] = '中断导入的说明';
  const payload = await f.options.parseWorkbook();
  const input = join(f.root, 'test-import.json'); await writeFile(input, JSON.stringify(payload));
  const child = fileURLToPath(new URL('./support/import-identity-crash-child.mjs', import.meta.url));
  for (const index of [0, 1, 2]) {
    await assert.rejects(promisify(execFile)(process.execPath, [child, f.root, input, String(index)], { windowsHide: true }), { code: 86 });
    assert.deepEqual(await f.service.getIdentity({ projectId: 'p' }), before);
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, 'utf8'))), bytes);
  }
});

test('workbench identity routes expose actual groups, coordinate selection and reject stale or foreign choices', async (t) => {
  const f = await fixture(t); await f.upload();
  let coordinated = 0;
  const services = { ensureReady: async () => {}, projectIndex: { resolveProject: async () => ({ rootPath: f.root }) },
    externalAssetRegistrationService: f.service, taskRunner: { withProjectIdle: async (projectId, operation) => {
      assert.equal(projectId, 'p'); coordinated++; return operation();
    } } };
  const request = async (operation, body) => {
    let result;
    const context = { requireMethod: (req, method) => assert.equal(req.method, method), readJsonBody: async () => body,
      exactRequestKeys: (input, keys) => assert.deepEqual(Object.keys(input).sort(), [...keys].sort()),
      sendJson: (_response, status, data) => { assert.equal(status, 200); result = data; }, serviceHttpError: (error) => error,
      HttpError: class extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } } };
    assert.equal(await handleAssetIdentityApiRoute({ request: { method: operation ? 'PUT' : 'GET' }, response: {},
      pathname: `/api/projects/p/asset-identities${operation ? '/default-style' : ''}`, services, context }), true);
    return result;
  };
  const listing = await request(false);
  const group = listing.groups[0];
  const body = { entityId: group.entityId, galleryStyleId: group.styles[0].galleryStyleId, expectedRevision: listing.revision };
  assert.equal((await request(true, body)).groups[0].defaultStyleId, body.galleryStyleId);
  assert.equal(coordinated, 1);
  await assert.rejects(request(true, body), { code: 'ASSET_IDENTITY_CONFLICT' });
  const latest = await request(false);
  await assert.rejects(request(true, { ...body, entityId: 'entity-other', expectedRevision: latest.revision }), { code: 'ASSET_IDENTITY_INVALID_SELECTION' });
  delete services.taskRunner;
  await assert.rejects(request(true, { ...body, expectedRevision: latest.revision }), { code: 'PROJECT_EXECUTION_UNAVAILABLE' });
});
