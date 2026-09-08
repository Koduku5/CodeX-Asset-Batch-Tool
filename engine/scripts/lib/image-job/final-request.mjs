import {
  normalizePromptText,
  sha256,
} from "../pipeline_runtime.mjs";
import { renderPromptFields } from "../pipeline-runtime/prompt-fields.mjs";

const MARKER_PREFIX = /【(?:由agent 具体判断说明：|由 Agent )/u;

const requireText = (value, label) => {
  const text = normalizePromptText(value);
  if (!text || text.length > 32 * 1024 || MARKER_PREFIX.test(text)) {
    throw new Error(`${label} 无效`);
  }
  return text;
};

const exactResolutionKeys = (value) => value !== null
  && typeof value === "object"
  && !Array.isArray(value)
  && Object.keys(value).length === 4
  && ["field", "occurrence", "marker", "value"].every((key) => Object.hasOwn(value, key));

/**
 * Apply only the markers explicitly exposed by makeBuiltinPromptSpec.  This is
 * intentionally a small, deterministic compiler boundary: a model never gets
 * to return an arbitrary replacement prompt for a normal generation item.
 */
export const compileFinalBuiltinPrompt = (promptSpec, placeholderValues = []) => {
  if (!promptSpec || typeof promptSpec !== "object" || promptSpec.status !== "configured") {
    throw new Error("内置 Prompt 路由尚未配置");
  }
  const contract = Array.isArray(promptSpec.agentPlaceholderContract?.items)
    ? promptSpec.agentPlaceholderContract.items
    : [];
  if (!Array.isArray(placeholderValues)) throw new Error("Agent 占位符解析结果无效");
  if (contract.length !== placeholderValues.length) {
    throw new Error(`Agent 占位符解析数量不一致：需要 ${contract.length} 项，收到 ${placeholderValues.length} 项`);
  }
  const resolutionByContract = new Map();
  for (const value of placeholderValues) {
    if (!exactResolutionKeys(value)
      || typeof value.field !== "string"
      || !Number.isSafeInteger(value.occurrence)
      || value.occurrence < 1
      || typeof value.marker !== "string") {
      throw new Error("Agent 占位符解析结构无效");
    }
    const key = `${normalizePromptText(value.field)}\u0000${value.occurrence}\u0000${value.marker}`;
    if (resolutionByContract.has(key)) throw new Error("Agent 占位符解析重复");
    resolutionByContract.set(key, requireText(value.value, "Agent 占位符填充值"));
  }
  const expected = contract.map((entry) => {
    const field = normalizePromptText(entry?.field);
    const marker = normalizePromptText(entry?.marker);
    const occurrence = entry?.occurrence;
    if (!field || !marker || !Number.isSafeInteger(occurrence) || occurrence < 1) {
      throw new Error("内置 Prompt 占位符合同无效");
    }
    const key = `${field}\u0000${occurrence}\u0000${marker}`;
    const replacement = resolutionByContract.get(key);
    if (replacement === undefined) throw new Error(`缺少 Agent 占位符解析：${field}#${occurrence}`);
    return { field, marker, occurrence, replacement };
  });
  if (resolutionByContract.size !== expected.length) {
    throw new Error("Agent 占位符解析包含未授权字段");
  }

  const fields = (promptSpec.fields ?? []).map((source) => ({
    label: normalizePromptText(source?.label),
    value: normalizePromptText(source?.value),
  }));
  const fieldsByLabel = new Map(fields.map((field) => [field.label, field]));
  // Replacing an earlier occurrence removes its marker. Work from the end so
  // repeated placeholders in one field keep their original occurrence number.
  for (const entry of [...expected].sort((left, right) => right.occurrence - left.occurrence)) {
    const field = fieldsByLabel.get(entry.field);
    if (!field) throw new Error(`Agent 占位符字段不存在：${entry.field}`);
    let cursor = 0;
    let position = -1;
    for (let current = 0; current < entry.occurrence; current += 1) {
      position = field.value.indexOf(entry.marker, cursor);
      if (position < 0) throw new Error(`Agent 占位符已变化：${entry.field}#${entry.occurrence}`);
      cursor = position + entry.marker.length;
    }
    field.value = `${field.value.slice(0, position)}${entry.replacement}${field.value.slice(position + entry.marker.length)}`;
  }
  const prompt = renderPromptFields(fields);
  if (MARKER_PREFIX.test(prompt)) throw new Error("最终 Prompt 仍包含未解析的 Agent 占位符");
  return Object.freeze({
    version: 1,
    prompt,
    promptFingerprint: sha256(JSON.stringify({ version: 1, prompt })),
  });
};

export const validateFinalBuiltinRequest = (value) => (
  value !== null
  && typeof value === "object"
  && !Array.isArray(value)
  && value.version === 1
  && typeof value.prompt === "string"
  && value.prompt.trim().length > 0
  && value.prompt.length <= 1024 * 1024
  && /^[a-f0-9]{64}$/u.test(String(value.promptFingerprint ?? ""))
  && value.promptFingerprint === sha256(JSON.stringify({ version: 1, prompt: value.prompt }))
);
