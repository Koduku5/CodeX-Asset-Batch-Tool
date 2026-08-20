export const DEFAULT_ASSET_ENGINE_VERSION = 'v3';
export const ASSET_ENGINE_VERSIONS = Object.freeze(['v3', 'v4-shadow', 'v4']);

const ASSET_ENGINE_VERSION_SET = new Set(ASSET_ENGINE_VERSIONS);

export const isAssetEngineVersion = (value) => (
  typeof value === 'string' && ASSET_ENGINE_VERSION_SET.has(value)
);

export const assetEnginePolicy = (value = DEFAULT_ASSET_ENGINE_VERSION) => {
  if (!isAssetEngineVersion(value)) {
    throw new TypeError('assetEngineVersion must be v3, v4-shadow, or v4');
  }
  // `v3` names the current compatibility coordinator path: one Python
  // process per operation with normal publication. The repository no longer
  // contains a byte-identical copy of the removed historical V3 engine, so
  // this switch must never be described as selecting that deleted runtime.
  return Object.freeze({
    version: value,
    resident: value !== 'v3',
    shadow: value === 'v4-shadow'
  });
};
