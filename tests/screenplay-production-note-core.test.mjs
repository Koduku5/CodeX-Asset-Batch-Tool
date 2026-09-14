import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readScreenplayAgentPrompt }
  from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { generateProductionNoteForAsset, projectProductionNoteWorkUnits }
  from '../src/server/screenplay-pipeline/production-note-service.mjs';

const formalDocument = () => ({
  version: 2,
  kind: 'formal-assets-current',
  assets: [{
    assetId: 'CHAR-001',
    category: 'characters',
    assetName: '林舟',
    scriptSetting: '',
    identityFacts: [{ statement: '曾为教师，后成为店长', qualification: '不同阶段', evidence: [] }],
    relationships: [{ targetName: '小明', relation: '老师', qualification: '自称', evidence: [] }],
    appearanceCount: 2,
    sourceOrder: 1
  }, {
    assetId: 'PROP-001',
    category: 'props',
    assetName: '铜钥匙',
    scriptSetting: '旧铜材质，齿口有磨损。',
    appearanceCount: 1,
    sourceOrder: 2,
    productionNotes: '已完成的道具说明。'
  }],
  occurrenceFacts: []
});

test('one production-note turn receives only the allowed asset and world fields', async () => {
  const before = formalDocument();
  const invocations = [];
  const saves = [];

  const result = await generateProductionNoteForAsset({
    assetId: 'CHAR-001',
    operationId: 'production-note-char-001',
    genre: '悬疑',
    content: '临海城市被冷雨与旧工业建筑塑造。',
    loadFormalAsset: async () => ({ asset: structuredClone(before.assets[0]) }),
    addProductionNotes: async (request) => {
      saves.push(structuredClone(request));
      return {
        asset: { ...structuredClone(request.expectedAsset), productionNotes: request.productionNotes }
      };
    },
    readPrompt: async () => 'user editable production prompt\n',
    runProductionNoteTurn: async (invocation, control) => {
      invocations.push({ invocation: structuredClone(invocation), control });
      return {
        output: { productionNotes: '  清瘦青年，深色常服形成利落轮廓。  ' },
        toolCalls: []
      };
    }
  });

  assert.equal(invocations.length, 1);
  assert.deepEqual(invocations[0].invocation.input, {
    assetId: 'CHAR-001',
    category: 'characters',
    assetName: '林舟',
    scriptSetting: '',
    genre: '悬疑',
    content: '临海城市被冷雨与旧工业建筑塑造。'
  });
  assert.deepEqual(Object.keys(invocations[0].invocation.input), [
    'assetId', 'category', 'assetName', 'scriptSetting', 'genre', 'content'
  ]);
  assert.equal(invocations[0].invocation.prompt, 'user editable production prompt\n');
  assert.deepEqual(invocations[0].control, { attempt: 1, threadMode: 'initial' });
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0], {
    assetId: 'CHAR-001',
    operationId: 'production-note-char-001',
    expectedAsset: before.assets[0],
    productionNotes: '清瘦青年，深色常服形成利落轮廓。'
  });
  assert.deepEqual(before, formalDocument());
  assert.deepEqual(result, {
    status: 'completed',
    asset: { ...before.assets[0], productionNotes: '清瘦青年，深色常服形成利落轮廓。' }
  });
});

test('each failed attempt starts a new turn with the latest editable prompt', async () => {
  const prompts = [];
  const controls = [];
  let promptRevision = 0;
  let saves = 0;

  const result = await generateProductionNoteForAsset({
    assetId: 'CHAR-001',
    operationId: 'production-note-live-retries',
    genre: '悬疑',
    content: '冷雨中的临海城市。',
    loadFormalAsset: async () => ({ asset: formalDocument().assets[0] }),
    addProductionNotes: async (request) => {
      saves += 1;
      return { asset: { ...request.expectedAsset, productionNotes: request.productionNotes } };
    },
    readPrompt: async () => `editable prompt revision ${++promptRevision}\n`,
    runProductionNoteTurn: async (invocation, control) => {
      prompts.push(invocation.prompt);
      controls.push(control);
      if (controls.length === 1) {
        return {
          output: { productionNotes: '不能带多余字段', assetId: 'CHAR-001' },
          toolCalls: []
        };
      }
      if (controls.length === 2) throw new Error('controlled transport failure');
      return { output: { productionNotes: '第三次独立 turn 成功。' }, toolCalls: [] };
    }
  });

  assert.deepEqual(prompts, [
    'editable prompt revision 1\n',
    'editable prompt revision 2\n',
    'editable prompt revision 3\n'
  ]);
  assert.deepEqual(controls, [{
    attempt: 1, threadMode: 'initial'
  }, {
    attempt: 2, threadMode: 'new_thread'
  }, {
    attempt: 3, threadMode: 'new_thread'
  }]);
  assert.equal(saves, 1);
  assert.equal(result.asset.productionNotes, '第三次独立 turn 成功。');
});

test('an asset with valid production notes is a completed projection and is not dispatched again', async () => {
  const document = formalDocument();
  let adapterCalls = 0;

  const result = await generateProductionNoteForAsset({
    assetId: 'PROP-001',
    operationId: 'production-note-already-complete',
    genre: '悬疑',
    content: '冷雨中的临海城市。',
    loadFormalAsset: async () => ({ asset: document.assets[1] }),
    addProductionNotes: async () => {
      adapterCalls += 1;
      throw new Error('completed asset must not be saved');
    },
    readPrompt: async () => {
      adapterCalls += 1;
      throw new Error('completed asset must not read a prompt');
    },
    runProductionNoteTurn: async () => {
      adapterCalls += 1;
      throw new Error('completed asset must not dispatch a turn');
    }
  });

  assert.equal(adapterCalls, 0);
  assert.deepEqual(result, {
    status: 'already_completed',
    asset: document.assets[1]
  });
});

test('the save adapter may only add productionNotes to the targeted current record', async () => {
  const before = formalDocument();
  await assert.rejects(generateProductionNoteForAsset({
    assetId: 'CHAR-001',
    operationId: 'production-note-save-integrity',
    genre: '悬疑',
    content: '冷雨中的临海城市。',
    loadFormalAsset: async () => ({ asset: before.assets[0] }),
    addProductionNotes: async (request) => ({
      asset: {
        ...request.expectedAsset,
        assetName: '被错误改写的目标资产',
        productionNotes: request.productionNotes
      }
    }),
    readPrompt: async () => 'editable prompt\n',
    runProductionNoteTurn: async () => ({
      output: { productionNotes: '目标资产的新制作说明。' },
      toolCalls: []
    })
  }), { code: 'PRODUCTION_NOTE_FORMAL_ASSETS_CHANGED' });

  assert.deepEqual(before, formalDocument());
});

test('two asset-scoped completions can merge concurrently without losing either note', async () => {
  const current = formalDocument();
  delete current.assets[1].productionNotes;
  const waiting = [];
  let bothArrived;
  const arrived = new Promise((resolve) => { bothArrived = resolve; });
  const loadFormalAsset = async (assetId) => ({
    asset: structuredClone(current.assets.find((asset) => asset.assetId === assetId))
  });
  const addProductionNotes = async (request) => {
    waiting.push(request);
    if (waiting.length === 2) bothArrived();
    await arrived;
    const target = current.assets.find((asset) => asset.assetId === request.assetId);
    assert.deepEqual(target, request.expectedAsset);
    target.productionNotes = request.productionNotes;
    return { asset: structuredClone(target) };
  };
  const generate = (assetId, productionNotes) => generateProductionNoteForAsset({
    assetId,
    operationId: `production-note-concurrent-${assetId}`,
    genre: '悬疑',
    content: '冷雨中的临海城市。',
    loadFormalAsset,
    addProductionNotes,
    readPrompt: async () => 'editable prompt\n',
    runProductionNoteTurn: async () => ({ output: { productionNotes }, toolCalls: [] })
  });

  const results = await Promise.all([
    generate('CHAR-001', '并发生成的角色制作说明。'),
    generate('PROP-001', '并发生成的道具制作说明。')
  ]);

  assert.deepEqual(results.map(({ status }) => status), ['completed', 'completed']);
  assert.deepEqual(current.assets.map(({ productionNotes }) => productionNotes), [
    '并发生成的角色制作说明。',
    '并发生成的道具制作说明。'
  ]);
});

test('the production-note prompt reader returns the current editable file verbatim', async (context) => {
  const sharedAssetsRoot = await mkdtemp(join(tmpdir(), 'ka-production-prompt-'));
  context.after(() => rm(sharedAssetsRoot, { recursive: true, force: true }));
  const promptPath = join(sharedAssetsRoot, '剧本资产分析', '制作说明.md');
  await mkdir(join(sharedAssetsRoot, '剧本资产分析'), { recursive: true });
  await writeFile(promptPath, 'first production prompt\n', 'utf8');

  assert.equal(await readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'production_note'
  }), 'first production prompt\n');

  await writeFile(promptPath, 'second production prompt with new content\n', 'utf8');
  assert.equal(await readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'production_note'
  }), 'second production prompt with new content\n');
});

test('production-note work units are an internal pending-field projection, not a second queue', () => {
  const internal = formalDocument();
  assert.deepEqual(projectProductionNoteWorkUnits({
    route: 'internal_screenplay',
    assets: internal.assets
  }), [{ kind: 'production_note', assetId: 'CHAR-001' }]);

  const external = formalDocument();
  external.assets[0].productionNotes = '外部导入时已经校验为非空。';
  assert.deepEqual(projectProductionNoteWorkUnits({
    route: 'external_excel',
    assets: external.assets
  }), []);
  delete external.assets[0].productionNotes;
  assert.throws(() => projectProductionNoteWorkUnits({
    route: 'external_excel',
    assets: external.assets
  }), { code: 'PRODUCTION_NOTE_EXTERNAL_ASSET_INVALID' });
});
