import { createProductTask, validateProductTask, productTaskFingerprint } from './product-task-contracts.mjs';
import {
  canonicalSha256,
  cleanText,
  hasExactKeys,
  isObject,
} from "../pipeline_runtime.mjs";
import {
  IMAGE_ID_PATTERN,
  IMAGE_REVISION_QUEUE_VERSION,
  MAX_IMAGE_REVISION_BATCH_ITEMS,
  MAX_IMAGE_REVISION_QUEUE_ITEMS,
  MAX_REVISION_INSTRUCTION_CHARS,
  MAX_REVISION_PROMPT_CHARS,
  REVISION_BATCH_ID_PATTERN,
  SHA256_PATTERN,
  assertRevisionAssetIdentity,
  createImageId,
  createRevisionBatchId,
  isIsoDateTime,
} from "./constants.mjs";
import {
  buildImageDerivationPrompt,
  makeImageDerivationPresetSnapshot,
  resolveImageDerivationPresetVersion,
  validateImageDerivationPresetSnapshot,
} from "./derivation-presets.mjs";
import { readProjectRootIdentity, readRevisionSourceSnapshot } from "./file-contracts.mjs";
import { readGalleryOutputLayout } from "../gallery-output-layout.mjs";
import {
  getImageRevisionPaths,
  makeRevisionOutputRelativePath,
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
  toPosixRelativePath,
} from "./paths.mjs";

export const IMAGE_REVISION_QUEUE_KIND = "image-revision-queue";

const sourceChanged = (message) => {
  const error = new Error(message);
  error.code = "REVISION_SOURCE_CHANGED";
  return error;
};

export const IMAGE_REVISION_ITEM_KEYS = Object.freeze([
  "batchId",
  "imageId",
  "assetKey",
  "assetId",
  "assetName",
  "assetType",
  "parentImageId",
  "sourcePath",
  "sourceSha256",
  "sourceSize",
  "projectRootIdentity",
  "basePrompt",
  "revisionInstruction",
  "effectivePrompt",
  "outputPath",
  "inputFingerprint",
  "createdAt",
]);

export const IMAGE_DERIVATION_ITEM_KEYS = Object.freeze([
  ...IMAGE_REVISION_ITEM_KEYS,
  "operation",
  "outputPurpose",
  "presetSnapshot",
]);

// Prompt redraw deliberately retains the historical source only for audit and
// SDK preparation.  The immutable supplementary snapshots are the only image
// paths that may later be sent to ImageGen.
export const IMAGE_PROMPT_REDRAW_ITEM_KEYS = Object.freeze([
  ...IMAGE_REVISION_ITEM_KEYS,
  "operation",
  "promptRedraw",
  "preparation",
]);

const LEGACY_IMAGE_REVISION_ITEM_KEYS = Object.freeze(
  IMAGE_REVISION_ITEM_KEYS.filter((key) => key !== "projectRootIdentity"),
);

const boundedString = (value, label, maxLength, { allowEmpty = false } = {}) => {
  if (typeof value !== "string") throw new Error(`${label}必须是字符串`);
  const normalized = value.trim();
  if ((!allowEmpty && !normalized) || normalized.length > maxLength) {
    throw new Error(`${label}为空或超过 ${maxLength} 字符`);
  }
  return normalized;
};

export const buildEffectiveRevisionPrompt = ({ basePrompt, revisionInstruction }) => {
  const original = boundedString(basePrompt, "原始提示词", MAX_REVISION_PROMPT_CHARS, {
    allowEmpty: true,
  });
  const instruction = boundedString(
    revisionInstruction,
    "返修意见",
    MAX_REVISION_INSTRUCTION_CHARS,
  );
  const prompt = [
    "这是图片返修任务。只使用唯一提供的源图作为编辑基础。",
    "",
    "原始生成提示词：",
    original || "（旧图没有可用的原始提示词）",
    "",
    "本次返修意见：",
    instruction,
    "",
    "强制编辑约束：只修改返修意见明确点名的内容；未点名的主体身份、外观特征、构图、镜头、姿态、光影、色彩、背景与画面细节全部保持不变。不要擅自新增、删除、替换或重新设计其他内容。输出一张完整 PNG。",
  ].join("\n");
  if (prompt.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error(`返修最终提示词超过 ${MAX_REVISION_PROMPT_CHARS} 字符`);
  }
  return prompt;
};

export const buildPromptRedrawPrompt = ({ basePrompt, revisionInstruction }) => {
  const original = boundedString(basePrompt, "历史实际提示词", MAX_REVISION_PROMPT_CHARS, {
    allowEmpty: true,
  });
  const instruction = boundedString(
    revisionInstruction,
    "返修意见",
    MAX_REVISION_INSTRUCTION_CHARS,
  );
  const prompt = [
    "这是按 Prompt 重绘任务。",
    "",
    "文字底稿：",
    original || "（没有可信的历史实际 Prompt；请依据已完成的语义准备结果重建画面。）",
    "",
    "重绘要求：",
    instruction,
    "",
    "输出一张完整 PNG。不要引用未在本次请求中提供的图片。",
  ].join("\n");
  if (prompt.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error(`Prompt 重绘最终提示词超过 ${MAX_REVISION_PROMPT_CHARS} 字符`);
  }
  return prompt;
};

const withDeliveryFolder = (item, keys) => Object.hasOwn(item, 'deliveryFolder') ? [...keys, 'deliveryFolder'] : keys;
const fingerprintPayload = (item, keys = IMAGE_REVISION_ITEM_KEYS) => Object.fromEntries(
  withDeliveryFolder(item, keys)
    .filter((key) => key !== "inputFingerprint")
    .map((key) => [key, item[key]]),
);

export const makeImageRevisionInputFingerprint = (item) =>
  item.taskVersion === 5 ? productTaskFingerprint(item) : canonicalSha256({
    version: Object.hasOwn(item, "promptRedraw")
      ? 4
      : Object.hasOwn(item, "presetSnapshot")
      ? 3
      : Object.hasOwn(item, "projectRootIdentity") ? 2 : 1,
    ...fingerprintPayload(
      item,
      Object.hasOwn(item, "promptRedraw")
        ? IMAGE_PROMPT_REDRAW_ITEM_KEYS
        : Object.hasOwn(item, "presetSnapshot")
        ? IMAGE_DERIVATION_ITEM_KEYS
        : Object.hasOwn(item, "projectRootIdentity")
        ? IMAGE_REVISION_ITEM_KEYS
        : LEGACY_IMAGE_REVISION_ITEM_KEYS,
    ),
  });

export const validateImageRevisionQueueItem = (value, { imageOwner } = {}) => {
  if (value?.taskVersion !== undefined) return validateProductTask(value);
  if (!isObject(value)) throw new Error("图片返修队列项字段无效");
  const isDerivation = hasExactKeys(value, withDeliveryFolder(value, IMAGE_DERIVATION_ITEM_KEYS));
  const isPromptRedraw = hasExactKeys(value, withDeliveryFolder(value, IMAGE_PROMPT_REDRAW_ITEM_KEYS));
  const hasRootIdentity = isPromptRedraw || isDerivation || hasExactKeys(value, withDeliveryFolder(value, IMAGE_REVISION_ITEM_KEYS));
  if (!hasRootIdentity && !hasExactKeys(value, LEGACY_IMAGE_REVISION_ITEM_KEYS)) {
    throw new Error("图片返修队列项字段无效");
  }
  const item = { ...value };
  if (!REVISION_BATCH_ID_PATTERN.test(item.batchId)) throw new Error("返修 batchId 无效");
  if (!IMAGE_ID_PATTERN.test(item.imageId)) throw new Error("返修 imageId 无效");
  if (!IMAGE_ID_PATTERN.test(item.parentImageId)) throw new Error("返修 parentImageId 无效");
  item.assetKey = boundedString(item.assetKey, "返修 assetKey", 256);
  item.assetId = boundedString(item.assetId, "返修资产 ID", 128);
  item.assetName = boundedString(item.assetName, "返修资产名称", 500);
  item.assetType = boundedString(item.assetType, "返修资产类型", 32);
  assertRevisionAssetIdentity({ ...item, imageOwner });
  item.sourcePath = toPosixRelativePath(item.sourcePath, "返修源图路径");
  item.outputPath = toPosixRelativePath(item.outputPath, "返修输出路径");
  if (!SHA256_PATTERN.test(item.sourceSha256)) throw new Error("返修源图 sha256 无效");
  if (!Number.isSafeInteger(item.sourceSize) || item.sourceSize <= 0) {
    throw new Error("返修源图 size 无效");
  }
  if (hasRootIdentity) {
    item.projectRootIdentity = boundedString(
      item.projectRootIdentity,
      "返修项目根身份",
      256,
    );
  }
  item.basePrompt = boundedString(item.basePrompt, "原始提示词", MAX_REVISION_PROMPT_CHARS, {
    allowEmpty: true,
  });
  item.revisionInstruction = boundedString(
    item.revisionInstruction,
    "返修意见",
    MAX_REVISION_INSTRUCTION_CHARS,
  );
  item.effectivePrompt = boundedString(
    item.effectivePrompt,
    "返修最终提示词",
    MAX_REVISION_PROMPT_CHARS,
    { allowEmpty: isPromptRedraw },
  );
  if (isPromptRedraw) {
    if (item.operation !== "prompt_redraw" || !hasExactKeys(item.promptRedraw, [
      "sourceImageId", "sourcePromptSource", "referenceSnapshots",
    ]) || item.promptRedraw.sourceImageId !== item.parentImageId
      || !["exact", "reconstructed", "unavailable"].includes(item.promptRedraw.sourcePromptSource)
      || !Array.isArray(item.promptRedraw.referenceSnapshots)
      || item.promptRedraw.referenceSnapshots.length > 4
      || new Set(item.promptRedraw.referenceSnapshots.map((reference) => reference?.imageId)).size
        !== item.promptRedraw.referenceSnapshots.length) {
      throw new Error("Prompt 重绘队列项结构无效");
    }
    for (const reference of item.promptRedraw.referenceSnapshots) {
      if (!hasExactKeys(reference, ["imageId", "sourcePath", "sha256", "size"])
        || !IMAGE_ID_PATTERN.test(reference.imageId)
        || reference.imageId === item.parentImageId
        || !SHA256_PATTERN.test(reference.sha256)
        || !Number.isSafeInteger(reference.size) || reference.size <= 0) {
        throw new Error("Prompt 重绘补充参考图快照无效");
      }
      reference.sourcePath = toPosixRelativePath(reference.sourcePath, "Prompt 重绘补充参考路径");
    }
    if (!hasExactKeys(item.preparation, ["status", "source", "promptFingerprint", "diff", "error"])
      || !["preparing", "ready", "preparation_failed"].includes(item.preparation.status)
      || typeof item.preparation.diff !== "string" || item.preparation.diff.length > 32_000
      || typeof item.preparation.error !== "string" || item.preparation.error.length > 2_000) {
      throw new Error("Prompt 重绘准备状态无效");
    }
    if (item.preparation.status === "preparing" && (
      item.effectivePrompt !== "" || item.preparation.source !== "" || item.preparation.promptFingerprint !== ""
        || item.preparation.diff !== "" || item.preparation.error !== ""
    )) throw new Error("Prompt 重绘 preparing 状态包含最终 Prompt");
    if (item.preparation.status === "ready" && (
      !["historical_prompt", "reconstructed_from_image"].includes(item.preparation.source)
      || !SHA256_PATTERN.test(item.preparation.promptFingerprint)
      || item.preparation.promptFingerprint !== canonicalSha256(item.effectivePrompt)
      || !item.effectivePrompt || item.preparation.error !== ""
    )) throw new Error("Prompt 重绘 ready 状态缺少定稿 Prompt");
    if (item.preparation.status === "preparation_failed" && (
      item.effectivePrompt !== "" || item.preparation.source !== "" || item.preparation.promptFingerprint !== ""
        || item.preparation.diff !== "" || !item.preparation.error.trim()
    )) throw new Error("Prompt 重绘失败状态无效");
  }
  if (isDerivation) {
    if (!["derivation", "derivation_revision"].includes(item.operation)) {
      throw new Error("图片衍生 operation 无效");
    }
    item.presetSnapshot = validateImageDerivationPresetSnapshot(item.presetSnapshot);
    const preset = resolveImageDerivationPresetVersion(item.presetSnapshot);
    if (item.outputPurpose !== preset.outputPurpose) {
      throw new Error("图片衍生 outputPurpose 与预设不一致");
    }
  }
  if (
    (!isPromptRedraw && item.effectivePrompt !== (isDerivation && item.operation === "derivation"
      ? buildImageDerivationPrompt(item)
      : buildEffectiveRevisionPrompt(item))) ||
    item.outputPath !== makeRevisionOutputRelativePath(item)
  ) {
    throw new Error("返修最终提示词或输出路径不是受控派生值");
  }
  if (!isIsoDateTime(item.createdAt)) throw new Error("返修创建时间无效");
  if (
    !SHA256_PATTERN.test(item.inputFingerprint) ||
    item.inputFingerprint !== makeImageRevisionInputFingerprint(item)
  ) {
    throw new Error("返修 inputFingerprint 无效");
  }
  return Object.freeze(item);
};

export const makeEmptyImageRevisionQueue = () => ({
  version: IMAGE_REVISION_QUEUE_VERSION,
  kind: IMAGE_REVISION_QUEUE_KIND,
  updatedAt: new Date(0).toISOString(),
  items: [],
});

export const validateImageRevisionQueue = (value) => {
  if (
    !hasExactKeys(value, ["version", "kind", "updatedAt", "items"]) ||
    value.version !== IMAGE_REVISION_QUEUE_VERSION ||
    value.kind !== IMAGE_REVISION_QUEUE_KIND ||
    !isIsoDateTime(value.updatedAt) ||
    !Array.isArray(value.items) ||
    value.items.length > MAX_IMAGE_REVISION_QUEUE_ITEMS
  ) {
    throw new Error("图片返修队列结构无效");
  }
  const items = value.items.map(validateImageRevisionQueueItem);
  const imageIds = new Set();
  const outputPaths = new Set();
  for (const item of items) {
    if (imageIds.has(item.imageId) || outputPaths.has(item.outputPath.toLowerCase())) {
      throw new Error(`图片返修队列存在重复 imageId 或输出：${item.imageId}`);
    }
    imageIds.add(item.imageId);
    outputPaths.add(item.outputPath.toLowerCase());
  }
  return { ...value, items };
};

export const createImageRevisionQueueItems = async ({
  skillRoot,
  batchId = createRevisionBatchId(),
  requests,
  now = new Date().toISOString(),
}) => {
  if (!REVISION_BATCH_ID_PATTERN.test(batchId)) throw new Error("返修 batchId 无效");
  if (
    !Array.isArray(requests) ||
    requests.length < 1 ||
    requests.length > MAX_IMAGE_REVISION_BATCH_ITEMS
  ) {
    throw new Error(`单个返修批次必须包含 1-${MAX_IMAGE_REVISION_BATCH_ITEMS} 张图片`);
  }
  if (!isIsoDateTime(now)) throw new Error("返修创建时间无效");
  const paths = getImageRevisionPaths(skillRoot);
  const outputLayout = await readGalleryOutputLayout(skillRoot, requests.map((request) => ({
    assetId: request?.assetId, category: request?.assetType, assetName: request?.assetName, galleryStyleId: request?.imageOwner?.galleryStyleId
  })));
  const items = [];
  for (const request of requests) {
    if (!isObject(request)) throw new Error("返修请求必须是对象");
    const identity = {
      assetKey: boundedString(request.assetKey, "返修 assetKey", 256),
      assetId: boundedString(request.assetId, "返修资产 ID", 128),
      assetName: boundedString(request.assetName, "返修资产名称", 500),
      assetType: boundedString(request.assetType, "返修资产类型", 32),
    };
    assertRevisionAssetIdentity({ ...identity, imageOwner: request.imageOwner });
    const deliveryFolder = outputLayout.folders.get(identity.assetId);
    if (request.imageOwner) {
      items.push(await createProductTask({ skillRoot, batchId, request, now, deliveryFolder }));
      continue;
    }
    const imageId = cleanText(request.imageId) || createImageId();
    const parentImageId = cleanText(request.parentImageId);
    const source = resolveRevisionSourcePath(paths, request.sourcePath);
    const sourceSnapshot = await readRevisionSourceSnapshot(paths, source);
    const projectRootIdentity = await readProjectRootIdentity(paths);
    if (
      request.sourceSha256 !== sourceSnapshot.sha256 ||
      request.sourceSize !== sourceSnapshot.size ||
      request.projectRootIdentity !== projectRootIdentity
    ) {
      throw sourceChanged("返修源图在选择与入队之间发生变化");
    }
    const basePrompt = boundedString(request.basePrompt ?? "", "原始提示词", MAX_REVISION_PROMPT_CHARS, {
      allowEmpty: true,
    });
    const revisionInstruction = boundedString(
      request.revisionInstruction,
      "返修意见",
      MAX_REVISION_INSTRUCTION_CHARS,
    );
    const presetSnapshot = request.presetSnapshot === undefined
      ? null
      : validateImageDerivationPresetSnapshot(request.presetSnapshot);
    const isPromptRedraw = request.operation === "prompt_redraw";
    const promptRedraw = isPromptRedraw ? request.promptRedraw : null;
    const derivation = !isPromptRedraw && presetSnapshot
      ? {
          operation: request.operation === "derivation_revision"
            ? "derivation_revision"
            : "derivation",
          outputPurpose: resolveImageDerivationPresetVersion(presetSnapshot).outputPurpose,
          presetSnapshot: makeImageDerivationPresetSnapshot(
            resolveImageDerivationPresetVersion(presetSnapshot),
          ),
        }
      : null;
    const draft = {
      batchId,
      imageId,
      ...identity,
      ...(deliveryFolder ? { deliveryFolder } : {}),
      parentImageId,
      sourcePath: source.relative,
      sourceSha256: sourceSnapshot.sha256,
      sourceSize: sourceSnapshot.size,
      projectRootIdentity,
      basePrompt,
      revisionInstruction,
      effectivePrompt: isPromptRedraw
        ? ""
        : derivation?.operation === "derivation"
        ? buildImageDerivationPrompt({ basePrompt, presetSnapshot: derivation.presetSnapshot })
        : buildEffectiveRevisionPrompt({ basePrompt, revisionInstruction }),
      outputPath: makeRevisionOutputRelativePath({ ...identity, imageId, deliveryFolder }),
      createdAt: now,
      ...(isPromptRedraw ? {
        operation: "prompt_redraw",
        promptRedraw,
        preparation: request.preparation ?? {
          status: "preparing", source: "", promptFingerprint: "", diff: "", error: "",
        },
      } : derivation ?? {}),
    };
    const item = validateImageRevisionQueueItem({
      ...draft,
      inputFingerprint: makeImageRevisionInputFingerprint(draft),
    });
    resolveRevisionOutputPath(paths, item.outputPath);
    items.push(item);
  }
  if (new Set(items.map((item) => item.imageId)).size !== items.length) {
    throw new Error("返修批次存在重复 imageId");
  }
  await outputLayout.assertUnchanged();
  return { batchId, items };
};
