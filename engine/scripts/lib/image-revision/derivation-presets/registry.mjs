import { cleanText, hasExactKeys, isObject } from "../../pipeline_runtime.mjs";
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
  return versions.get(presetVersionKey(normalized.id, normalized.version));
};

export const makeImageDerivationMetadata = ({ presetSnapshot, outputPurpose }) => {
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
