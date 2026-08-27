const CONSUMABLE_PRESET_IMPORT_STATES = new Set(['dirty', 'saving', 'saved', 'error']);

export function canConsumePresetImportRequest(persistenceKind) {
  return CONSUMABLE_PRESET_IMPORT_STATES.has(String(persistenceKind ?? ''));
}

export function createPresetImportState(initialPresets, initialActivePresetId) {
  if (!Array.isArray(initialPresets)) throw new TypeError('initialPresets must be an array');

  let presets = initialPresets;
  let activePresetId = String(initialActivePresetId ?? '');
  let generation = 0;

  const update = (nextPresets, nextActivePresetId) => {
    if (!Array.isArray(nextPresets)) throw new TypeError('presets must be an array');
    const selectedId = String(nextActivePresetId ?? '');
    if (presets !== nextPresets || activePresetId !== selectedId) {
      presets = nextPresets;
      activePresetId = selectedId;
      generation += 1;
    }
    return generation;
  };

  return Object.freeze({
    observe(nextPresets, nextActivePresetId) {
      return update(nextPresets, nextActivePresetId);
    },
    commitPresets(nextPresets) {
      return update(nextPresets, activePresetId);
    },
    commitActivePresetId(nextActivePresetId) {
      return update(presets, nextActivePresetId);
    },
    current() {
      return { presets, activePresetId };
    },
    snapshot() {
      return { generation, presets, activePresetId };
    },
    isCurrent(candidateGeneration) {
      return candidateGeneration === generation;
    },
  });
}
