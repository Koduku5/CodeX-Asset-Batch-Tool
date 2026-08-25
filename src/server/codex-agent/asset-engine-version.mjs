export const DEFAULT_ASSET_ENGINE_VERSION = 'v3';
export const ASSET_ENGINE_VERSIONS = Object.freeze([
  'v3', 'v4-shadow', 'v4', 'v5-shadow', 'v5'
]);

const ASSET_ENGINE_VERSION_SET = new Set(ASSET_ENGINE_VERSIONS);

export const isAssetEngineVersion = (value) => (
  typeof value === 'string' && ASSET_ENGINE_VERSION_SET.has(value)
);

export const assetEnginePolicy = (value = DEFAULT_ASSET_ENGINE_VERSION) => {
  if (!isAssetEngineVersion(value)) {
    throw new TypeError('assetEngineVersion must be v3, v4-shadow, v4, v5-shadow, or v5');
  }
  // `v3` names the current one-shot coordinator path: one Python
  // process per operation with normal publication. The repository no longer
  // contains a byte-identical copy of the removed historical V3 engine, so
  // this process/publication switch must never be described as an
  // Observation Wire compatibility selector.
  return Object.freeze({
    version: value,
    resident: value !== 'v3',
    shadow: value.endsWith('-shadow')
  });
};
