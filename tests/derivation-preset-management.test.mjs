import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDerivationPresetFile, DEFAULT_TURNAROUND_TEMPLATE, initialDerivationPresets, parseDerivationPresetFile, planDerivationPresetImport, validateDerivationPresets } from '../src/shared/derivation-preset-contract.mjs';
import { createPromptPresetStateStore } from '../src/server/prompt-preset-state-store.mjs';
import { decodeStoredPresetState } from '../src/ui/features/prompt-studio/presets/prompt-preset-codec.mjs';
import { createRoutePresetPackage, routePresetContentsEqual } from '../src/ui/services/route-module-workbench.mjs';
import { decodePortablePresetText, planPortablePresetImport, projectPortablePresetImport } from '../src/ui/services/portable-preset-import.mjs';
import { CHARACTER_TURNAROUND_PRESET } from '../engine/scripts/lib/image-revision/derivation-presets/character-turnaround.mjs';

const base = (id = 'workspace') => ({ id, name: id, revision: 1, source: '本机', updatedAt: '2026-09-08T00:00:00Z', templates: {}, modules: [] });
const state = (presets, activePresetId = presets[0].id) => ({ version: 1, activePresetId, presets });
const custom = { ...DEFAULT_TURNAROUND_TEMPLATE, id: 'costume-detail', title: '服装细节', outputPurpose: '细节', aspectRatio: '1:1', instruction: '根据当前主图展示服装细节。' };

test('editable turnaround template preserves the existing full production instructions', () => {
  const existing = CHARACTER_TURNAROUND_PRESET.buildPrompt({ basePrompt: 'SOURCE_PROMPT_SENTINEL' });
  const body = existing.split('\n').slice(1).join('\n')
    .replace('下面的源图生成提示词', '源图生成提示词')
    .replace('源图生成提示词：\nSOURCE_PROMPT_SENTINEL\n\n', '');
  assert.equal(DEFAULT_TURNAROUND_TEMPLATE.instruction, body);
});

test('default only seeds missing workspace field; explicit deletion and other bundles stay empty across reopen', () => {
  const decoded = decodeStoredPresetState(state([base(), base('team')]), [], {});
  assert.deepEqual(decoded.presets[0].derivationPresets, initialDerivationPresets());
  assert.deepEqual(decoded.presets[1].derivationPresets, []);
  decoded.presets[0].derivationPresets = [];
  assert.deepEqual(decodeStoredPresetState({ ...decoded, version: 1 }, [], {}).presets[0].derivationPresets, []);
  const restored = planDerivationPresetImport([], DEFAULT_TURNAROUND_TEMPLATE);
  assert.equal(restored.status, 'new');
  assert.deepEqual(restored.next, initialDerivationPresets());
});

test('single preset exchange preserves identity/purpose/aspect and rejects unknown execution configuration', () => {
  assert.deepEqual(parseDerivationPresetFile(JSON.stringify(createDerivationPresetFile(custom))), custom);
  for (const invalid of [{ ...custom, model: 'hidden-model' }, { ...custom, aspectRatio: 'bad' }, { ...custom, instruction: '' }, { ...custom, version: 0 }]) {
    assert.throws(() => createDerivationPresetFile(invalid));
  }
  assert.throws(() => parseDerivationPresetFile('{bad'));
  assert.throws(() => parseDerivationPresetFile(JSON.stringify({ ...createDerivationPresetFile(custom), token: 'private' })));
});

test('single import plans conflicts without mutation, retains local identity on name match and unrelated entries', () => {
  const original = [custom, { ...DEFAULT_TURNAROUND_TEMPLATE }];
  const frozen = JSON.stringify(original);
  assert.equal(planDerivationPresetImport(original, custom).status, 'same');
  const changed = { ...custom, id: 'other-machine-id', instruction: '新的处理指令' };
  const result = planDerivationPresetImport(original, changed);
  assert.equal(result.status, 'conflict');
  assert.equal(result.next[0].id, custom.id);
  assert.deepEqual(result.next[1], original[1]);
  assert.equal(JSON.stringify(original), frozen);
  assert.throws(() => planDerivationPresetImport(original, { ...custom, title: DEFAULT_TURNAROUND_TEMPLATE.title }));
  assert.throws(() => validateDerivationPresets([custom, custom]));
});

test('whole export/import roundtrip and merge retain distinct derivation lists; malformed item aborts aggregate', () => {
  const owner = { ...base(), derivationPresets: [custom] };
  const bundle = createRoutePresetPackage({ preset: owner, modules: [], templates: {}, derivationPresets: owner.derivationPresets });
  const decoded = decodePortablePresetText(JSON.stringify(bundle));
  assert.deepEqual(decoded[0].preset.derivationPresets, [custom]);
  const planned = planPortablePresetImport(decoded, [base('team')]);
  const projected = projectPortablePresetImport([base('team')], planned.incoming);
  assert.deepEqual(projected.nextPresets[1].derivationPresets, [custom]);
  assert.equal(projected.nextPresets[0].derivationPresets, undefined);
  assert.equal(routePresetContentsEqual(bundle, { ...bundle, derivationPresets: [] }), false);
  const bad = { ...bundle, derivationPresets: [custom, { ...custom, id: 'bad', model: 'no' }] };
  assert.throws(() => decodePortablePresetText(JSON.stringify(bad)), /衍生预设/u);
  assert.throws(() => projectPortablePresetImport([base('team')], [{ ...owner, derivationPresets: [null] }]));
  for (const version of [1, 2, 3]) {
    const legacy = version === 1 ? state([base()]) : { version, presets: [base()] };
    assert.equal(decodePortablePresetText(JSON.stringify(legacy)).length, 1);
  }
});

test('disk store reload preserves selected bundle and edits, rejects corrupt mutation without damaging previous state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-derivation-presets-'));
  try {
    const store = createPromptPresetStateStore({ softwareRoot: root });
    const saved = state([{ ...base(), derivationPresets: [] }, { ...base('team'), derivationPresets: [custom] }], 'team');
    await store.set(saved);
    assert.deepEqual(await createPromptPresetStateStore({ softwareRoot: root }).get(), saved);
    await assert.rejects(store.set(state([{ ...base(), derivationPresets: [{ ...custom, model: 'bad' }] }])));
    assert.deepEqual(await store.get(), saved);
  } finally { await rm(root, { recursive: true, force: true }); }
});
