import fs from "node:fs/promises";
import path from "node:path";

import {
  builtinSheetIsEnabled,
  cleanText,
  hasExactKeys,
  makeAssetFingerprint,
  makeBuiltinPromptSpec,
  matchesAssetId,
  sha256,
  validatePngBytes,
} from "./pipeline_runtime.mjs";
import { composeApiPrompt } from "./image_queue_prompt_builder.mjs";
import { compileFinalBuiltinPrompt } from "./image-job/final-request.mjs";

const IMAGE_QUEUE_SCOPE_KEYS = Object.freeze([
  "version",
  "batchConfirmedAt",
  "itemKeys",
  "hasMore",
  "cursor",
  "candidateFingerprint",
]);
const IMAGE_QUEUE_SCOPE_KEY_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,200}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_SCOPE_CANDIDATES = 50_000;

const canonicalTimestamp = (value) => typeof value === "string"
  && value.length <= 64
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const sameOrderedValues = (left, right) => left.length === right.length
  && left.every((value, index) => value === right[index]);

export const imageQueueScopeIsValid = (scope, {
  expectedVersion,
  batchConfirmedAt = null,
  candidateFingerprint = null,
  items = null,
  enabledSheets = null,
} = {}) => {
  if (
    !hasExactKeys(scope, IMAGE_QUEUE_SCOPE_KEYS)
    || ![1, 2].includes(expectedVersion)
    || scope.version !== expectedVersion
    || !canonicalTimestamp(scope.batchConfirmedAt)
    || (batchConfirmedAt !== null && scope.batchConfirmedAt !== batchConfirmedAt)
    || !Array.isArray(scope.itemKeys)
    || scope.itemKeys.length > MAX_SCOPE_CANDIDATES
    || typeof scope.hasMore !== "boolean"
    || !Number.isSafeInteger(scope.cursor)
    || scope.cursor < 0
    || !SHA256_PATTERN.test(scope.candidateFingerprint)
    || (candidateFingerprint !== null && scope.candidateFingerprint !== candidateFingerprint)
  ) {
    return false;
  }
  const scopeKeys = new Set();
  for (const key of scope.itemKeys) {
    if (typeof key !== "string" || !IMAGE_QUEUE_SCOPE_KEY_PATTERN.test(key) || scopeKeys.has(key)) {
      return false;
    }
    scopeKeys.add(key);
  }
  if (items === null && enabledSheets === null) return true;
  if (!Array.isArray(items) || !Array.isArray(enabledSheets)) return false;
  const enabled = new Set(enabledSheets);
  if (!enabled.size || enabled.size !== enabledSheets.length) return false;
  const candidates = items.filter((item) => enabled.has(item?.sheetName));
  if (candidates.length > MAX_SCOPE_CANDIDATES || scope.cursor > candidates.length) return false;
  const candidateKeys = new Set();
  for (const item of candidates) {
    if (typeof item?.key !== "string" || candidateKeys.has(item.key)) return false;
    candidateKeys.add(item.key);
  }
  const consumedCandidateKeys = new Set(
    candidates.slice(0, scope.cursor).map((item) => item.key),
  );
  if ([...scopeKeys].some((key) => !consumedCandidateKeys.has(key))) return false;
  return sameOrderedValues(
    scope.itemKeys,
    candidates.filter((item) => scopeKeys.has(item.key)).map((item) => item.key),
  );
};

export const makeImageQueueScopeCandidates = ({ items, progressItems, enabledSheets }) => {
  if (!Array.isArray(items) || !progressItems || typeof progressItems !== "object"
    || Array.isArray(progressItems) || !Array.isArray(enabledSheets)) {
    throw new TypeError("出图候选快照输入无效");
  }
  const enabled = new Set(enabledSheets);
  if (!enabled.size || enabled.size !== enabledSheets.length) {
    throw new TypeError("出图候选快照的已启用类别无效");
  }
  const candidates = items.filter((item) => enabled.has(item?.sheetName));
  if (candidates.length > MAX_SCOPE_CANDIDATES) {
    throw new TypeError("出图候选快照超过 50000 项限制");
  }
  const keys = new Set();
  return candidates.map((item) => {
    if (typeof item?.key !== "string"
      || !IMAGE_QUEUE_SCOPE_KEY_PATTERN.test(item.key)
      || keys.has(item.key)
      || !SHA256_PATTERN.test(item?.assetFingerprint ?? "")
      || !SHA256_PATTERN.test(item?.assetInputFingerprint ?? "")) {
      throw new Error(`出图候选身份无效：${item?.key ?? "未知资产"}`);
    }
    keys.add(item.key);
    const state = progressItems[item.key];
    if (state?.integrityState !== undefined
      && !["clear", "integrity_blocked"].includes(state.integrityState)) {
      throw new Error(`出图候选完整性状态无效：${item.key}`);
    }
    return Object.freeze({
      key: item.key,
      assetFingerprint: item.assetFingerprint,
      assetInputFingerprint: item.assetInputFingerprint,
      hasValidCurrentImage: Boolean(
        state?.status === "completed"
        && state?.assetFingerprint === item.assetFingerprint
        && state?.assetInputFingerprint === item.assetInputFingerprint
      ),
      integrityState: state?.integrityState === "integrity_blocked"
        ? "integrity_blocked"
        : "clear",
    });
  });
};

export const makeImageQueueCandidateFingerprint = (input) => sha256(JSON.stringify({
  version: 1,
  candidates: makeImageQueueScopeCandidates(input).map((candidate) => [
    candidate.key,
    candidate.assetFingerprint,
    candidate.assetInputFingerprint,
    candidate.hasValidCurrentImage,
    candidate.integrityState,
  ]),
}));


export async function buildImageQueueItems({
  apiPromptMode,
  builtinDefinition,
  conditionMatching,
  config,
  externalAssetSource = false,
  promptTemplates,
  recordsBySheet,
  referenceRedrawMode,
  resolveOutputFolder,
  resolveRedrawOutputFolder,
  routeFingerprints,
  safeFilePart,
  scopeItemKeys = null,
  selectedBuiltinBatch,
  skillRoot,
}) {
    const scopedKeys = scopeItemKeys === null ? null : new Set(scopeItemKeys);
    const rebuildEpoch = selectedBuiltinBatch?.completionPolicy === "rebuild"
      ? sha256(String(selectedBuiltinBatch.confirmedAt)).slice(0, 16)
      : "";
    const items = [];
    const counts = {};
    const skippedPending = [];
    const skippedMissingSources = [];
    const allAssetIds = new Set();
    for (const sheetName of config.sheetOrder) {
      const route = config.routes[sheetName];
      const outputFolder = resolveOutputFolder(route.outputFolder);
      const records = recordsBySheet.get(sheetName) ?? [];
      if (!records.length) {
        counts[sheetName] = 0;
        continue;
      }
  
      let assetOrder = 0;
      const assetNames = externalAssetSource ? null : new Set();
      for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
        const record = records[recordIndex];
        const assetId = cleanText(record?.assetId);
        const assetName = cleanText(record?.assetName);
        const productionNotes = cleanText(record?.productionNotes);
        if (!assetId || !assetName || !productionNotes) {
          throw new Error(`${sheetName}累计记录第 ${recordIndex + 1} 项资产ID、资产名称或制作说明为空`);
        }
        if (!matchesAssetId(sheetName, assetId, { externalAssetSource })) {
          throw new Error(`${sheetName}累计记录第 ${recordIndex + 1} 项资产ID格式错误：${assetId}`);
        }
        if (allAssetIds.has(assetId)) throw new Error(`累计记录存在重复资产ID：${assetId}`);
        allAssetIds.add(assetId);
        if (assetNames?.has(assetName)) {
          throw new Error(`${sheetName}累计记录存在重复资产名称：${assetName}`);
        }
        assetNames?.add(assetName);
  
        const outputFileName = `${assetId}_${safeFilePart(assetName)}.png`;
        const references = [];
        const referenceSnapshots = [];
        let targetOutputFolder = outputFolder;
        if (referenceRedrawMode) {
          const sourcePath = path.join(outputFolder, outputFileName);
          const relativeSourcePath = path.relative(skillRoot, sourcePath).split(path.sep).join("/");
          let sourceBytes;
          let sourceStat;
          try {
            sourceStat = await fs.stat(sourcePath);
            if (!sourceStat.isFile()) throw new Error("不是文件");
            if (sourceStat.size <= 0) throw new Error("文件为空");
            if (sourceStat.size > 20 * 1024 * 1024) throw new Error("超过 20MB");
            sourceBytes = await fs.readFile(sourcePath);
            if (!validatePngBytes(sourceBytes)) {
              throw new Error("不是有效 PNG 文件");
            }
          } catch (error) {
            skippedMissingSources.push({
              key: `${sheetName}:${assetId}`,
              assetId,
              assetName,
              expectedPath: relativeSourcePath,
              reason: error?.code === "ENOENT" ? "原图不存在" : error.message,
            });
            continue;
          }
          references.push(relativeSourcePath);
          referenceSnapshots.push({
            path: relativeSourcePath,
            size: sourceStat.size,
            sha256: sha256(sourceBytes),
          });
          targetOutputFolder = resolveRedrawOutputFolder(route.outputFolder);
        }

        // A rebuild is a new generation epoch, not a resume of the canonical
        // output.  Give it a versioned target so the old PNG remains available
        // to the immutable gallery history and can never block or be overwritten
        // before the replacement has passed the normal receipt checks.
        if (rebuildEpoch && !referenceRedrawMode) {
          targetOutputFolder = path.join(targetOutputFolder, "重建版本", rebuildEpoch);
        }
  
        assetOrder += 1;
        const relativeOutputPath = path
          .relative(
            skillRoot,
            path.join(targetOutputFolder, outputFileName),
          )
          .split(path.sep)
          .join("/");
        const prompt = composeApiPrompt(promptTemplates[sheetName], productionNotes);
        const queueKey = `${sheetName}:${assetId}`;
        const builtinSelected = Boolean(
          selectedBuiltinBatch && builtinSheetIsEnabled(selectedBuiltinBatch, { sheetName }),
        );
        const inPreparedScope = scopedKeys?.has(queueKey) ?? false;
        let conditionAssignment = null;
        if (conditionMatching && builtinSelected && inPreparedScope) {
          conditionAssignment = conditionMatching.items[queueKey];
          if (
            !(
              hasExactKeys(conditionAssignment, ["selectedConditionModuleIds"])
              || hasExactKeys(conditionAssignment, ["selectedConditionModuleIds", "placeholderValues"])
            ) ||
            !Array.isArray(conditionAssignment.selectedConditionModuleIds) ||
            conditionAssignment.selectedConditionModuleIds.some(
              (id) => typeof id !== "string" || !cleanText(id),
            ) ||
            new Set(conditionAssignment.selectedConditionModuleIds).size !==
              conditionAssignment.selectedConditionModuleIds.length
          ) {
            throw new Error(`提示词分支匹配缺少或破坏了队列项：${queueKey}`);
          }
          if (conditionAssignment.placeholderValues !== undefined && (
            !Array.isArray(conditionAssignment.placeholderValues)
            || conditionAssignment.placeholderValues.some((entry) => !hasExactKeys(
              entry,
              ["field", "occurrence", "marker", "value"],
            ))
          )) {
            throw new Error(`提示词分支匹配的 Agent 占位符解析无效：${queueKey}`);
          }
        }
        const assetFingerprint = makeAssetFingerprint({
          sheetName,
          assetId,
          assetName,
          productionNotes,
          outputPath: relativeOutputPath,
        });
        const assetInputPayload = {
            sheetName,
            assetId,
            assetName,
            productionNotes,
            routeFingerprint: routeFingerprints.get(sheetName),
            ...(rebuildEpoch ? { generationEpoch: rebuildEpoch } : {}),
        };
        if (referenceRedrawMode) {
          Object.assign(assetInputPayload, {
            operation: "reference_redraw",
            references,
            referenceSnapshots,
          });
        }
        const inputPayload = {
          ...assetInputPayload,
          prompt,
          ...(conditionAssignment ? { conditionAssignment } : {}),
        };
        const item = {
          key: queueKey,
          sheetName,
          rowNumber: Number.isInteger(record?.rowNumber) ? record.rowNumber : recordIndex + 2,
          assetId,
          assetName,
          productionNotes,
          prompt,
          outputPath: relativeOutputPath,
          assetFingerprint,
          assetInputFingerprint: sha256(JSON.stringify(assetInputPayload)),
          ...(conditionAssignment
            ? {
                selectedConditionModuleIds: [...conditionAssignment.selectedConditionModuleIds],
              }
            : {}),
        };
        if (referenceRedrawMode) {
          item.operation = "reference_redraw";
          item.references = references;
          item.referenceSnapshots = referenceSnapshots;
        }
        const shouldValidateBuiltinPrompt =
          builtinSelected &&
          inPreparedScope &&
          (!apiPromptMode || conditionAssignment);
        if (shouldValidateBuiltinPrompt) {
          const promptSpec = makeBuiltinPromptSpec(builtinDefinition, selectedBuiltinBatch, item);
          if (promptSpec.status !== "configured") {
            throw new Error(
              `任务提示词配置无效：${item.key}：${promptSpec.message || promptSpec.status}`,
            );
          }
          // The first, unclassified builder pass intentionally leaves the
          // prompt as a candidate.  Only a committed matching file may turn it
          // into a worker-visible final request.
          if (conditionMatching) {
            const finalPrompt = compileFinalBuiltinPrompt(
              promptSpec,
              conditionAssignment?.placeholderValues ?? [],
            );
            item.builtinRequest = {
              ...finalPrompt,
              referenceSnapshots: promptSpec.referenceImages.map((snapshot) => ({ ...snapshot })),
            };
            inputPayload.builtinRequest = item.builtinRequest;
          } else if (promptSpec.agentPlaceholderContract.items.length) {
            item.promptPreparationPlan = {
              version: promptSpec.agentPlaceholderContract.version,
              items: promptSpec.agentPlaceholderContract.items.map((entry) => ({ ...entry })),
            };
          }
        }
        item.inputFingerprint = sha256(JSON.stringify(inputPayload));
        items.push(item);
      }
      counts[sheetName] = assetOrder;
    }
  
    if (referenceRedrawMode && !items.length) {
      throw new Error(
        `没有找到可重绘的原图。请先确认“输出/资产图/分类/资产ID_资产名称.png”存在；本次缺少 ${skippedMissingSources.length} 项。`,
      );
    }
    if (conditionMatching) {
      const queueKeys = new Set(items
        .filter((item) => scopedKeys?.has(item.key))
        .map((item) => item.key));
      const matchingKeys = Object.keys(conditionMatching.items);
      const extraKeys = matchingKeys.filter((key) => !queueKeys.has(key));
      if (matchingKeys.length !== queueKeys.size || extraKeys.length > 0) {
        throw new Error(
          `提示词分支匹配项必须与当前出图队列逐项一致；多余或过期 key：${extraKeys.join(", ") || "存在未定位的遗漏项"}`,
        );
      }
    }
    if (scopedKeys) {
      const itemByKey = new Map(items.map((item) => [item.key, item]));
      const invalidScopeKeys = [...scopedKeys].filter((key) => {
        const item = itemByKey.get(key);
        return !item || !builtinSheetIsEnabled(selectedBuiltinBatch, item);
      });
      if (invalidScopeKeys.length) {
        throw new Error(`出图范围包含不存在或未启用的资产：${invalidScopeKeys.join(", ")}`);
      }
    }
  
  return { counts, items, skippedMissingSources, skippedPending };
}
