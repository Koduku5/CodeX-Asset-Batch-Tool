import path from "node:path";

import {
  assertStableProjectRootIdentity,
  isObject,
  readJsonFile,
  readStableProjectRootIdentity,
  resolveImageOutputPath,
} from "../pipeline_runtime.mjs";
import { imagegenPoolStatePath } from "../imagegen-pool-state.mjs";
import { withImagegenPoolTransaction } from "../imagegen-pool-transaction.mjs";
import { screenplayStoragePaths } from "../project-storage-layout.mjs";
import { resolveScreenplayCacheRoot } from "../screenplay-storage-layout.mjs";
import { loadImageJobQueueContext } from "./queue-context.mjs";

const pathsFor = async (root) => {
  const cacheDir = await resolveScreenplayCacheRoot(root);
  const storage = screenplayStoragePaths(cacheDir);
  return {
    cacheDir,
    storage,
    queuePath: storage.imageQueue,
    progressPath: storage.imageProgress,
    pendingPath: storage.pendingRecords,
    builtinDefinitionPath: path.join(root, "assets", "图片生成", "内置imagegen字段.json"),
    builtinReferenceRoot: path.join(root, "cache", "内置参考图"),
    viewerReferenceRoot: path.join(storage.builtinGeneration, "reference-views"),
    poolStatePath: imagegenPoolStatePath(storage.builtinGeneration),
    imageOutputRoot: path.join(root, "输出", "资产图"),
  };
};

export const openContext = async ({ root, onlyKey = "" }) => {
  const rootIdentity = await readStableProjectRootIdentity(root);
  const paths = await pathsFor(root);
  const context = await loadImageJobQueueContext({
    skillRoot: root,
    cacheDir: paths.cacheDir,
    onlyKey,
    queuePath: paths.queuePath,
    pendingPath: paths.pendingPath,
    builtinDefinitionPath: paths.builtinDefinitionPath,
    builtinReferenceRoot: paths.builtinReferenceRoot,
    viewerReferenceRoot: paths.viewerReferenceRoot,
    imageOutputRoot: paths.imageOutputRoot,
    resolveImageOutput: (relativePath) => resolveImageOutputPath(root, paths.imageOutputRoot, relativePath),
  });
  if (context.queue.version !== 5) {
    throw new Error("当前队列不是已准备的 v5 内置 ImageGen 请求；请先保存并准备所选类别");
  }
  await assertStableProjectRootIdentity(root, rootIdentity);
  return { ...paths, context, root, rootIdentity };
};

export const assertContextRootUnchanged = async (context) => (
  assertStableProjectRootIdentity(context.root, context.rootIdentity)
);

export const readProgress = async (progressPath, routingFingerprint) => {
  const progress = await readJsonFile(progressPath, {
    fallback: { version: 3, routingFingerprint, items: {} },
    label: "出图进度",
    retries: 2,
  });
  if (!isObject(progress) || !isObject(progress.items)) throw new Error("出图进度结构无效");
  if (progress.routingFingerprint && progress.routingFingerprint !== routingFingerprint) {
    throw new Error("出图进度不属于当前队列");
  }
  progress.version = 3;
  progress.routingFingerprint = routingFingerprint;
  return progress;
};

export const withQueueTransaction = async ({ context, storage, executionId, slot, operation }) => {
  await assertContextRootUnchanged(context);
  return withImagegenPoolTransaction({
    lockPath: storage.operationLock,
    lock: {
      kind: "image_generation_claim",
      key: `slot-${slot}`,
      executionId,
      leaseMode: "transient",
    },
    operation: async () => {
      await assertContextRootUnchanged(context);
      const result = await operation();
      await assertContextRootUnchanged(context);
      return result;
    },
    acquireTimeoutMessage: "出图队列短事务获取超时",
    releaseTimeoutMessage: "出图队列短事务释放超时",
  });
};

const stateIsClaimedBySlot = (state, executionId, slot) => (
  isObject(state)
  && state.status === "generating"
  && state.backend === "builtin"
  && state.workerExecutionId === executionId
  && state.workerSlot === slot
  && typeof state.workerReceiptNonce === "string"
);

export const findSlotClaim = ({ progress, executionId, slot, allowedKeys }) => {
  if (!(allowedKeys instanceof Set) || [...allowedKeys].some((key) => typeof key !== "string" || !key)) {
    throw new TypeError("槽位 claim 恢复缺少严格的活动范围");
  }
  let match = null;
  for (const [key, state] of Object.entries(progress.items)) {
    if (!stateIsClaimedBySlot(state, executionId, slot)) continue;
    if (!allowedKeys.has(key)) {
      throw new Error(`槽位 ${slot} 持有当前活动范围外的出图 claim：${key}；禁止普通恢复`);
    }
    if (match) throw new Error(`槽位 ${slot} 同时持有多个出图 claim`);
    match = { key, state };
  }
  return match;
};

export const hasExecutionClaim = ({ progress, executionId }) => Object.values(progress.items).some((state) => (
  isObject(state)
  && state.status === "generating"
  && state.backend === "builtin"
  && state.workerExecutionId === executionId
));

export const activeBuiltinClaimCount = (progress) => {
  let count = 0;
  for (const state of Object.values(progress.items)) {
    if (isObject(state) && state.status === "generating" && state.backend === "builtin") count += 1;
  }
  return count;
};

export const configuredConcurrencyFor = (context) => (
  Number.isInteger(context.builtinPromptBatch?.builtinConcurrency)
    ? context.builtinPromptBatch.builtinConcurrency
    : 3
);

export const sheetRoundRobin = ({ context, progress }) => {
  const itemKeys = Array.isArray(context.queue.activeScope?.itemKeys)
    ? context.queue.activeScope.itemKeys
    : [];
  const sheets = [];
  for (const key of itemKeys) {
    const sheetName = context.itemByKey?.get(key)?.sheetName;
    if (typeof sheetName === "string" && sheetName && !sheets.includes(sheetName)) {
      sheets.push(sheetName);
    }
  }
  if (sheets.length < 2) return { itemKeys, sheets, startSheetIndex: 0 };
  const saved = progress.builtinSheetRoundRobin;
  const matchesScope = isObject(saved)
    && Object.keys(saved).sort().join("\u0000") === [
      "version", "itemKeys", "nextSheetIndex"
    ].sort().join("\u0000")
    && saved.version === 2
    && Array.isArray(saved.itemKeys)
    && saved.itemKeys.length === itemKeys.length
    && saved.itemKeys.every((key, index) => key === itemKeys[index])
    && Number.isInteger(saved.nextSheetIndex);
  const startSheetIndex = matchesScope
    ? ((saved.nextSheetIndex % sheets.length) + sheets.length) % sheets.length
    : 0;
  return { itemKeys, sheets, startSheetIndex };
};

export const advanceSheetRoundRobin = ({ progress, rotation, item }) => {
  if (rotation.sheets.length < 2) {
    delete progress.builtinSheetRoundRobin;
    return;
  }
  const claimedSheetIndex = rotation.sheets.indexOf(item.sheetName);
  if (claimedSheetIndex < 0) return;
  progress.builtinSheetRoundRobin = {
    version: 2,
    itemKeys: [...rotation.itemKeys],
    nextSheetIndex: (claimedSheetIndex + 1) % rotation.sheets.length,
  };
};
