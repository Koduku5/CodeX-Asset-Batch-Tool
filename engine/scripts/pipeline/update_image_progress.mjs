import fs from "node:fs/promises";
import path from "node:path";
import {
  MAX_IMAGE_ATTEMPTS,
  assertSafeOutputPath,
  attemptEntryFor,
  builtinPromptBatchMatchesCatalog,
  builtinSheetIsEnabled,
  cleanText,
  isObject,
  makeAssetFingerprint,
  makeBuiltinPromptFingerprint,
  makeBuiltinPromptSpec,
  normalizeAttemptLedger,
  parseJsonText,
  readJsonFile,
  readProjectExecutionLease,
  readValidatedPngInfo,
  requirePipelineLock,
  releasePipelineLock,
  resolveImageOutputPath,
  validateBuiltinPromptBatch,
  validateBuiltinPromptDefinition,
  writeJsonAtomic,
} from "../lib/pipeline_runtime.mjs";
import { imageQueueScopeIsValid } from "../lib/image_queue_item_builder.mjs";
import { assertScopedConditionMatchingCurrent } from "../lib/image-job/queue-context.mjs";
import {
  removeFailedGenerationOutput,
  writeGenerationGalleryReceipt,
} from "../lib/image-job/gallery-receipt.mjs";
import {
  assertImageGenerationWorkerReceiptMatchesClaim,
  getImageGenerationReceiptPaths,
  readImageGenerationWorkerReceipt,
  removeImageGenerationWorkerReceipt,
} from "../lib/image-job/worker-receipt.mjs";
import {
  completeImageGenerationExecutionSession,
  parseImageProgressCommandArguments,
  renewImageGenerationExecutionSession,
} from "../lib/image-job/execution-session.mjs";
import { resolveScreenplayCacheRoot } from "../lib/screenplay-storage-layout.mjs";
import { screenplayStoragePaths } from "../lib/project-storage-layout.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
} from "../lib/imagegen-prompt-evidence.mjs";
import { validateFinalBuiltinRequest } from "../lib/image-job/final-request.mjs";

const maybeInjectCrash = (point) => {
  if (
    process.env.NODE_ENV === "test" &&
    cleanText(process.env.KA_PIPELINE_TEST_FAULT) === point
  ) {
    process.exit(86);
  }
};

const { skillRoot, key, status, executionId } = parseImageProgressCommandArguments(
  process.argv.slice(2),
);
const cacheDir = await resolveScreenplayCacheRoot(skillRoot);
const storage = screenplayStoragePaths(cacheDir);
const queuePath = storage.imageQueue;
const progressPath = storage.imageProgress;
const lockPath = storage.pipelineLock;
const builtinDefinitionPath = path.join(
  skillRoot,
  "assets",
  "图片生成",
  "内置imagegen字段.json",
);
const imageOutputRoot = path.join(skillRoot, "输出", "资产图");
const receiptPaths = getImageGenerationReceiptPaths(skillRoot, cacheDir);

const resolveImageOutput = (relativePath) =>
  resolveImageOutputPath(skillRoot, imageOutputRoot, relativePath);

const readPngInfo = async (filePath) => {
  const info = await readValidatedPngInfo(filePath);
  if (!info) throw new Error(`完成失败：输出不是完整有效的 PNG 文件：${filePath}`);
  return info;
};

const queue = await readJsonFile(queuePath, { label: "出图队列", retries: 2 });
if (
  !isObject(queue) ||
  ![4, 5].includes(queue.version) ||
  !Array.isArray(queue.items) ||
  !cleanText(queue.builtAt) ||
  !cleanText(queue.routingFingerprint) ||
  !cleanText(queue.eligibilityFingerprint)
) {
  throw new Error("出图队列尚未建立或结构无效，请先建立出图队列");
}
if (cleanText(queue.operation) && queue.operation !== "generate") {
  throw new Error("当前队列属于 API 参考图批量重绘，不能写入内置 image_gen 进度");
}
const matches = queue.items.filter((item) => item?.key === key);
if (matches.length !== 1) {
  throw new Error(matches.length ? `出图队列存在重复 key：${key}` : `任务不在当前出图队列：${key}`);
}
const item = matches[0];
const builtinPromptBatch = queue.builtinPromptBatch;
if (
  queue.version !== 5
  || !validateBuiltinPromptBatch(builtinPromptBatch)
  || !imageQueueScopeIsValid(queue.activeScope, {
    expectedVersion: 2,
    batchConfirmedAt: builtinPromptBatch.confirmedAt,
    items: queue.items,
    enabledSheets: builtinPromptBatch.enabledSheets,
  })
) {
  throw new Error("当前出图队列活动窗口无效，请重新准备所选类别");
}
const activeScopeKeys = new Set(queue.activeScope.itemKeys);
if (!activeScopeKeys.has(key)) {
  throw new Error(`任务不在当前内置出图活动窗口：${key}`);
}
if (!cleanText(item.inputFingerprint)) throw new Error(`任务缺少输入指纹：${key}`);
if (!cleanText(item.assetFingerprint) || item.assetFingerprint !== makeAssetFingerprint(item)) {
  throw new Error(`任务缺少有效的内置资产指纹：${key}`);
}
if (!/^[a-f0-9]{64}$/u.test(cleanText(item.assetInputFingerprint))) {
  throw new Error(`任务缺少有效的内置资产输入指纹：${key}`);
}
const progress = await readJsonFile(progressPath, {
  fallback: { version: 3, items: {} },
  label: "出图进度",
  retries: 2,
});
if (!isObject(progress)) throw new Error("出图进度顶层必须是对象");
if (!isObject(progress.items)) throw new Error("出图进度 items 必须是对象");

progress.version = 3;
progress.routingFingerprint = queue.routingFingerprint;
const savedPrevious = progress.items[key];
if (
  isObject(savedPrevious) &&
  savedPrevious.status === "generating" &&
  savedPrevious.backend === "api"
) {
  throw new Error(
    `任务 ${key} 是活动中的 API 远端任务；只能由 batch_generate_images.py 更新，禁止覆盖`,
  );
}
const previous =
  isObject(savedPrevious) &&
  savedPrevious.inputFingerprint === item.inputFingerprint &&
  savedPrevious.assetFingerprint === item.assetFingerprint &&
  savedPrevious.assetInputFingerprint === item.assetInputFingerprint
    ? savedPrevious
    : {};
if (previous.status !== "generating" || previous.backend !== "builtin"
  || !/^[a-f0-9]{64}$/u.test(cleanText(previous.builtinPromptFingerprint))) {
  throw new Error(`${status === "completed" ? "完成" : "失败"}写入失败：${key} 当前不是内置出图任务`);
}
let builtinPromptFingerprint = previous.builtinPromptFingerprint;
if (status === "completed") {
  assertScopedConditionMatchingCurrent(queue, activeScopeKeys);
  const builtinDefinitionRaw = await fs.readFile(builtinDefinitionPath, "utf8");
  const builtinDefinition = parseJsonText(builtinDefinitionRaw, "内置 image_gen 固定字段");
  if (!validateBuiltinPromptDefinition(builtinDefinition)) throw new Error("内置 image_gen 固定字段结构无效");
  if (!builtinPromptBatchMatchesCatalog(builtinPromptBatch)) throw new Error("内置 image_gen 当前活动风格路由已变化，请重新确认本批次配置");
  if (!builtinSheetIsEnabled(builtinPromptBatch, item)) throw new Error(`任务所属类型未在本批次勾选：${item.sheetName}`);
  const promptSpec = makeBuiltinPromptSpec(builtinDefinition, builtinPromptBatch, item);
  if (promptSpec.status !== "configured") {
    throw new Error(`任务提示词路由尚未配置：${promptSpec.styleId}/${item.sheetName}：${promptSpec.message || promptSpec.status}`);
  }
  if (promptSpec.referencePolicy === "required" && promptSpec.referenceImages.length === 0) {
    throw new Error(`任务缺少必填参考图片：${promptSpec.styleId}/${item.sheetName}`);
  }
  const finalRequest = queue.version === 5 ? item.builtinRequest : null;
  if (queue.version === 5 && !validateFinalBuiltinRequest(finalRequest)) {
    throw new Error(`完成写入失败：${key} 缺少已定稿的最终 Prompt`);
  }
  builtinPromptFingerprint = finalRequest?.promptFingerprint
    ?? makeBuiltinPromptFingerprint(item.assetFingerprint, promptSpec);
  if (previous.builtinPromptFingerprint !== builtinPromptFingerprint) {
    throw new Error(`完成写入失败：${key} 的内置提示词配置已变化，请重新建立队列`);
  }
}

const queueOutput = resolveImageOutput(item.outputPath);
await assertSafeOutputPath(imageOutputRoot, queueOutput.absolute);
const attemptLedger = normalizeAttemptLedger(savedPrevious);
const builtinAttempt = attemptEntryFor(
  attemptLedger,
  "builtin",
  builtinPromptFingerprint,
);
attemptLedger.builtin = builtinAttempt;
const previousAttempts = builtinAttempt.attempts;

const lock = await requirePipelineLock(lockPath, {
  kind: "image_generation",
  key: item.key,
  inputFingerprint: item.inputFingerprint,
  assetFingerprint: item.assetFingerprint,
  assetInputFingerprint: item.assetInputFingerprint,
  builtinPromptFingerprint,
});
if (!cleanText(lock.token)) {
  throw new Error("当前出图锁缺少释放令牌，禁止继续写入");
}
if (executionId && cleanText(lock.executionId) && executionId !== lock.executionId) {
  throw new Error("当前出图锁不属于指定的项目执行会话");
}
const projectExecutionId = executionId || cleanText(lock.executionId);
const executionSession = projectExecutionId
  ? await readProjectExecutionLease(cacheDir)
  : null;
if (
  projectExecutionId
  && (
    !executionSession
    || executionSession.owner !== "builtin-imagegen"
    || executionSession.executionId !== projectExecutionId
  )
) {
  throw new Error("内置 ImageGen 执行租约已丢失，禁止写入当前任务终态");
}
const workerReceipt = assertImageGenerationWorkerReceiptMatchesClaim({
  receipt: await readImageGenerationWorkerReceipt(receiptPaths),
  item,
  state: previous,
  requestedStatus: status,
});

let nextState;
let stopGenerationSession = false;
if (status === "completed") {
  const currentOutput = await readPngInfo(queueOutput.absolute);
  const baseline = previous.outputBaseline;
  if (!isObject(baseline) || typeof baseline.exists !== "boolean") {
    throw new Error(`完成失败：任务 ${key} 缺少生成前输出基线`);
  }
  if (
    baseline.exists &&
    baseline.size === currentOutput.size &&
    baseline.mtimeMs === currentOutput.mtimeMs &&
    baseline.sha256 === currentOutput.sha256
  ) {
    throw new Error(`完成失败：输出文件与生成前旧图完全相同：${item.outputPath}`);
  }
  const updatedAt = new Date().toISOString();
  const promptEvidence = previous.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
    ? assertImagegenPromptEvidenceMatchesClaim({
        evidence: await readImagegenPromptEvidence(receiptPaths.promptEvidencePath),
        claimType: "generation",
        claimId: item.key,
        nonce: workerReceipt.nonce,
        outputSha256: currentOutput.sha256,
      })
    : null;
  const gallery = await writeGenerationGalleryReceipt({
    skillRoot,
    item,
    outputSnapshot: currentOutput,
    usedPrompt: promptEvidence?.revisedPrompt ?? workerReceipt.usedPrompt,
    backend: "builtin",
    generationIdentity: workerReceipt.nonce,
  });
  maybeInjectCrash("after_generation_gallery_receipt");
  attemptLedger.builtin = {
    ...builtinAttempt,
    attempts: previousAttempts,
    lastError: "",
    updatedAt,
  };
  nextState = {
    status: "completed",
    backend: "builtin",
    attempts: previousAttempts,
    outputPath: queueOutput.relative,
    error: "",
    updatedAt,
    inputFingerprint: item.inputFingerprint,
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: item.assetInputFingerprint,
    builtinPromptFingerprint,
    ...(cleanText(previous.builtinGenerationSession)
      ? { builtinGenerationSession: cleanText(previous.builtinGenerationSession) }
      : {}),
    outputBaseline: baseline,
    workerReceiptNonce: previous.workerReceiptNonce,
    ...(previous.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? { promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION }
      : {}),
    file: {
      sha256: currentOutput.sha256,
      size: currentOutput.size,
      width: currentOutput.width,
      height: currentOutput.height,
    },
    galleryReceiptPath: gallery.path,
    finalizationToken: lock.token,
    attemptLedger,
  };
} else {
  const failure = cleanText(workerReceipt.error).slice(0, 2000);
  if (!failure) throw new Error("failed worker receipt 必须提供非空错误信息");
  // A failed receipt means the native worker has stopped and must not leave the
  // project session blocking Pause/Cancel. Keep a valid output for manual
  // inspection, but never promote it to a completed gallery image.
  stopGenerationSession = true;
  await removeFailedGenerationOutput({
    imageOutputRoot,
    outputPath: queueOutput.absolute,
    outputBaseline: previous.outputBaseline,
    preserveValidOutput: true,
  });
  const updatedAt = new Date().toISOString();
  attemptLedger.builtin = {
    ...builtinAttempt,
    attempts: previousAttempts,
    lastError: failure,
    updatedAt,
  };
  nextState = {
    status: "failed",
    backend: "builtin",
    attempts: previousAttempts,
    outputPath: queueOutput.relative,
    error: failure,
    updatedAt,
    inputFingerprint: item.inputFingerprint,
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: item.assetInputFingerprint,
    builtinPromptFingerprint,
    ...(cleanText(previous.builtinGenerationSession)
      ? { builtinGenerationSession: cleanText(previous.builtinGenerationSession) }
      : {}),
    finalizationToken: lock.token,
    retryable: previousAttempts < MAX_IMAGE_ATTEMPTS,
    terminal: previousAttempts >= MAX_IMAGE_ATTEMPTS,
    workerReceiptNonce: previous.workerReceiptNonce,
    ...(previous.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? { promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION }
      : {}),
    attemptLedger,
    ...(isObject(previous.outputBaseline) ? { outputBaseline: previous.outputBaseline } : {}),
  };
}

progress.items[key] = nextState;
await writeJsonAtomic(progressPath, progress);
maybeInjectCrash("after_generation_terminal_progress");
try {
  if (stopGenerationSession && projectExecutionId) {
    await completeImageGenerationExecutionSession(cacheDir, {
      executionId: projectExecutionId,
      token: executionSession.token,
    });
  } else {
    await renewImageGenerationExecutionSession(cacheDir, projectExecutionId);
  }
  await releasePipelineLock(lockPath, {
    token: lock.token,
    ...(projectExecutionId ? { executionId: projectExecutionId } : {}),
  });
} catch (releaseError) {
  let lockStillPresent = true;
  try {
    await fs.stat(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") lockStillPresent = false;
    else throw error;
  }
  if (lockStillPresent) {
    progress.items[key] = savedPrevious;
    try {
      await writeJsonAtomic(progressPath, progress);
    } catch (rollbackError) {
      throw new AggregateError(
        [releaseError, rollbackError],
        `任务 ${key} 已写入终态，但锁释放和进度回滚均失败；请保留 Cache 进行恢复`,
      );
    }
    throw new Error(`任务 ${key} 的锁释放失败，进度已恢复为 generating，可在旧进程停止后恢复`, {
      cause: releaseError,
    });
  }
}
maybeInjectCrash("after_generation_lock_release");

await removeImageGenerationWorkerReceipt(receiptPaths);
if (previous.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION) {
  await removeImagegenPromptEvidence({
    evidenceRoot: receiptPaths.workerCacheDir,
    evidencePath: receiptPaths.promptEvidencePath,
  });
}

console.log(JSON.stringify({ key, ...nextState }, null, 2));
