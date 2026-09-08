import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { frozenProductionFixture } from './fixtures/frozen-production-inputs.mjs';
import { readFrozenProductionInputs } from '../engine/scripts/lib/frozen-production-inputs.mjs';
import { readValidatedPngInfo } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { writeGenerationGalleryReceipt } from '../engine/scripts/lib/image-job/gallery-receipt.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createHash } from 'node:crypto';

test('new built-in queues require external review while an already frozen batch continues', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'frozen-external-review-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const f = await frozenProductionFixture(project);
  const original = await f.freeze('7');
  await f.active(original.runId);
  const registration = { version: 1, source: 'external-workbook', filename: '表.xlsx', sha256: 'a'.repeat(64), registeredAt: '2026-09-08T02:00:00Z', assetCount: 2 };
  await f.json(f.storage.externalAssetRegistration, registration);
  await assert.rejects(f.freeze('8'), /尚未核对锁定/u);
  await assert.rejects(f.build(['--api-prompts-env']), /尚未核对锁定/u);
  assert.equal((await f.finalize(original)).items.length, 2, 'the admitted frozen window still runs');
  await writeProductionContent(project, { version: 1, authority: 'external:test', notes: {}, operations: {}, generations: [],
    lock: { state: 'published', snapshot: { sourceKind: 'external', externalRegistration: registration },
      result: { formalAssetsSha256: createHash('sha256').update(await readFile(f.storage.formalAssets)).digest('hex') } } });
  assert.equal((await f.freeze('8')).snapshot.candidates.length, 2);
});

test('a confirmed built-in run builds and claims its original full production inputs after formal publication; a new run reads new formal', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'frozen-production-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const f = await frozenProductionFixture(project);
  await f.build(['--api-prompts-env']);
  const oldQueueBytes = await readFile(f.storage.imageQueue);
  const old = await f.freeze('1');
  const fixed = await readFrozenProductionInputs({ builtinGenerationRoot: f.storage.builtinGeneration, runId: old.runId });
  assert.deepEqual(fixed.items.map((item) => item.productionNotes), ['旧版黑色校服说明', '旧版白色礼服说明']);
  // Publication does not mutate a queue which has already been confirmed.
  await f.json(f.storage.formalAssets, f.formal(['新版红色校服说明', '新版蓝色礼服说明']));
  assert.deepEqual(await readFile(f.storage.imageQueue), oldQueueBytes);
  await f.active(old.runId);
  const prepared = await f.finalize(old);
  assert.deepEqual(prepared.items.map((item) => item.productionNotes), fixed.items.map((item) => item.productionNotes));
  assert.deepEqual(prepared.items.map((item) => item.assetInputFingerprint), fixed.items.map((item) => item.assetInputFingerprint));
  const claimed = JSON.parse((await f.claim()).stdout);
  assert.equal(claimed.done, false);
  assert.ok(JSON.stringify(claimed).includes('旧版黑色校服说明'));
  assert.ok(!JSON.stringify(claimed).includes('新版红色校服说明'));
  // This fixture closes the local claim without creating an image or pretending
  // to settle a remote request, then changes the durable run to cancelled.
  await rm(f.storage.pipelineLock, { force: true });
  await f.active(old.runId, 'cancelled');
  await assert.rejects(f.claim(), /正式资产已变化/u);
  const next = await f.freeze('2');
  const nextFixed = await readFrozenProductionInputs({ builtinGenerationRoot: f.storage.builtinGeneration, runId: next.runId });
  assert.deepEqual(nextFixed.items.map((item) => item.productionNotes), ['新版红色校服说明', '新版蓝色礼服说明']);
  assert.notEqual(nextFixed.items[0].assetInputFingerprint, fixed.items[0].assetInputFingerprint);
  const reread = await readFrozenProductionInputs({ builtinGenerationRoot: f.storage.builtinGeneration, runId: old.runId });
  assert.deepEqual(reread, fixed);
});

test('an unfinished production publication blocks fresh queue preparation while its prior admitted snapshot still prepares', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'frozen-production-publication-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const f = await frozenProductionFixture(project);
  const old = await f.freeze('5');
  await f.active(old.runId);
  for (const state of ['publishing', 'failed']) {
    await writeProductionContent(project, { version: 1, authority: 'screenplay:test', notes: {}, operations: {},
      generations: [], lock: { state, operationId: 'lock-before-new-batch' } });
    await assert.rejects(f.build(['--api-prompts-env']), /资产表发布尚未完成/u);
    await assert.rejects(f.freeze('6'), /资产表发布尚未完成/u);
    const queue = await f.finalize(old);
    assert.equal(queue.items[0].productionNotes, '旧版黑色校服说明');
  }
  await writeProductionContent(project, { version: 1, authority: 'screenplay:test', notes: {}, operations: {},
    generations: [], lock: { state: 'published', operationId: 'lock-before-new-batch' } });
  assert.equal((await f.freeze('6')).snapshot.candidates.length, 2);
});

test('a changed production input gets a fresh output target without deleting the existing image or its gallery receipt', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'frozen-production-history-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const f = await frozenProductionFixture(project);
  const old = await f.freeze('3');
  const queue = await f.finalize(old);
  const item = queue.items[0];
  const output = join(project, item.outputPath);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, png);
  const receipt = await writeGenerationGalleryReceipt({ skillRoot: project, item,
    outputSnapshot: await readValidatedPngInfo(output), usedPrompt: item.builtinRequest.prompt,
    backend: 'builtin', generationIdentity: '11111111-1111-4111-8111-111111111111' });
  await f.json(f.storage.imageProgress, { version: 3, routingFingerprint: queue.routingFingerprint, items: {
    [item.key]: { status: 'completed', backend: 'builtin', outputPath: item.outputPath,
      inputFingerprint: item.inputFingerprint, assetFingerprint: item.assetFingerprint,
      assetInputFingerprint: item.assetInputFingerprint, builtinPromptFingerprint: item.builtinRequest.promptFingerprint,
      builtinGenerationSession: f.preset.confirmedAt, attempts: 1, attemptLedger: {} }
  } });
  await f.json(f.storage.formalAssets, f.formal(['已核实修改后的校服说明', '旧版白色礼服说明']));
  const next = await f.freeze('4');
  const snapshot = await readFrozenProductionInputs({ builtinGenerationRoot: f.storage.builtinGeneration, runId: next.runId });
  assert.notEqual(snapshot.items[0].outputPath, item.outputPath);
  assert.equal(snapshot.items[1].outputPath, queue.items[1].outputPath);
  assert.notEqual(snapshot.items[0].assetInputFingerprint, item.assetInputFingerprint);
  assert.deepEqual(await readFile(output), png);
  const paths = getImageRevisionPaths(project);
  assert.ok(receipt);
  const receiptBytes = await readFile(join(paths.galleryReceiptRoot, `${receipt.receipt.imageId}.json`));
  assert.ok(receiptBytes.includes(Buffer.from(item.inputFingerprint)));
});
