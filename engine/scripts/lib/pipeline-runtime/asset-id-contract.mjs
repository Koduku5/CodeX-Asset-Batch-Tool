export const ASSET_ID_PATTERNS = Object.freeze({
  角色: /^CHAR-\d{3,}(?:-EP[1-9]\d*)?(?:-S(?:0[1-9]|[1-9]\d+))?$/u,
  生物: /^CREATURE-\d{3,}(?:-EP[1-9]\d*)?(?:-S(?:0[1-9]|[1-9]\d+))?$/u,
  群演: /^CROWD-\d{3,}(?:-EP[1-9]\d*)?(?:-S(?:0[1-9]|[1-9]\d+))?$/u,
  场景: /^SCENE-\d{3,}(?:-EP[1-9]\d*)?(?:-S(?:0[1-9]|[1-9]\d+))?$/u,
  道具: /^PROP-\d{3,}(?:-EP[1-9]\d*)?(?:-S(?:0[1-9]|[1-9]\d+))?$/u,
});

export const EXTERNAL_ASSET_ID_PATTERNS = Object.freeze({
  角色: /^CHR-\d{3,}-S\d{2}$/u,
  生物: /^CRE-\d{3,}-S\d{2}$/u,
  群演: /^EXT-\d{3,}-S\d{2}$/u,
  场景: /^ENV-\d{3,}-S\d{2}$/u,
  道具: /^PRP-\d{3,}-S\d{2}$/u,
});

export const matchesAssetId = (
  sheetName,
  assetId,
  { externalAssetSource = false } = {},
) => Boolean(
  ASSET_ID_PATTERNS[sheetName]?.test(assetId)
  || (externalAssetSource && EXTERNAL_ASSET_ID_PATTERNS[sheetName]?.test(assetId))
);
