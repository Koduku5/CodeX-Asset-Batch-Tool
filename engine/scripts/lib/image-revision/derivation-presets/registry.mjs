import { cleanText, hasExactKeys, isObject } from "../../pipeline_runtime.mjs";

// Saved presets carry their complete immutable content. Legacy three-field
// snapshots continue resolving through the registered historical templates.
export const validateSavedPresetSnapshot = (value) => {
  if (!hasExactKeys(value, ['id', 'version', 'title', 'instruction', 'outputPurpose', 'aspectRatio', 'kind'])
    || value.kind !== 'saved-preset' || typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,159}$/u.test(value.id)
    || !Number.isSafeInteger(value.version) || value.version < 1
    || !['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'].includes(value.aspectRatio)) throw new Error('保存预设快照无效');
  for (const [key, limit] of [['title', 160], ['instruction', 30000], ['outputPurpose', 80]]) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > limit) throw new Error('保存预设内容无效');
  }
  return Object.freeze({ ...value });
};
import {
  CHARACTER_TURNAROUND_PRESET,
  CHARACTER_TURNAROUND_PRESET_V1,
  CHARACTER_TURNAROUND_PRESET_ID,
} from "./character-turnaround.mjs";

const REGISTERED_PRESET_VERSIONS = Object.freeze([
  CHARACTER_TURNAROUND_PRESET_V1,
  CHARACTER_TURNAROUND_PRESET,
]);

const presetVersionKey = (id, version) => `${id}@${version}`;
const versions = new Map(REGISTERED_PRESET_VERSIONS.map((preset) => [
  presetVersionKey(preset.id, preset.version),
  preset,
]));
const current = new Map();
for (const preset of REGISTERED_PRESET_VERSIONS) {
  const existing = current.get(preset.id);
  if (!existing || existing.version < preset.version) current.set(preset.id, preset);
}

export { CHARACTER_TURNAROUND_PRESET_ID };

export const listImageDerivationPresets = () => Object.freeze([...current.values()]);

export const getImageDerivationPreset = (presetId) => {
  const preset = current.get(cleanText(presetId));
  if (!preset) throw new Error(`不支持的图片衍生预设：${presetId}`);
  return preset;
};

export const publicImageDerivationPreset = (preset) => Object.freeze({
  id: preset.id,
  version: preset.version,
  title: preset.title,
  assetType: preset.assetType,
  acceptedSourceAssetTypes: Object.freeze([
    ...(preset.acceptedSourceAssetTypes ?? [preset.assetType])
  ]),
  sourcePurpose: preset.sourcePurpose,
  outputPurpose: preset.outputPurpose,
  description: preset.description,
});

export const makeImageDerivationPresetSnapshot = (preset) => Object.freeze({
  id: preset.id,
  version: preset.version,
  title: preset.title,
});

export const validateImageDerivationPresetSnapshot = (value) => {
  if (value?.kind === 'saved-preset') return validateSavedPresetSnapshot(value);
  if (!isObject(value) || !hasExactKeys(value, ["id", "version", "title"])) {
    throw new Error("图片衍生预设快照结构无效");
  }
  const preset = versions.get(presetVersionKey(cleanText(value.id), value.version));
  if (!preset || cleanText(value.title) !== preset.title) {
    throw new Error("图片衍生预设快照不是已登记的内置版本");
  }
  return makeImageDerivationPresetSnapshot(preset);
};

export const resolveImageDerivationPresetVersion = (snapshot) => {
  const normalized = validateImageDerivationPresetSnapshot(snapshot);
  if (normalized.kind === 'saved-preset') return { ...normalized, outputPurpose: 'supplementary', buildPrompt: () => normalized.instruction };
  return versions.get(presetVersionKey(normalized.id, normalized.version));
};

export const makeImageDerivationMetadata = ({ presetSnapshot, outputPurpose }) => {
  if (presetSnapshot?.kind === 'saved-preset') {
    const savedPreset = validateSavedPresetSnapshot(presetSnapshot);
    if (outputPurpose !== 'supplementary') throw new Error('保存预设必须归属补充图片');
    return Object.freeze({ presetId: savedPreset.id, presetVersion: savedPreset.version,
      presetTitle: savedPreset.outputPurpose, outputPurpose, savedPreset });
  }
  const preset = resolveImageDerivationPresetVersion(presetSnapshot);
  if (cleanText(outputPurpose) !== preset.outputPurpose) {
    throw new Error("图片衍生输出用途与预设不一致");
  }
  return Object.freeze({
    presetId: preset.id,
    presetVersion: preset.version,
    presetTitle: preset.title,
    outputPurpose: preset.outputPurpose,
  });
};

export const validateImageDerivationMetadata = (value) => {
  if (value?.savedPreset) {
    const normalized = makeImageDerivationMetadata({ presetSnapshot: value.savedPreset, outputPurpose: value.outputPurpose });
    if (!hasExactKeys(value, Object.keys(normalized)) || value.presetId !== normalized.presetId
      || value.presetVersion !== normalized.presetVersion || value.presetTitle !== normalized.presetTitle) throw new Error('保存预设元数据不一致');
    return normalized;
  }
  if (!isObject(value) || !hasExactKeys(value, [
    "presetId", "presetVersion", "presetTitle", "outputPurpose",
  ])) {
    throw new Error("图片衍生元数据结构无效");
  }
  return makeImageDerivationMetadata({
    presetSnapshot: {
      id: value.presetId,
      version: value.presetVersion,
      title: value.presetTitle,
    },
    outputPurpose: value.outputPurpose,
  });
};

export const buildImageDerivationPrompt = ({ presetSnapshot, basePrompt }) => {
  const preset = resolveImageDerivationPresetVersion(presetSnapshot);
  return preset.buildPrompt({ basePrompt });
};

export const describeImageDerivationPreset = (preset) =>
  `内置衍生预设：${preset.title} v${preset.version}`;
