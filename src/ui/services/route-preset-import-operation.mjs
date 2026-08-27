import {
  commitPortablePresetImport,
  validatePortablePresetAggregate,
} from './portable-preset-import.mjs';

/** @param {any} options */
export async function prepareRoutePresetImport({
  activePresetFallback = null,
  files,
  importState,
  mode,
  planRouteImport,
  snapshot = importState.snapshot(),
} = {}) {
  try {
    const snapshotPresets = snapshot.presets;
    const activePreset = snapshotPresets.find((preset) => preset.id === snapshot.activePresetId)
      ?? activePresetFallback;
    const batch = await planRouteImport({
      activePreset,
      files,
      mode,
      presets: snapshotPresets,
      stateGeneration: snapshot.generation,
    });
    if (!batch) return { kind: 'none' };
    if (batch.stateGeneration !== snapshot.generation
      || !importState.isCurrent(snapshot.generation)) {
      return { kind: 'stale', phase: 'parsing', batch };
    }
    const restoresPresetSelection = batch.mode === 'preset'
      && Boolean(batch.targetPresetId)
      && batch.targetPresetId !== snapshot.activePresetId
      && snapshotPresets.some((preset) => preset.id === batch.targetPresetId);
    if (!batch.presets.length && !batch.modules.length && !restoresPresetSelection) {
      return { kind: 'unchanged', batch };
    }
    return batch.conflictNames.length
      ? { kind: 'pending', batch }
      : { kind: 'ready', batch };
  } catch (error) {
    return { kind: 'error', phase: 'planning', error };
  }
}

/** @param {any} options */
export function applyRoutePresetImport({
  commitActivePresetId,
  commitPresets,
  importState,
  incoming,
  nowIso = () => new Date().toISOString(),
  selectModule,
} = {}) {
  if (!importState.isCurrent(incoming.stateGeneration)) {
    return { kind: 'stale', phase: 'confirmation' };
  }
  if (incoming.mode === 'preset' && (incoming.presets.length || incoming.targetPresetId)) {
    let selectedPresetId = incoming.targetPresetId;
    if (incoming.presets.length) {
      try {
        const projected = commitPortablePresetImport(
          importState.current().presets,
          incoming.presets,
          commitPresets,
          {
            preferredPresetId: incoming.targetPresetId,
            protectedPresetIds: incoming.protectedPresetIds,
          },
        );
        selectedPresetId = projected.selectedPresetId;
      } catch (error) {
        return { kind: 'error', phase: 'preset-commit', error };
      }
    }
    const selectedPreset = importState.current().presets
      .find((preset) => preset.id === selectedPresetId);
    if (!selectedPreset) return { kind: 'selection-missing' };
    const module = selectedPreset.modules[0] ?? null;
    commitActivePresetId(selectedPreset.id);
    selectModule(module);
    return {
      kind: incoming.presets.length ? 'preset-applied' : 'preset-selection-restored',
      module,
      selectedPreset,
    };
  }
  if (incoming.mode === 'branch' && incoming.modules.length && incoming.targetPresetId) {
    const currentPresets = importState.current().presets;
    if (!currentPresets.some((preset) => preset.id === incoming.targetPresetId)) {
      return { kind: 'selection-missing' };
    }
    const nextPresets = currentPresets.map((preset) => (
      preset.id === incoming.targetPresetId
        ? {
            ...preset,
            revision: preset.revision + 1,
            updatedAt: nowIso(),
            modules: [...new Map([
              ...preset.modules,
              ...incoming.modules,
            ].map((entry) => [entry.id, entry])).values()],
          }
        : preset
    ));
    try {
      validatePortablePresetAggregate(nextPresets, incoming.targetPresetId);
    } catch (error) {
      return { kind: 'error', phase: 'branch-commit', error };
    }
    commitPresets(nextPresets);
    commitActivePresetId(incoming.targetPresetId);
    selectModule(incoming.modules[0]);
    return { kind: 'branch-applied', module: incoming.modules[0] };
  }
  return { kind: 'none' };
}
