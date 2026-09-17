import { isAbsolute, posix, win32 } from "node:path";

import { MAX_REFERENCE_IMAGE_BYTES } from "./image-validation.mjs";
import {
  BUILTIN_REFERENCE_MODE_IDS,
  IMAGE_SHEET_ORDER,
  isBuiltinGenerationLimit,
} from "./prompt-context.mjs";
import {
  makeCustomFieldSchemaFingerprint,
  normalizeCustomFieldLabels,
} from "./prompt-fields.mjs";
import { hasExactKeys } from "./runtime-core.mjs";

const FROZEN_BUILTIN_PRESET_VERSION = 9;

const FROZEN_STYLE_IDS = new Set(["anime", "cg", "live-action"]);
const COMPLETION_POLICIES = new Set(["incremental", "rebuild"]);
const ROUTE_MODES = new Set(["default", "reference"]);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PROMPT_PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
const MAX_REFERENCES_PER_SHEET = 16;
const MAX_PROMPT_TEXT_CHARACTERS = 1024 * 1024;

const PRESET_KEYS = Object.freeze([
  "version",
  "catalogFingerprint",
  "routeFingerprintsBySheet",
  "confirmedAt",
  "completionPolicy",
  "promptPresetId",
  "styleId",
  "generationLimit",
  "enabledSheets",
  "referencesBySheet",
  "referenceModeBySheet",
  "promptOverridesBySheet",
  "customFieldSchemaFingerprintsBySheet",
  "builtinConcurrency",
]);

const hasSafeRelativePath = (value, prefix) => {
  if (typeof value !== "string" || !value || value.length > 4096) return false;
  if (/\u0000|[\r\n]/u.test(value) || isAbsolute(value) || win32.isAbsolute(value) || posix.isAbsolute(value)) {
    return false;
  }
  const parts = value.split(/[\\/]/u);
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  const prefixParts = prefix.split("/");
  return prefixParts.every((part, index) => {
    const current = parts[index] || "";
    return process.platform === "win32"
      ? current.toLocaleLowerCase("en-US") === part.toLocaleLowerCase("en-US")
      : current === part;
  });
};

const hasCanonicalEnabledSheets = (enabledSheets) => (
  Array.isArray(enabledSheets)
  && enabledSheets.length > 0
  && new Set(enabledSheets).size === enabledSheets.length
  && enabledSheets.every((sheetName) => IMAGE_SHEET_ORDER.includes(sheetName))
  && JSON.stringify(enabledSheets)
    === JSON.stringify(IMAGE_SHEET_ORDER.filter((sheetName) => enabledSheets.includes(sheetName)))
);

const hasValidReferenceSnapshot = (snapshot) => (
  hasExactKeys(snapshot, ["path", "sourceName", "size", "sha256"])
  && hasSafeRelativePath(snapshot.path, "cache/内置参考图")
  && typeof snapshot.sourceName === "string"
  && Boolean(snapshot.sourceName.trim())
  && Number.isSafeInteger(snapshot.size)
  && snapshot.size > 0
  && snapshot.size <= MAX_REFERENCE_IMAGE_BYTES
  && typeof snapshot.sha256 === "string"
  && SHA256_PATTERN.test(snapshot.sha256)
);

const hasValidPromptOverride = (override) => {
  if (!(hasExactKeys(override, ["routeMode", "promptText"])
    || hasExactKeys(override, ["routeMode", "promptText", "customFieldLabels"]))) {
    return false;
  }
  const customFieldLabels = normalizeCustomFieldLabels(override.customFieldLabels);
  return ROUTE_MODES.has(override.routeMode)
    && typeof override.promptText === "string"
    && override.promptText.length <= MAX_PROMPT_TEXT_CHARACTERS
    && customFieldLabels !== null;
};

export const isFrozenBuiltinPromptPreset = (preset) => {
  if (!hasExactKeys(preset, PRESET_KEYS)
    || preset.version !== FROZEN_BUILTIN_PRESET_VERSION
    || typeof preset.catalogFingerprint !== "string"
    || !SHA256_PATTERN.test(preset.catalogFingerprint)
    || typeof preset.confirmedAt !== "string"
    || !preset.confirmedAt
    || !Number.isFinite(Date.parse(preset.confirmedAt))
    || typeof preset.promptPresetId !== "string"
    || !PROMPT_PRESET_ID_PATTERN.test(preset.promptPresetId)
    || !COMPLETION_POLICIES.has(preset.completionPolicy)
    || !FROZEN_STYLE_IDS.has(preset.styleId)
    || !isBuiltinGenerationLimit(preset.generationLimit)
    || !Number.isInteger(preset.builtinConcurrency)
    || preset.builtinConcurrency < 1
    || preset.builtinConcurrency > 4
    || !hasCanonicalEnabledSheets(preset.enabledSheets)
    || !hasExactKeys(preset.routeFingerprintsBySheet, preset.enabledSheets)
    || preset.enabledSheets.some((sheetName) => (
      typeof preset.routeFingerprintsBySheet[sheetName] !== "string"
      || !SHA256_PATTERN.test(preset.routeFingerprintsBySheet[sheetName])
    ))
    || !hasExactKeys(preset.referencesBySheet, IMAGE_SHEET_ORDER)
    || !hasExactKeys(preset.referenceModeBySheet, IMAGE_SHEET_ORDER)
    || !hasExactKeys(preset.promptOverridesBySheet, IMAGE_SHEET_ORDER)
    || !hasExactKeys(preset.customFieldSchemaFingerprintsBySheet, IMAGE_SHEET_ORDER)) {
    return false;
  }

  return IMAGE_SHEET_ORDER.every((sheetName) => {
    const references = preset.referencesBySheet[sheetName];
    const referenceMode = preset.referenceModeBySheet[sheetName];
    const override = preset.promptOverridesBySheet[sheetName];
    const schemaFingerprint = preset.customFieldSchemaFingerprintsBySheet[sheetName];
    return Array.isArray(references)
      && references.length <= MAX_REFERENCES_PER_SHEET
      && references.every(hasValidReferenceSnapshot)
      && BUILTIN_REFERENCE_MODE_IDS.includes(referenceMode)
      && (references.length > 0 || referenceMode === "style")
      && (referenceMode !== "visual_consistency" || references.length >= 2)
      && hasValidPromptOverride(override)
      && typeof schemaFingerprint === "string"
      && SHA256_PATTERN.test(schemaFingerprint)
      && schemaFingerprint
        === makeCustomFieldSchemaFingerprint(override.customFieldLabels ?? []);
  });
};

export const makeFrozenBuiltinPromptPreset = (fields) => {
  if (fields && Object.hasOwn(fields, "version")) {
    throw new TypeError("冻结的内置出图配置版本由运行时生成");
  }
  const preset = { ...fields, version: FROZEN_BUILTIN_PRESET_VERSION };
  if (!isFrozenBuiltinPromptPreset(preset)) {
    throw new TypeError("无法从当前选择生成冻结的内置出图配置");
  }
  return Object.freeze(preset);
};
