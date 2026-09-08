import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';
import { IMPORTANCE_HEADERS, emptyImportance } from '../engine/scripts/lib/asset-importance.mjs';
import { allocateFormalAssetPublication } from '../src/server/screenplay-pipeline/asset-seal-projection.mjs';
import { projectApprovedAssetIdentities } from '../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  buildCurrentFormalWorkbook,
  reconcileCurrentFormalWorkbookCompletion
} from '../engine/scripts/lib/workbook/current-formal-workbook.mjs';

const writeJson = (target, value) => writeFile(
  target,
  `${JSON.stringify(value, null, 2)}\n`,
  'utf8'
);

const makeProject = async (context, assets) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-current-formal-workbook-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const cacheRoot = path.join(projectRoot, 'cache', 'screenplay');
  await mkdir(path.join(cacheRoot, '世界观'), { recursive: true });
  await Promise.all([
    writeJson(
      path.join(cacheRoot, '正式资产.json'),
      createCurrentFormalAssetsDocument(assets)
    ),
    writeJson(path.join(cacheRoot, '世界观', '总览.json'), {
      genre: '末日求生奇幻',
      content: '白天相对安全，黑夜由怪物支配。'
    })
  ]);
  return projectRoot;
};

test('season numbering stays aligned through formal publication, Excel and the prepared queue', async (t) => {
  const plan = Array.from({ length: 50 }, (_, offset) => ({
    draftAssetId: `draft-${offset}`, candidateIds: [`candidate-${offset}`], category: 'characters',
    assetName: offset === 49 ? '小明（校服）' : `本季角色${offset + 1}`,
    firstEpisodeIndex: offset === 49 ? 30 : 1, sourceSeasonNumber: offset === 49 ? 1 : 2,
    sourceOrder: offset + 1, appearanceCount: 1, scriptSetting: '剧本设定', occurrenceFacts: []
  }));
  const assets = projectApprovedAssetIdentities(allocateFormalAssetPublication(plan))
    .map((asset) => ({ ...asset, productionNotes: `制作说明：${asset.assetName}` }));
  const root = await makeProject(t, assets);
  const { workbookPath } = await buildCurrentFormalWorkbook({ projectRoot: root });
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(workbookPath));
  assert.deepEqual(workbook.worksheets.getItem('角色').getRange('A2:A51').values.flat(), assets.map((asset) => asset.assetId));
  const configRoot = path.join(root, 'assets/图片生成');
  await mkdir(configRoot, { recursive: true });
  for (const name of ['出图路由.json', '内置imagegen字段.json']) {
    await copyFile(new URL(`../engine/assets/图片生成/${name}`, import.meta.url), path.join(configRoot, name));
  }
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../engine/scripts/pipeline/build_image_queue.mjs', import.meta.url)), root, '--api-prompts-env'], {
    windowsHide: true, env: { ...process.env, KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify({
      角色: '角色模板', 生物: '生物模板', 群演: '群演模板', 场景: '场景模板', 道具: '道具模板'
    })).toString('base64') }
  });
  const queue = JSON.parse(await readFile(screenplayStoragePaths(path.join(root, 'cache/screenplay')).imageQueue, 'utf8'));
  assert.deepEqual(queue.items.map((item) => item.assetId), assets.map((asset) => asset.assetId));
  assert.equal(queue.items[49].assetId, 'CHAR-050-EP30-S01');
});

test('Excel appends narrative information without changing the four production columns', async (context) => {
  const root = await makeProject(context, [{ assetId: 'PROP-001-EP1', category: 'props', assetName: '铁钥匙',
    scriptSetting: '铁钥匙打开门锁。', appearanceCount: 1, sourceOrder: 1, productionNotes: '铁制钥匙。',
    importance: { ...emptyImportance(), status: 'assessed', level: 'core', reason: '打开牢门完成营救。', evidenceLocations: ['第 2 集第 3 场'] } },
    { assetId: 'PROP-002-EP1', category: 'props', assetName: '背景扫帚', scriptSetting: '墙边闲置扫帚。',
      appearanceCount: 3, sourceOrder: 2, productionNotes: '竹扫帚。',
      importance: { ...emptyImportance(), status: 'assessed', level: 'minor', reason: '仅作背景陈设。' } }]);
  const first = await buildCurrentFormalWorkbook({ projectRoot: root });
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const book = await SpreadsheetFile.importXlsx(await FileBlob.load(first.workbookPath));
  assert.deepEqual(book.worksheets.getItem('道具').getRange('E1:I3').values, [IMPORTANCE_HEADERS,
    ['核心', '已评估', '打开牢门完成营救。', null, '第 2 集第 3 场'],
    ['次要', '已评估', '仅作背景陈设。', null, null]]);
});

test('final workbook keeps verbatim script settings in four-column asset sheets without occurrence facts', async (context) => {
  const projectRoot = await makeProject(context, [
    {
      assetId: 'CHAR-001-EP1', category: 'characters', assetName: '陆沉',
      scriptSetting: '', appearanceCount: 3, sourceOrder: 1,
      productionNotes: '黑色短发，穿深灰分层保暖服。'
    },
    {
      assetId: 'SCENE-001-EP1', category: 'scenes', assetName: '女仆咖啡厅',
      scriptSetting: '粉红色木屋，门口悬挂霓虹灯牌。', appearanceCount: 3, sourceOrder: 2,
      productionNotes: '冻土荒原中的粉红色木屋式女仆咖啡厅。'
    }
  ]);

  const result = await buildCurrentFormalWorkbook({ projectRoot });

  assert.equal(result.assetCount, 2);
  assert.equal(result.workbookPath, path.join(projectRoot, '输出', '剧本资产制表.xlsx'));
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(result.workbookPath));
  assert.deepEqual(
    workbook.worksheets.items.map(({ name }) => name),
    ['剧本解析', '角色', '生物', '群演', '场景', '道具']
  );
  assert.deepEqual(
    workbook.worksheets.getItem('角色').getRange('A1:D2').values,
    [
      ['资产ID', '资产名称', '制作说明', '剧本设定'],
      ['CHAR-001-EP1', '陆沉', '黑色短发，穿深灰分层保暖服。', '无明确设定']
    ]
  );
  assert.deepEqual(
    workbook.worksheets.getItem('场景').getRange('A1:D2').values,
    [
      ['资产ID', '资产名称', '制作说明', '剧本设定'],
      ['SCENE-001-EP1', '女仆咖啡厅', '冻土荒原中的粉红色木屋式女仆咖啡厅。', '粉红色木屋，门口悬挂霓虹灯牌。']
    ]
  );
  assert.equal(workbook.worksheets.items.some(({ name }) => name === '出场事实'), false);
  assert.deepEqual(
    workbook.worksheets.getItem('剧本解析').getRange('A1:B3').values,
    [['解析项', '内容'], ['题材', '末日求生奇幻'], ['世界观总览', '白天相对安全，黑夜由怪物支配。']]
  );
  const serialized = JSON.stringify(
    workbook.worksheets.items.map((sheet) => sheet.getUsedRange(true)?.values ?? [])
  );
  for (const forbidden of ['candidateIds', 'quote', 'publicationId', 'assetsSha256']) {
    assert.doesNotMatch(serialized, new RegExp(forbidden, 'u'));
  }
});

test('final workbook refuses incomplete production notes without creating an output', async (context) => {
  const projectRoot = await makeProject(context, [{
    assetId: 'PROP-001', category: 'props', assetName: '铸铁手斧',
    scriptSetting: '深灰金属斧头。', appearanceCount: 1, sourceOrder: 1
  }]);
  const workbookPath = path.join(projectRoot, '输出', '剧本资产制表.xlsx');

  await assert.rejects(
    buildCurrentFormalWorkbook({ projectRoot }),
    /制作说明/u
  );
  await assert.rejects(access(workbookPath), { code: 'ENOENT' });
});

test('rebuilding final workbook keeps the four-column contract and backs up the old file', async (context) => {
  const projectRoot = await makeProject(context, [{
    assetId: 'CHAR-001', category: 'characters', assetName: '陆沉',
    scriptSetting: '', appearanceCount: 3, sourceOrder: 1,
    productionNotes: '黑色短发，穿深灰分层保暖服。'
  }]);
  const first = await buildCurrentFormalWorkbook({ projectRoot });
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();

  const rebuilt = await buildCurrentFormalWorkbook({
    projectRoot,
    expectedCompletion: {
      assetCount: first.assetCount,
      formalAssetsSha256: first.formalAssetsSha256,
      worldOverviewSha256: first.worldOverviewSha256,
      workbookSha256: first.workbookSha256
    }
  });

  assert.ok(rebuilt.backupPath);
  await access(rebuilt.backupPath);
  const delivered = await SpreadsheetFile.importXlsx(await FileBlob.load(rebuilt.workbookPath));
  assert.deepEqual(delivered.worksheets.getItem('角色').getRange('A1:D1').values[0], [
    '资产ID', '资产名称', '制作说明', '剧本设定'
  ]);
});

test('completed-run workbook repair refuses changed formal sources', async (context) => {
  const original = [{
    assetId: 'CHAR-001', category: 'characters', assetName: '陆沉',
    scriptSetting: '', appearanceCount: 3, sourceOrder: 1,
    productionNotes: '黑色短发，穿深灰分层保暖服。'
  }];
  const projectRoot = await makeProject(context, original);
  const first = await buildCurrentFormalWorkbook({ projectRoot });
  await writeJson(
    path.join(projectRoot, 'cache', 'screenplay', '正式资产.json'),
    createCurrentFormalAssetsDocument([{ ...original[0], assetName: '被篡改的名称' }])
  );

  await assert.rejects(buildCurrentFormalWorkbook({
    projectRoot,
    expectedCompletion: {
      assetCount: first.assetCount,
      formalAssetsSha256: first.formalAssetsSha256,
      worldOverviewSha256: first.worldOverviewSha256,
      workbookSha256: first.workbookSha256
    }
  }), /正式资产或世界观发生变化/u);
});

test('final workbook exposes durable committed evidence after its commit response is lost', async (context) => {
  const projectRoot = await makeProject(context, [{
    assetId: 'CHAR-001', category: 'characters', assetName: '陆沉',
    scriptSetting: '', appearanceCount: 3, sourceOrder: 1,
    productionNotes: '黑色短发，穿深灰分层保暖服。'
  }]);
  let expectedCompletion = null;

  await assert.rejects(buildCurrentFormalWorkbook({
    projectRoot,
    commit: async (operation, completion) => {
      expectedCompletion = structuredClone(completion);
      await operation();
    },
    deliveryMaybeFault: async (stage) => {
      if (stage === 'after_workbook_delivery_commit') {
        throw Object.assign(new Error('delivery response lost after commit'), {
          code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
        });
      }
    }
  }), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });

  assert.notEqual(expectedCompletion, null);
  assert.equal(await reconcileCurrentFormalWorkbookCompletion({
    projectRoot,
    completion: expectedCompletion
  }), 'committed');
});
