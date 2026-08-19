import {
  acquirePipelineLock,
  canonicalSha256,
  readJsonFile,
  releasePipelineLock,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  MAX_IMAGE_REVISION_QUEUE_ITEMS,
  REVISION_BATCH_ID_PATTERN,
} from "./constants.mjs";
import {
  assertRevisionOutputAbsent,
  assertRevisionSourceUnchanged,
  ensureRevisionOutputParent,
  readProjectRootIdentity,
} from "./file-contracts.mjs";
import {
  ensureImageRevisionCache,
  getImageRevisionPaths,
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import {
  createImageRevisionQueueItems,
  makeImageRevisionInputFingerprint,
  makeEmptyImageRevisionQueue,
  validateImageRevisionQueue,
  validateImageRevisionQueueItem,
} from "./queue-contracts.mjs";

export const readImageRevisionQueue = async (pathsOrRoot) => {
  const paths = typeof pathsOrRoot === "string"
    ? getImageRevisionPaths(pathsOrRoot)
    : pathsOrRoot;
  await ensureImageRevisionCache(paths);
  const raw = await readJsonFile(paths.queuePath, {
    fallback: makeEmptyImageRevisionQueue(),
    label: "图片返修队列",
    retries: 2,
  });
  return validateImageRevisionQueue(raw);
};

export const assertQueuedRevisionInputsCurrent = async (paths, item) => {
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  try {
    await assertRevisionSourceUnchanged(paths, item, source);
  } catch (cause) {
    const error = new Error("返修源图在队列提交前发生变化", { cause });
    error.code = "REVISION_SOURCE_CHANGED";
    throw error;
  }
  await ensureRevisionOutputParent(paths, output);
  await assertRevisionOutputAbsent(paths, output);
  return { source, output };
};

const sameItems = (left, right) =>
  canonicalSha256(left) === canonicalSha256(right);

export const appendImageRevisionQueueItems = async ({ skillRoot, batchId, items }) => {
  if (!REVISION_BATCH_ID_PATTERN.test(batchId)) throw new Error("返修 batchId 无效");
  if (!Array.isArray(items) || items.length < 1) throw new Error("返修批次没有队列项");
  const normalized = items.map(validateImageRevisionQueueItem);
  if (normalized.some((item) => item.batchId !== batchId)) {
    throw new Error("返修批次 ID 与队列项不一致");
  }
  const paths = getImageRevisionPaths(skillRoot);
  await ensureImageRevisionCache(paths);
  const lock = await acquirePipelineLock(paths.queueMutationLockPath, {
    kind: "image_revision_queue_mutation",
    key: batchId,
    leaseMode: "transient",
  });
  try {
    const queue = await readImageRevisionQueue(paths);
    const existingBatch = queue.items.filter((item) => item.batchId === batchId);
    if (existingBatch.length) {
      if (sameItems(existingBatch, normalized)) return { queue, batchId, items: existingBatch, reused: true };
      throw new Error(`返修 batchId 已存在且内容不同：${batchId}`);
    }
    const existingIds = new Set(queue.items.map((item) => item.imageId));
    if (normalized.some((item) => existingIds.has(item.imageId))) {
      throw new Error("返修队列已存在相同 imageId");
    }
    if (queue.items.length + normalized.length > MAX_IMAGE_REVISION_QUEUE_ITEMS) {
      throw new Error(`图片返修队列超过 ${MAX_IMAGE_REVISION_QUEUE_ITEMS} 项上限，请先归档`);
    }
    for (const item of normalized) await assertQueuedRevisionInputsCurrent(paths, item);
    const next = validateImageRevisionQueue({
      version: queue.version,
      kind: queue.kind,
      updatedAt: new Date().toISOString(),
      items: [...queue.items, ...normalized],
    });
    await writeJsonAtomic(paths.queuePath, next);
    return { queue: next, batchId, items: normalized, reused: false };
  } finally {
    await releasePipelineLock(paths.queueMutationLockPath, { token: lock.token });
  }
};

export const enqueueImageRevisionBatch = async ({ skillRoot, batchId, requests, now }) => {
  const built = await createImageRevisionQueueItems({ skillRoot, batchId, requests, now });
  return appendImageRevisionQueueItems({
    skillRoot,
    batchId: built.batchId,
    items: built.items,
  });
};

export const settlePromptRedrawPreparation = async ({
  skillRoot,
  imageId,
  expectedProjectRootIdentity = null,
  expectedInputFingerprint = null,
  result = null,
  error = null,
}) => {
  const paths = getImageRevisionPaths(skillRoot);
  await ensureImageRevisionCache(paths);
  const lock = await acquirePipelineLock(paths.queueMutationLockPath, {
    kind: "image_revision_queue_mutation",
    key: imageId,
    leaseMode: "transient",
  });
  try {
    if (expectedProjectRootIdentity !== null
      && await readProjectRootIdentity(paths) !== expectedProjectRootIdentity) {
      throw new Error("返修项目根身份已变化，禁止写入准备结果");
    }
    const queue = await readImageRevisionQueue(paths);
    const index = queue.items.findIndex((item) => item.imageId === imageId);
    const current = queue.items[index];
    if (!current || current.operation !== "prompt_redraw") {
      throw new Error("Prompt 重绘准备项不存在");
    }
    if (expectedInputFingerprint !== null && current.inputFingerprint !== expectedInputFingerprint) {
      throw new Error("Prompt 重绘准备项已变化，禁止写入旧结果");
    }
    if (current.preparation.status !== "preparing") return current;
    if (!error && (typeof result?.submittedPrompt !== "string" || !result.submittedPrompt.trim())) {
      throw new Error("SDK Prompt 重绘准备没有返回最终 Prompt");
    }
    const nextPreparation = error
      ? {
          status: "preparation_failed", source: "", promptFingerprint: "", diff: "",
          error: String(error?.message || error).replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 2_000) || "SDK 准备失败",
        }
      : {
          status: "ready",
          source: result?.source === "historical_prompt" ? "historical_prompt" : "reconstructed_from_image",
          promptFingerprint: canonicalSha256(result?.submittedPrompt),
          diff: typeof result?.diff === "string" ? result.diff.slice(0, 32_000) : "",
          error: "",
        };
    const draft = {
      ...current,
      effectivePrompt: error ? "" : result?.submittedPrompt,
      preparation: nextPreparation,
    };
    const nextItem = validateImageRevisionQueueItem({
      ...draft,
      inputFingerprint: makeImageRevisionInputFingerprint(draft),
    });
    const items = [...queue.items];
    items[index] = nextItem;
    const nextQueue = validateImageRevisionQueue({
      version: queue.version,
      kind: queue.kind,
      updatedAt: new Date().toISOString(),
      items,
    });
    if (expectedProjectRootIdentity !== null
      && await readProjectRootIdentity(paths) !== expectedProjectRootIdentity) {
      throw new Error("返修项目根身份在准备结果写入前发生变化");
    }
    await writeJsonAtomic(paths.queuePath, nextQueue);
    return nextItem;
  } finally {
    await releasePipelineLock(paths.queueMutationLockPath, { token: lock.token });
  }
};

export const retryFailedPromptRedrawPreparations = async ({ skillRoot, batchId }) => {
  if (!REVISION_BATCH_ID_PATTERN.test(batchId)) throw new Error("返修 batchId 无效");
  const paths = getImageRevisionPaths(skillRoot);
  await ensureImageRevisionCache(paths);
  const lock = await acquirePipelineLock(paths.queueMutationLockPath, {
    kind: "image_revision_queue_mutation",
    key: batchId,
    leaseMode: "transient",
  });
  try {
    const queue = await readImageRevisionQueue(paths);
    const retried = [];
    const items = queue.items.map((current) => {
      if (current.batchId !== batchId
        || current.operation !== "prompt_redraw"
        || current.preparation.status !== "preparation_failed") return current;
      const draft = {
        ...current,
        effectivePrompt: "",
        preparation: {
          status: "preparing", source: "", promptFingerprint: "", diff: "", error: "",
        },
      };
      const next = validateImageRevisionQueueItem({
        ...draft,
        inputFingerprint: makeImageRevisionInputFingerprint(draft),
      });
      retried.push(next);
      return next;
    });
    if (!retried.length) return { queue, items: [] };
    const nextQueue = validateImageRevisionQueue({
      version: queue.version,
      kind: queue.kind,
      updatedAt: new Date().toISOString(),
      items,
    });
    await writeJsonAtomic(paths.queuePath, nextQueue);
    return { queue: nextQueue, items: retried };
  } finally {
    await releasePipelineLock(paths.queueMutationLockPath, { token: lock.token });
  }
};
