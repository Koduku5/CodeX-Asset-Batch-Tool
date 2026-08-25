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
  selectedBuiltinBatch,
  skillRoot,
}) {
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
        let conditionAssignment = null;
        if (conditionMatching && builtinSelected) {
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
        const inputPayload = {
            sheetName,
            assetId,
            assetName,
            productionNotes,
            prompt,
            routeFingerprint: routeFingerprints.get(sheetName),
            ...(rebuildEpoch ? { generationEpoch: rebuildEpoch } : {}),
            ...(conditionAssignment ? { conditionAssignment } : {}),
        };
        if (referenceRedrawMode) {
          Object.assign(inputPayload, {
            operation: "reference_redraw",
            references,
            referenceSnapshots,
          });
        }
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
        .filter((item) => builtinSheetIsEnabled(selectedBuiltinBatch, item))
        .map((item) => item.key));
      const matchingKeys = Object.keys(conditionMatching.items);
      const extraKeys = matchingKeys.filter((key) => !queueKeys.has(key));
      if (matchingKeys.length !== queueKeys.size || extraKeys.length > 0) {
        throw new Error(
          `提示词分支匹配项必须与当前出图队列逐项一致；多余或过期 key：${extraKeys.join(", ") || "存在未定位的遗漏项"}`,
        );
      }
    }
  
  return { counts, items, skippedMissingSources, skippedPending };
}
