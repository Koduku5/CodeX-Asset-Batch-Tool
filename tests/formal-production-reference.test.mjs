import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { buildImageQueueItems } from '../engine/scripts/lib/image_queue_item_builder.mjs';
import { formalProductionFingerprint, formalReferenceInstruction } from '../engine/scripts/lib/formal-production-reference.mjs';
import { makeBuiltinPromptSpec, sha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { COMPILED_LEGACY_PROMPT_DEFINITION } from '../engine/scripts/lib/pipeline-runtime/prompt-context.mjs';
import { makeApiRouteFingerprints } from '../engine/scripts/lib/image_queue_prompt_builder.mjs';
import { reviewedFormalReference } from '../src/server/gallery/modern-formal-identity.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const run = promisify(execFile);
const writeJson = async (target, data) => { await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, JSON.stringify(data)); };

test('reviewed new visual only resolves a unique default of its confirmed historical entity', () => {
  const identity = { decision: 'new', entityId: 'confirmed-person' };
  const visual = { entityId: identity.entityId, visualId: 'base-visual',
    defaultAssessment: { status: 'default', reason: '已确认的基础形态', evidenceIds: [], source: 'manual' } };
  assert.deepEqual(reviewedFormalReference(identity, { visuals: [visual] }), { referenceVisualId: 'base-visual', referenceUnresolved: false });
  for (const visuals of [[], [{ ...visual, entityId: 'same-name-other-person' }],
    [{ ...visual, defaultAssessment: { ...visual.defaultAssessment, status: 'non_default' } }],
    [{ ...visual, retired: true }], [visual, { ...visual, visualId: 'other-default' }]]) {
    assert.deepEqual(reviewedFormalReference(identity, { visuals }), { referenceVisualId: null, referenceUnresolved: true });
  }
  assert.deepEqual(reviewedFormalReference(identity, { visuals: [{ entityId: identity.entityId,
    visualId: 'old-boolean-only', isDefault: true }] }), { referenceVisualId: null, referenceUnresolved: true });
  assert.deepEqual(reviewedFormalReference({ decision: 'reuse', entityId: identity.entityId }, { visuals: [visual] }), {});
  assert.deepEqual(reviewedFormalReference({ decision: 'new', entityId: '' }, { visuals: [visual] }), {});
});

const setup = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'formal-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const asset = { assetId: 'CHAR-001-EP3-S02', assetName: '小明（礼服）', productionNotes: '同一人物，黑色礼服' };
  const reference = { visualId: `visual-${'a'.repeat(64)}`, imageId: `img-${'b'.repeat(64)}`,
    path: `cache/内置参考图/正式造型/${sha256(PNG)}.png`, size: PNG.length, sha256: sha256(PNG) };
  await mkdir(join(root, reference.path, '..'), { recursive: true });
  await writeFile(join(root, reference.path), PNG);
  const state = { ...asset, decision: 'new', referenceVisualId: reference.visualId,
    formalFingerprint: formalProductionFingerprint(asset), formalReference: reference };
  const statePath = join(root, '.ka/state/series/production.json');
  await writeJson(statePath, { assets: { [asset.assetId]: state } });
  const config = { version: 1, sheetOrder: ['角色'], routes: { 角色: { outputFolder: '角色' } } };
  const promptTemplates = { 角色: '统一制作要求' };
  const options = { skillRoot: root, config, externalAssetSource: true, apiPromptMode: true,
    recordsBySheet: new Map([['角色', [asset]]]), promptTemplates,
    routeFingerprints: makeApiRouteFingerprints({ ...config, promptTemplates }), safeFilePart: (value) => value,
    resolveOutputFolder: (folder) => join(root, '输出/资产图', folder) };
  return { root, asset, reference, state, statePath, options };
};

test('formal reference is present in both API contract and the finalized builtin input fields', async (t) => {
  const { root, reference, options } = await setup(t);
  const plain = { ...options.recordsBySheet.get('角色')[0], assetId: 'CHAR-002-EP4-S02', assetName: '普通新资产' };
  const { items } = await buildImageQueueItems({ ...options,
    recordsBySheet: new Map([['角色', [...options.recordsBySheet.get('角色'), plain]]]) });
  const item = items[0];
  assert.deepEqual(item.references, [reference.path]);
  assert.deepEqual(await readFile(join(root, item.references[0])), PNG);
  assert.equal(item.operation, undefined, 'formal production remains a primary generation operation');
  const batch = { styleId: 'anime', referencesBySheet: { 角色: [] }, referenceModeBySheet: { 角色: 'style' }, promptOverridesBySheet: { 角色: null } };
  const spec = makeBuiltinPromptSpec(COMPILED_LEGACY_PROMPT_DEFINITION, batch, item);
  assert.equal(spec.status, 'configured');
  assert.equal(spec.referenceImages[0].sha256, reference.sha256);
  assert.match(spec.promptText, /同一人物，黑色礼服/u);
  assert.ok(spec.fields.find((field) => field.label === 'Constraints').value.includes(formalReferenceInstruction()));
  await writeJson(join(root, 'routes.json'), options.config);
  await writeJson(join(root, 'queue.json'), { routingConfig: 'routes.json', apiPromptBatch: { bySheet: options.promptTemplates }, items });
  const script = `import json,sys\nfrom pathlib import Path\nsys.path.insert(0,sys.argv[2])\nfrom api_batch.queue_validation import validate_new_api_queue_items\nfrom api_batch.queue_freshness import reference_freshness_errors\nroot=Path(sys.argv[1]).resolve()\nq=json.loads((root/'queue.json').read_text(encoding='utf8'))\nvalidate_new_api_queue_items(q,image_sheet_order=('角色',),resolve_skill_file=lambda p,label:root/p)\nassert reference_freshness_errors(q,directory_redraw_mode=False,directory_redraw_source_root=None,skill_root=root)==[]\n(root/q['items'][0]['references'][0]).write_bytes(b'corrupt')\nassert reference_freshness_errors(q,directory_redraw_mode=False,directory_redraw_source_root=None,skill_root=root)\nprint('api-reference-contract-ok')`;
  const result = await run('python', ['-c', script, root, resolve('engine/scripts/lib')], { windowsHide: true });
  assert.match(result.stdout, /api-reference-contract-ok/u);
});

test('frozen candidate keeps its reference and old no-reference intent while sources evolve', async (t) => {
  const { options, statePath, state, reference } = await setup(t);
  const first = (await buildImageQueueItems(options)).items;
  await writeJson(statePath, { assets: { [state.assetId]: { ...state, formalReference: null, status: 'waiting_source' } } });
  assert.equal((await buildImageQueueItems(options)).items.length, 0);
  const frozen = await buildImageQueueItems({ ...options, frozenCandidateKeys: first.map((item) => item.key), frozenReferenceItems: first });
  assert.deepEqual(frozen.items[0].formalReference, reference);
  assert.equal(frozen.items[0].inputFingerprint, first[0].inputFingerprint);
  const legacy = structuredClone(first);
  delete legacy[0].formalReference;
  const resumed = await buildImageQueueItems({ ...options, frozenCandidateKeys: legacy.map((item) => item.key), frozenReferenceItems: legacy });
  assert.equal(resumed.items[0].formalReference, undefined, 'old frozen intent does not acquire a new use');
});

test('mixed queue preserves order, waits for sources and excludes reuse even in rebuild', async (t) => {
  const { options, statePath, state, asset } = await setup(t);
  const waiting = { ...asset, assetId: 'CHAR-002-EP4-S02', assetName: '等待来源' };
  const reused = { ...asset, assetId: 'CHAR-003-EP30-S01', assetName: '复用' };
  const ordinary = { ...asset, assetId: 'CHAR-004-EP31-S02', assetName: '新道具' };
  await writeJson(statePath, { assets: { [asset.assetId]: state,
    [waiting.assetId]: { ...waiting, decision: 'new', referenceVisualId: state.referenceVisualId },
    [reused.assetId]: { ...reused, decision: 'reuse', imageId: `img-${'c'.repeat(64)}`, status: 'reused' } } });
  const result = await buildImageQueueItems({ ...options, recordsBySheet: new Map([['角色', [asset, waiting, reused, ordinary]]]),
    selectedBuiltinBatch: { enabledSheets: [], completionPolicy: 'rebuild', confirmedAt: '2026-09-08T00:00:00.000Z' } });
  assert.deepEqual(result.items.map((item) => item.assetId), [asset.assetId, ordinary.assetId]);
  assert.deepEqual(result.skippedMissingSources, [{ assetId: waiting.assetId, reason: 'waiting_formal_reference' }]);
  assert.deepEqual(result.skippedAdopted.map((item) => item.assetId), [reused.assetId]);
});
