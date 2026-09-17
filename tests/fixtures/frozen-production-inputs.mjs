import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalSha256, getBuiltinCatalogFingerprint, getConditionModuleRegistryFingerprint,
  makeBuiltinPromptSpec, makeBuiltinRouteFingerprintsBySheet } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { loadPromptCatalogSync, resolvePromptTemplate } from '../../engine/scripts/lib/prompt_catalog.mjs';
import { createCurrentFormalAssetsDocument } from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { screenplayStoragePaths, projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { readFrozenCandidateSnapshot } from '../../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import { selectLazyClassificationScope } from '../../src/server/prompt-branch-classification/lazy-scope.mjs';
import { createBuiltinGenerationRun } from '../../src/server/builtin-generation/supervisor-state.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const run = promisify(execFile);
const sheets = ['角色', '生物', '群演', '场景', '道具'];
const json = async (target, value) => { await mkdir(dirname(target), { recursive: true }); await writeFile(target, JSON.stringify(value)); };
const read = async (target) => JSON.parse(await readFile(target, 'utf8'));
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64');

export async function frozenProductionFixture(project) {
  const cache = join(project, 'cache', 'screenplay');
  const storage = screenplayStoragePaths(cache);
  const assets = join(project, 'assets', '图片生成');
  await mkdir(assets, { recursive: true });
  for (const file of ['出图路由.json', '内置imagegen字段.json']) {
    await copyFile(join(repository, 'engine', 'assets', '图片生成', file), join(assets, file));
  }
  await json(join(cache, 'screenplay-manifest.json'), { protocolVersion: 1, owner: 'screenplay-pipeline', layoutVersion: 2,
    sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
    createdAt: '2026-09-08T00:00:00.000Z', updatedAt: '2026-09-08T00:00:00.000Z' });
  const catalog = loadPromptCatalogSync();
  const template = resolvePromptTemplate(catalog, { style: 'anime', asset: 'character', referenceMode: 'none', referenceCount: 0 });
  const preset = { version: 9, catalogFingerprint: getBuiltinCatalogFingerprint(), routeFingerprintsBySheet: {},
    confirmedAt: '2026-09-08T00:00:00.000Z', completionPolicy: 'incremental', promptPresetId: 'default',
    styleId: 'anime', generationLimit: 0, builtinConcurrency: 1, enabledSheets: ['角色'],
    referencesBySheet: Object.fromEntries(sheets.map((s) => [s, []])),
    referenceModeBySheet: Object.fromEntries(sheets.map((s) => [s, 'style'])),
    promptOverridesBySheet: Object.fromEntries(sheets.map((s) => [s, { routeMode: 'default', promptText: s === '角色'
      ? template.promptFields.map(({ label, value }) => `${label}:${value ? ` ${value}` : ''}`).join('\n') : '' }])),
    customFieldSchemaFingerprintsBySheet: Object.fromEntries(sheets.map((s) => [s, canonicalSha256([])])) };
  preset.routeFingerprintsBySheet = makeBuiltinRouteFingerprintsBySheet(preset);
  const formal = (notes = ['旧版黑色校服说明', '旧版白色礼服说明']) => createCurrentFormalAssetsDocument(notes.map((productionNotes, i) => ({
    assetId: `CHAR-00${i + 1}-EP1-S01`, assetName: ['小明（校服）', '小明（礼服）'][i], category: 'characters',
    scriptSetting: '原文', appearanceCount: 1, sourceOrder: i + 1, productionNotes })));
  await json(storage.formalAssets, formal());
  const baseEnvironment = { ...process.env,
    KA_API_PROMPT_TEMPLATES_B64: encode(Object.fromEntries(sheets.map((s) => [s, `${s}固定模板`]))) };
  const build = async (options, extra = {}) => run(process.execPath,
    [join(repository, 'engine/scripts/pipeline/build_image_queue.mjs'), project, ...options],
    { env: { ...baseEnvironment, ...extra }, windowsHide: true });
  const freeze = async (digit) => {
    const runId = `builtin-run-${digit.repeat(32)}`;
    const request = { version: 1, runId, batchConfirmedAt: preset.confirmedAt, batchFingerprint: canonicalSha256(preset),
      completionPolicy: 'incremental', generationLimit: 0, enabledSheets: preset.enabledSheets,
      analysisConcurrency: 1, createdAt: '2026-09-08T00:00:01.000Z' };
    await json(storage.builtinPromptPreset, preset);
    await build(['--api-prompts-env', '--freeze-candidates-env'], { KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encode(request) });
    const snapshot = await readFrozenCandidateSnapshot({ builtinGenerationRoot: storage.builtinGeneration, runId });
    return { runId, snapshot };
  };
  const finalize = async ({ runId, snapshot }, { cursor = 0, previousWindow = null } = {}) => {
    const scope = selectLazyClassificationScope({ scopeVersion: 1, batchConfirmedAt: preset.confirmedAt, completionPolicy: snapshot.completionPolicy,
      generationLimit: 0, analysisConcurrency: snapshot.analysisConcurrency, cursor, candidates: snapshot.candidates, previousWindow });
    const reference = { version: 1, runId, batchConfirmedAt: preset.confirmedAt, batchFingerprint: snapshot.batchFingerprint,
      candidateFingerprint: snapshot.candidateFingerprint, scopeStartCursor: cursor };
    const environment = (s) => ({ KA_IMAGE_QUEUE_SCOPE_B64: encode(s), KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encode(reference) });
    await rm(storage.promptBranchMatches, { force: true });
    await build(['--api-prompts-env', '--scope-env'], environment(scope));
    const queue = await read(storage.imageQueue);
    const definition = await read(join(assets, '内置imagegen字段.json'));
    await json(storage.promptBranchMatches, { version: 2, catalogFingerprint: getBuiltinCatalogFingerprint(),
      conditionRegistryFingerprint: getConditionModuleRegistryFingerprint(), items: Object.fromEntries(scope.itemKeys.map((key) => {
        const item = queue.items.find((entry) => entry.key === key);
        return [key, { selectedConditionModuleIds: [], placeholderValues: makeBuiltinPromptSpec(definition, preset, item)
          .agentPlaceholderContract.items.map(({ field, occurrence, marker }) => ({ field, occurrence, marker, value: '核实的原始外形' })) }];
      })) });
    await build(['--api-prompts-env', '--scope-env'], environment({ ...scope, version: 2 }));
    return read(storage.imageQueue);
  };
  const runPath = join(projectOwnerPath(project, 'promptStudio'), 'builtin-generation-run.v1.json');
  const active = async (runId, phase = 'generating') => json(runPath, { ...createBuiltinGenerationRun({ runId,
    mode: 'reuse-or-build', presetConfirmedAt: preset.confirmedAt, now: '2026-09-08T00:00:01.000Z' }),
    phase, desiredState: phase === 'cancelled' ? 'cancelled' : 'running' });
  const claim = () => run(process.execPath, [join(repository, 'engine/scripts/pipeline/get_next_image_job.mjs'), project], { windowsHide: true });
  return { project, cache, storage, preset, formal, build, freeze, finalize, active, claim, json, read };
}
