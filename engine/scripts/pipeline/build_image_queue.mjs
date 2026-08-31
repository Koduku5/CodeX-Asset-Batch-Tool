import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import {
  acquirePipelineLock,
  assertSafeOutputPath,
  attemptEntryFor,
  builtinPromptBatchMatchesCatalog,
  builtinPromptPresetMatchesCatalog,
  canonicalSha256,
  cleanText,
  getBuiltinCatalogFingerprint,
  getConditionModuleRegistryFingerprint,
  hasExactKeys,
  isObject,
  normalizeAttemptLedger,
  parseJsonText,
  readJsonFile,
  releasePipelineLock,
  sha256,
  validateApiPromptBatch,
  validateBuiltinPromptBatch,
  validateBuiltinPromptDefinition,
  validateBuiltinPromptPreset,
  validateImageRoutes,
  writeJsonAtomic,
} from "../lib/pipeline_runtime.mjs";
import {
  externalAssetRecordsFromBuiltQueue,
  externalAssetRegistrationBinding,
  readCurrentFormalAssetRecords,
  readExplicitAssetTableRegistration,
  readOrderedAssetRecords
} from "../lib/image_queue_asset_source.mjs";
import {
  makeApiRouteFingerprints,
  readRequestedApiPromptTemplates,
} from "../lib/image_queue_prompt_builder.mjs";
import {
  buildImageQueueItems,
  classificationFailuresAreValid,
  imageQueueScopeIsValid,
  makeImageQueueClassificationBinding,
  makeImageQueueClassificationBindingFingerprint,
  makeImageQueueScopeCandidates,
} from "../lib/image_queue_item_builder.mjs";
import {
  assertFrozenCandidateItemsCurrent,
  createOrReadFrozenCandidateSnapshot,
  readFrozenCandidateSnapshot,
} from "../lib/image_queue_candidate_snapshot.mjs";
import {
  buildPreservedProgressItems,
  countActiveCompatibleApiTasks,
} from "../lib/image_queue_progress.mjs";
import { assertImageQueueByteSize } from "../lib/image_queue_limits.mjs";
import { recoverCompletedBuiltinProgressFromGallery } from "../lib/image_queue_gallery_recovery.mjs";
import { validateFinalBuiltinRequest } from "../lib/image-job/final-request.mjs";
import { resolveScreenplayCacheRoot } from "../lib/screenplay-storage-layout.mjs";
import { screenplayStoragePaths } from "../lib/project-storage-layout.mjs";

const args = process.argv.slice(2);
const optionArgs = args.slice(1);
const assetTableOptions = optionArgs.filter((value) => value.startsWith("--asset-table-json="));
const allowedOptions = new Set([
  "--api-prompts-env",
  "--freeze-candidates-env",
  "--reference-redraw",
  "--scope-env",
]);
if (
  args.length < 1 ||
  assetTableOptions.length > 1 ||
  optionArgs.some((value) => !allowedOptions.has(value) && !value.startsWith("--asset-table-json=")) ||
  new Set(optionArgs).size !== optionArgs.length ||
  assetTableOptions.some((value) => value === "--asset-table-json=")
) {
  throw new Error(
    "用法：node build_image_queue.mjs <skill-root> [--asset-table-json=<absolute-path>] [--api-prompts-env] [--freeze-candidates-env|--scope-env] [--reference-redraw]",
  );
}
const assetTableJsonPath = assetTableOptions.length
  ? assetTableOptions[0].slice("--asset-table-json=".length)
  : null;
if (assetTableJsonPath !== null && !path.isAbsolute(assetTableJsonPath)) {
  throw new Error("--asset-table-json 必须使用绝对路径");
}
const assetTableMode = assetTableJsonPath !== null;
const apiPromptMode = optionArgs.includes("--api-prompts-env");
const freezeCandidateMode = optionArgs.includes("--freeze-candidates-env");
const referenceRedrawMode = optionArgs.includes("--reference-redraw");
const scopeEnvironmentMode = optionArgs.includes("--scope-env");
if (referenceRedrawMode && !apiPromptMode) {
  throw new Error("参考图批量重绘必须同时使用 --api-prompts-env");
}
if (referenceRedrawMode && scopeEnvironmentMode) {
  throw new Error("API 参考图批量重绘不接受内置出图冻结范围");
}
if (freezeCandidateMode && (referenceRedrawMode || scopeEnvironmentMode)) {
  throw new Error("冻结候选发现不能与参考图重绘或范围建队同时执行");
}
if (assetTableMode && (freezeCandidateMode || referenceRedrawMode || scopeEnvironmentMode)) {
  throw new Error("根据资产表建立批量队列不能同时执行冻结候选、参考图重绘或范围建队");
}

const MAX_SCOPE_ENV_BYTES = 1024 * 1024;
const readCanonicalEnvironmentJson = (name, label) => {
  const encoded = process.env[name];
  if (typeof encoded !== "string" || !encoded || encoded !== encoded.trim()) {
    throw new Error(`${label}缺少严格的 ${name}`);
  }
  if (encoded.length > Math.ceil(MAX_SCOPE_ENV_BYTES * 4 / 3) + 4
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) {
    throw new Error(`${name} 不是有界的标准 Base64`);
  }
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_SCOPE_ENV_BYTES || bytes.toString("base64") !== encoded) {
    throw new Error(`${name} 不是规范的标准 Base64`);
  }
  let decoded;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`${name} 不是有效 UTF-8`, { cause: error });
  }
  return parseJsonText(decoded, label);
};

const readExplicitScope = () => scopeEnvironmentMode
  ? readCanonicalEnvironmentJson("KA_IMAGE_QUEUE_SCOPE_B64", "内置出图冻结范围")
  : null;

const readCandidateSnapshotContext = () => (
  freezeCandidateMode || scopeEnvironmentMode
    ? readCanonicalEnvironmentJson(
        "KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64",
        freezeCandidateMode ? "冻结候选请求" : "冻结候选引用",
      )
    : null
);

const EXPLICIT_BUILTIN_PRESET_ENV = "KA_IMAGE_QUEUE_EXPLICIT_BUILTIN_PRESET_B64";
const hasExplicitBuiltinPresetEnvironment = Object.hasOwn(
  process.env,
  EXPLICIT_BUILTIN_PRESET_ENV,
);
if (hasExplicitBuiltinPresetEnvironment && !freezeCandidateMode) {
  throw new Error("显式内置提示词预设只能用于 --freeze-candidates-env");
}

const readExplicitBuiltinPreset = () => {
  if (!hasExplicitBuiltinPresetEnvironment) return null;
  const preset = readCanonicalEnvironmentJson(
    EXPLICIT_BUILTIN_PRESET_ENV,
    "显式内置提示词预设",
  );
  if (!validateBuiltinPromptPreset(preset) || !builtinPromptPresetMatchesCatalog(preset)) {
    throw new Error("显式内置提示词预设结构无效或与当前 Prompt Catalog 不一致");
  }
  return preset;
};

const hasOnlyKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");

const validCanonicalTimestamp = (value) => typeof value === "string"
  && value.length <= 64
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const validateFreezeCandidateRequest = (value) => {
  if (!hasOnlyKeys(value, [
    "version", "runId", "batchConfirmedAt", "batchFingerprint", "completionPolicy",
    "generationLimit", "enabledSheets", "analysisConcurrency", "createdAt",
  ])
    || value.version !== 1
    || !validCanonicalTimestamp(value.batchConfirmedAt)
    || !validCanonicalTimestamp(value.createdAt)) {
    throw new Error("冻结候选请求结构无效");
  }
  return value;
};

const validateCandidateSnapshotReference = (value) => {
  if (!hasOnlyKeys(value, [
    "version", "runId", "batchConfirmedAt", "batchFingerprint",
    "candidateFingerprint", "scopeStartCursor",
  ])
    || value.version !== 1
    || !validCanonicalTimestamp(value.batchConfirmedAt)
    || !Number.isSafeInteger(value.scopeStartCursor)
    || value.scopeStartCursor < 0) {
    throw new Error("冻结候选引用结构无效");
  }
  return value;
};

const sameScopeTuple = (left, right) => Boolean(
  left
  && right
  && left.batchConfirmedAt === right.batchConfirmedAt
  && left.hasMore === right.hasMore
  && left.cursor === right.cursor
  && left.candidateFingerprint === right.candidateFingerprint
  && Array.isArray(left.itemKeys)
  && Array.isArray(right.itemKeys)
  && left.itemKeys.length === right.itemKeys.length
  && left.itemKeys.every((key, index) => key === right.itemKeys[index])
);

const snapshotCandidateIsEligible = (snapshot, candidate) => (
  snapshot.completionPolicy === "rebuild"
  || (!candidate.hasValidCurrentImage && candidate.integrityState !== "integrity_blocked")
);

const assertScopeMatchesFrozenSnapshot = ({ scope, scopeStartCursor, snapshot }) => {
  if (!Number.isSafeInteger(scopeStartCursor)
    || scopeStartCursor < 0
    || scopeStartCursor > scope.cursor
    || scope.cursor > snapshot.candidates.length) {
    throw new Error("内置出图冻结范围游标越出候选快照");
  }
  if (snapshot.completionPolicy === "rebuild"
    && snapshot.generationLimit > 0
    && (scopeStartCursor !== 0
      || scope.cursor !== Math.min(snapshot.generationLimit, snapshot.candidates.length))) {
    throw new Error("有限 rebuild 范围必须固定为冻结候选的前 N 项");
  }
  const expectedKeys = snapshot.candidates
    .slice(scopeStartCursor, scope.cursor)
    .filter((candidate) => snapshotCandidateIsEligible(snapshot, candidate))
    .map((candidate) => candidate.key);
  if (expectedKeys.length !== scope.itemKeys.length
    || expectedKeys.some((key, index) => key !== scope.itemKeys[index])) {
    throw new Error("内置出图冻结范围不是候选快照对应游标区间");
  }
  const fixedFiniteRebuild = snapshot.completionPolicy === "rebuild"
    && snapshot.generationLimit > 0;
  const expectedHasMore = !fixedFiniteRebuild && snapshot.candidates
    .slice(scope.cursor)
    .some((candidate) => snapshotCandidateIsEligible(snapshot, candidate));
  if (scope.hasMore !== expectedHasMore) {
    throw new Error("内置出图冻结范围 hasMore 与候选快照不一致");
  }
};

const preservePriorFinalizedInactiveItems = ({
  items,
  previousQueue,
  selectedBuiltinBatch,
  scopeItemKeys,
}) => {
  if (previousQueue?.version !== 5
    || previousQueue?.builtinPromptBatch?.confirmedAt !== selectedBuiltinBatch?.confirmedAt
    || !Array.isArray(previousQueue.items)
    || !Array.isArray(scopeItemKeys)) return items;
  const activeKeys = new Set(scopeItemKeys);
  const priorByKey = new Map(previousQueue.items.map((item) => [item?.key, item]));
  for (const item of items) {
    if (activeKeys.has(item.key)) continue;
    const prior = priorByKey.get(item.key);
    if (!isObject(prior)
      || prior.assetFingerprint !== item.assetFingerprint
      || prior.assetInputFingerprint !== item.assetInputFingerprint
      || !/^[a-f0-9]{64}$/u.test(cleanText(prior.inputFingerprint))
      || !Array.isArray(prior.selectedConditionModuleIds)
      || prior.selectedConditionModuleIds.some((id) => !cleanText(id))
      || new Set(prior.selectedConditionModuleIds).size !== prior.selectedConditionModuleIds.length
      || !validateFinalBuiltinRequest(prior.builtinRequest)) continue;
    item.selectedConditionModuleIds = [...prior.selectedConditionModuleIds];
    item.builtinRequest = structuredClone(prior.builtinRequest);
    item.inputFingerprint = prior.inputFingerprint;
  }
  return items;
};

const readPriorStageScope = (queue) => {
  if (!isObject(queue)) return null;
  const hasPreparationScope = Object.hasOwn(queue, "preparationScope");
  const hasActiveScope = Object.hasOwn(queue, "activeScope");
  if (hasPreparationScope && hasActiveScope) {
    throw new Error("旧出图队列同时包含 preparationScope 与 activeScope，阶段身份冲突");
  }
  if (!hasPreparationScope && !hasActiveScope) return null;
  const batch = queue.builtinPromptBatch;
  if (!isObject(batch)) {
    throw new Error("旧出图队列包含冻结范围但缺少绑定的内置提示词批次");
  }
  if (queue.version === 4) {
    if (!hasPreparationScope || hasActiveScope) {
      throw new Error("旧 v4 出图队列只能包含 preparationScope v1");
    }
    if (!imageQueueScopeIsValid(queue.preparationScope, {
      expectedVersion: 1,
      batchConfirmedAt: batch.confirmedAt,
      items: queue.items,
      enabledSheets: batch.enabledSheets,
    })) {
      throw new Error("旧 v4 出图队列的 preparationScope v1 无效");
    }
    return queue.preparationScope;
  }
  if (queue.version === 5) {
    if (!hasActiveScope || hasPreparationScope) {
      throw new Error("旧 v5 出图队列只能包含 activeScope v2");
    }
    if (!imageQueueScopeIsValid(queue.activeScope, {
      expectedVersion: 2,
      batchConfirmedAt: batch.confirmedAt,
      items: queue.items,
      enabledSheets: batch.enabledSheets,
    })) {
      throw new Error("旧 v5 出图队列的 activeScope v2 无效");
    }
    return queue.activeScope;
  }
  throw new Error("只有 v4/v5 出图队列可以持有内置出图冻结范围");
};

const skillRoot = path.resolve(args[0]);
const cacheDir = await resolveScreenplayCacheRoot(skillRoot);
const storage = screenplayStoragePaths(cacheDir);
const candidateSnapshotContext = readCandidateSnapshotContext();
const explicitBuiltinPreset = readExplicitBuiltinPreset();
const queuePath = storage.imageQueue;
const progressPath = storage.imageProgress;
const lockPath = storage.pipelineLock;
const routesPath = path.join(skillRoot, "assets", "图片生成", "出图路由.json");
const builtinDefinitionPath = path.join(
  skillRoot,
  "assets",
  "图片生成",
  "内置imagegen字段.json",
);
const builtinPresetPath = storage.builtinPromptPreset;
const conditionMatchingPath = storage.promptBranchMatches;
const imageOutputRoot = path.join(skillRoot, "输出", "资产图");
const redrawBaseRoot = path.join(imageOutputRoot, "API重绘");
let redrawOutputRoot = redrawBaseRoot;

const resolveOutputFolder = (folderName) => {
  if (!cleanText(folderName)) throw new Error("出图目录为空");
  const resolved = path.resolve(imageOutputRoot, folderName);
  const relative = path.relative(imageOutputRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`出图目录越出 输出/资产图：${folderName}`);
  }
  return resolved;
};

const resolveRedrawOutputFolder = (folderName) => {
  if (!cleanText(folderName)) throw new Error("API 重绘目录为空");
  const resolved = path.resolve(redrawOutputRoot, folderName);
  const relative = path.relative(redrawOutputRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`API 重绘目录越出 输出/资产图/API重绘：${folderName}`);
  }
  return resolved;
};

const safeFilePart = (value) => {
  const cleaned = cleanText(value)
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 100);
  return cleaned || "未命名资产";
};

const lock = await acquirePipelineLock(lockPath, {
  kind: "queue_build",
  key: "image_queue",
  leaseMode: "transient",
});

try {
  const previousQueue = await readJsonFile(queuePath, {
    fallback: null,
    label: "旧出图队列",
  });
  const sheetOrder = ["角色", "生物", "群演", "场景", "道具"];
  const explicitAssetRegistration = assetTableMode
    ? await readExplicitAssetTableRegistration(assetTableJsonPath, sheetOrder)
    : null;
  const priorExternalQueueSource = assetTableMode
    ? null
    : externalAssetRecordsFromBuiltQueue(previousQueue, sheetOrder);
  const formalAssetSource = explicitAssetRegistration || priorExternalQueueSource
    ? null
    : await readCurrentFormalAssetRecords(cacheDir, sheetOrder);
  const assetSource = explicitAssetRegistration
    ? {
        kind: 'external',
        sha256: explicitAssetRegistration.sha256,
        binding: externalAssetRegistrationBinding(explicitAssetRegistration, sheetOrder),
        recordsBySheet: await readOrderedAssetRecords(cacheDir, sheetOrder, {
          externalRegistration: explicitAssetRegistration
        })
      }
    : priorExternalQueueSource
      ? {
          kind: 'external',
          sha256: priorExternalQueueSource.binding.sha256,
          binding: priorExternalQueueSource.binding,
          recordsBySheet: priorExternalQueueSource.recordsBySheet
        }
      : {
          kind: 'formal',
          sha256: formalAssetSource.sha256,
          binding: null,
          recordsBySheet: formalAssetSource.recordsBySheet
        };
  const previousProgress = await readJsonFile(progressPath, {
    fallback: { version: 3, items: {} },
    label: "出图进度",
  });
  if (!isObject(previousProgress)) throw new Error("出图进度顶层必须是对象");
  if (!isObject(previousProgress.items)) throw new Error("出图进度 items 必须是对象");

  const builtinDefinitionRaw = await fs.readFile(builtinDefinitionPath, "utf8");
  const builtinDefinition = parseJsonText(builtinDefinitionRaw, "内置 image_gen 固定字段");
  if (!validateBuiltinPromptDefinition(builtinDefinition)) {
    throw new Error(`内置 image_gen 固定字段结构无效：${builtinDefinitionPath}`);
  }
  let builtinPreset = explicitBuiltinPreset;
  if (!explicitBuiltinPreset) {
    try {
      const builtinPresetRaw = await fs.readFile(builtinPresetPath, "utf8");
      const parsedPreset = parseJsonText(builtinPresetRaw, "内置提示词预设");
      if (
        validateBuiltinPromptPreset(parsedPreset) &&
        builtinPromptPresetMatchesCatalog(parsedPreset)
      ) {
        builtinPreset = parsedPreset;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  const routesRaw = await fs.readFile(routesPath, "utf8");
  const config = parseJsonText(routesRaw, "出图路由");
  if (!validateImageRoutes(config)) {
    throw new Error(`无效的出图路由配置：${routesPath}；必须固定包含角色、生物、群演、场景、道具五个 Sheet`);
  }
  const requestedApiPromptTemplates = readRequestedApiPromptTemplates({
    enabled: apiPromptMode,
    encoded: process.env.KA_API_PROMPT_TEMPLATES_B64,
    sheetOrder: config.sheetOrder,
  });
  const routingResourceFingerprints = {
    [path.relative(skillRoot, routesPath).split(path.sep).join("/")]: sha256(routesRaw),
  };
  for (const sheetName of config.sheetOrder) {
    const route = config.routes[sheetName];
    if (!isObject(route) || !cleanText(route.outputFolder)) {
      throw new Error(`Sheet ${sheetName} 缺少完整路由配置`);
    }
    resolveOutputFolder(route.outputFolder);
  }
  const routingFingerprint = sha256(routesRaw);

  const eligibilityFingerprint = `${assetSource.kind}:${assetSource.sha256}`;

  const previousBuiltinBatch = previousQueue?.builtinPromptBatch;
  const reusablePreviousBuiltinBatch =
    validateBuiltinPromptBatch(previousBuiltinBatch) &&
    builtinPromptBatchMatchesCatalog(previousBuiltinBatch)
      ? previousBuiltinBatch
      : null;
  const presetBuiltinBatch = builtinPreset;
  const selectedBuiltinBatch = assetTableMode ? null : explicitBuiltinPreset ?? (
    presetBuiltinBatch &&
    (!reusablePreviousBuiltinBatch ||
      Date.parse(presetBuiltinBatch.confirmedAt) >=
        Date.parse(reusablePreviousBuiltinBatch.confirmedAt))
      ? presetBuiltinBatch
      : reusablePreviousBuiltinBatch
  );

  let conditionMatching = null;
  if (!freezeCandidateMode && !assetTableMode) {
    try {
      const conditionMatchingRaw = await fs.readFile(conditionMatchingPath, "utf8");
      const parsed = parseJsonText(conditionMatchingRaw, "提示词分支匹配");
      const legacyMatching = hasExactKeys(parsed, [
        "version",
        "catalogFingerprint",
        "conditionRegistryFingerprint",
        "items",
      ]) && [1, 2].includes(parsed.version) && isObject(parsed.items);
      const scopedFailureMatching = hasExactKeys(parsed, [
        "version",
        "catalogFingerprint",
        "conditionRegistryFingerprint",
        "binding",
        "items",
        "classificationFailures",
      ])
        && parsed.version === 3
        && isObject(parsed.items)
        && hasOnlyKeys(parsed.binding, ["version", "candidateSnapshot", "activeScope"])
        && parsed.binding.version === 1
        && classificationFailuresAreValid(parsed.classificationFailures);
      if (!legacyMatching && !scopedFailureMatching) {
        throw new Error("提示词分支匹配必须使用严格 v1/v2 或窗口绑定 v3 协议");
      }
      if (
        parsed.catalogFingerprint !== getBuiltinCatalogFingerprint() ||
        parsed.conditionRegistryFingerprint !== getConditionModuleRegistryFingerprint()
      ) {
        throw new Error("提示词分支匹配使用了过期 Prompt Catalog 或分支注册表");
      }
      if (!selectedBuiltinBatch) {
        throw new Error("存在提示词分支匹配时，必须先确认内置 image_gen 风格、生成类型与参考图方式");
      }
      if (referenceRedrawMode) {
        throw new Error("API 参考图批量重绘不允许携带内置 Prompt Catalog 分支匹配");
      }
      conditionMatching = legacyMatching
        ? { ...parsed, classificationFailures: [] }
        : parsed;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const explicitScope = readExplicitScope();
  const scopedBuiltinBatch = referenceRedrawMode ? null : selectedBuiltinBatch;
  readPriorStageScope(previousQueue);
  if (freezeCandidateMode && !scopedBuiltinBatch) {
    throw new Error("冻结候选必须绑定已确认的内置提示词批次");
  }
  if (explicitScope && !scopedBuiltinBatch) {
    throw new Error("内置出图冻结范围不能绑定到未确认提示词批次的队列");
  }
  const targetScopeVersion = conditionMatching ? 2 : 1;
  let frozenScope = null;
  if (scopedBuiltinBatch && !freezeCandidateMode) {
    if (explicitScope) {
      if (!imageQueueScopeIsValid(explicitScope, {
        expectedVersion: targetScopeVersion,
        batchConfirmedAt: scopedBuiltinBatch.confirmedAt,
      })) {
        throw new Error("显式内置出图冻结范围结构、版本或批次时间无效");
      }
      frozenScope = explicitScope;
    } else {
      throw new Error(
        "当前内置出图批次缺少显式冻结范围；必须由批次协调器使用 --scope-env 注入，禁止默认复用磁盘上的旧范围",
      );
    }
  }
  const selectedBatchFingerprint = scopedBuiltinBatch
    ? canonicalSha256(scopedBuiltinBatch)
    : null;
  let frozenCandidateSnapshot = null;
  let candidateSnapshotReference = null;
  if (freezeCandidateMode) {
    const request = validateFreezeCandidateRequest(candidateSnapshotContext);
    const completionPolicy = scopedBuiltinBatch.completionPolicy === "rebuild"
      ? "rebuild"
      : "incremental";
    if (request.batchConfirmedAt !== scopedBuiltinBatch.confirmedAt
      || request.batchFingerprint !== selectedBatchFingerprint
      || request.completionPolicy !== completionPolicy
      || request.generationLimit !== scopedBuiltinBatch.generationLimit
      || JSON.stringify(request.enabledSheets) !== JSON.stringify(scopedBuiltinBatch.enabledSheets)) {
      throw new Error("冻结候选请求与当前已确认批次不一致");
    }
  } else if (scopedBuiltinBatch) {
    candidateSnapshotReference = validateCandidateSnapshotReference(candidateSnapshotContext);
    frozenCandidateSnapshot = await readFrozenCandidateSnapshot({
      builtinGenerationRoot: storage.builtinGeneration,
      runId: candidateSnapshotReference.runId,
    });
    if (candidateSnapshotReference.batchConfirmedAt !== scopedBuiltinBatch.confirmedAt
      || candidateSnapshotReference.batchFingerprint !== selectedBatchFingerprint
      || candidateSnapshotReference.candidateFingerprint
        !== frozenCandidateSnapshot.candidateFingerprint
      || frozenCandidateSnapshot.batchConfirmedAt !== scopedBuiltinBatch.confirmedAt
      || frozenCandidateSnapshot.batchFingerprint !== selectedBatchFingerprint
      || JSON.stringify(frozenCandidateSnapshot.enabledSheets)
        !== JSON.stringify(scopedBuiltinBatch.enabledSheets)) {
      throw new Error("冻结候选引用与当前已确认批次不一致");
    }
  }
  const previousQueueItems = Array.isArray(previousQueue?.items) ? previousQueue.items : null;
  const reuseReferenceRedrawProgress =
    referenceRedrawMode &&
    previousQueue?.version === 4 &&
    previousQueue?.operation === "reference_redraw" &&
    cleanText(previousQueue?.referenceRedraw?.batchId) &&
    Array.isArray(previousQueueItems) &&
    previousQueueItems.length > 0 &&
    (previousQueueItems.some((item) => {
      const state = previousProgress.items?.[item?.key];
      if (!isObject(state) || state.backend !== "api") return true;
      if (state.status === "completed") return false;
      const ledger = normalizeAttemptLedger(state);
      const apiAttempt = attemptEntryFor(ledger, "api", cleanText(item?.inputFingerprint));
      const terminalFailure =
        state.status === "failed" &&
        (state.terminal === true || apiAttempt.attempts >= 2);
      return !terminalFailure;
    }) || previousProgress.apiBatch?.canvasStatus === "failed");
  const redrawBatchId = referenceRedrawMode
    ? reuseReferenceRedrawProgress
      ? cleanText(previousQueue.referenceRedraw.batchId)
      : `batch-${new Date().toISOString().replace(/\D/g, "")}`
    : "";
  if (referenceRedrawMode) {
    redrawOutputRoot = path.join(redrawBaseRoot, redrawBatchId);
  }
  const previousApiPromptBatch = previousQueue?.apiPromptBatch;
  const reusablePreviousApiPromptBatch =
    previousQueue?.version === 4 && validateApiPromptBatch(previousApiPromptBatch)
      ? previousApiPromptBatch
      : null;
  const apiPromptBatch = requestedApiPromptTemplates
    ? {
        version: 2,
        confirmedAt: new Date().toISOString(),
        bySheet: requestedApiPromptTemplates,
      }
    : reusablePreviousApiPromptBatch;
  const promptTemplates = apiPromptBatch?.bySheet ??
    Object.fromEntries(config.sheetOrder.map((sheetName) => [sheetName, ""]));
  const routeFingerprints = makeApiRouteFingerprints({
    sheetOrder: config.sheetOrder,
    routes: config.routes,
    promptTemplates,
  });
  const recordsBySheet = new Map(config.sheetOrder.map((sheetName) => [
    sheetName,
    assetSource.recordsBySheet.get(sheetName)
  ]));

  let {
    counts,
    items,
    skippedMissingSources,
    skippedPending,
  } = await buildImageQueueItems({
    apiPromptMode,
    builtinDefinition,
    conditionMatching,
    config,
    externalAssetSource: true,
    promptTemplates,
    recordsBySheet,
    referenceRedrawMode,
    resolveOutputFolder,
    resolveRedrawOutputFolder,
    routeFingerprints,
    safeFilePart,
    scopeItemKeys: frozenScope?.itemKeys ?? null,
    selectedBuiltinBatch,
    skillRoot,
  });
  if (freezeCandidateMode) {
    const request = validateFreezeCandidateRequest(candidateSnapshotContext);
    let candidateProgressItems = previousProgress.items;
    let recoveredCompleted = 0;
    let skippedInvalidGalleryReceipts = 0;
    if (previousQueue?.version === 5 && Array.isArray(previousQueue.items)) {
      const recovery = await recoverCompletedBuiltinProgressFromGallery({
        skillRoot,
        items: previousQueue.items,
        progressItems: candidateProgressItems,
      });
      candidateProgressItems = recovery.items;
      recoveredCompleted = recovery.recoveredKeys.length;
      skippedInvalidGalleryReceipts = recovery.skippedInvalidReceipts;
    }
    const candidates = makeImageQueueScopeCandidates({
      items,
      progressItems: candidateProgressItems,
      enabledSheets: scopedBuiltinBatch.enabledSheets,
    });
    frozenCandidateSnapshot = await createOrReadFrozenCandidateSnapshot({
      builtinGenerationRoot: storage.builtinGeneration,
      ...request,
      candidates,
    });
    console.log(JSON.stringify({
      mode: "freeze-candidates",
      runId: frozenCandidateSnapshot.runId,
      batchConfirmedAt: frozenCandidateSnapshot.batchConfirmedAt,
      batchFingerprint: frozenCandidateSnapshot.batchFingerprint,
      candidateFingerprint: frozenCandidateSnapshot.candidateFingerprint,
      candidateCount: frozenCandidateSnapshot.candidates.length,
      recoveredCompleted,
      skippedInvalidGalleryReceipts,
    }, null, 2));
  } else {
  if (scopedBuiltinBatch && frozenScope) {
    items = preservePriorFinalizedInactiveItems({
      items,
      previousQueue,
      selectedBuiltinBatch: scopedBuiltinBatch,
      scopeItemKeys: frozenScope.itemKeys,
    });
  }
  let persistedScope = null;
  if (scopedBuiltinBatch) {
    const currentCandidates = items.filter((item) => (
      scopedBuiltinBatch.enabledSheets.includes(item.sheetName)
    ));
    assertFrozenCandidateItemsCurrent(frozenCandidateSnapshot, currentCandidates);
    const candidateFingerprint = frozenCandidateSnapshot.candidateFingerprint;
    assertScopeMatchesFrozenSnapshot({
      scope: frozenScope,
      scopeStartCursor: candidateSnapshotReference.scopeStartCursor,
      snapshot: frozenCandidateSnapshot,
    });
    if (!imageQueueScopeIsValid(frozenScope, {
      expectedVersion: frozenScope.version,
      batchConfirmedAt: scopedBuiltinBatch.confirmedAt,
      candidateFingerprint,
      items,
      enabledSheets: scopedBuiltinBatch.enabledSheets,
    })) {
      throw new Error("内置出图冻结范围与当前候选快照不一致");
    }
    persistedScope = {
      ...frozenScope,
      version: targetScopeVersion,
    };
    if (!sameScopeTuple(frozenScope, persistedScope)) {
      throw new Error("内置出图冻结范围迁移改变了版本之外的冻结元组");
    }
    if (!imageQueueScopeIsValid(persistedScope, {
      expectedVersion: targetScopeVersion,
      batchConfirmedAt: scopedBuiltinBatch.confirmedAt,
      candidateFingerprint,
      items,
      enabledSheets: scopedBuiltinBatch.enabledSheets,
    })) {
      throw new Error("内置出图冻结范围无法转换为当前队列阶段合同");
    }
    if (conditionMatching?.version === 3) {
      const expectedBinding = makeImageQueueClassificationBinding({
        candidateSnapshot: {
          version: 1,
          runId: frozenCandidateSnapshot.runId,
          batchFingerprint: frozenCandidateSnapshot.batchFingerprint,
          candidateFingerprint: frozenCandidateSnapshot.candidateFingerprint,
        },
        activeScope: persistedScope,
      });
      if (canonicalSha256(conditionMatching.binding) !== canonicalSha256(expectedBinding)) {
        throw new Error("提示词分支匹配不属于当前冻结候选快照与 activeScope");
      }
      if (!classificationFailuresAreValid(conditionMatching.classificationFailures, {
        scopeItemKeys: persistedScope.itemKeys,
      })) {
        throw new Error("提示词分支分类失败结果未严格绑定当前 activeScope");
      }
    }
  }
  const builtAt = new Date().toISOString();
  // A selected batch is configuration; only condition matching finalizes the
  // per-item ImageGen requests required by the worker-visible v5 contract.
  const finalizedBuiltinQueue = Boolean(selectedBuiltinBatch && conditionMatching);
  const queue = {
    version: finalizedBuiltinQueue ? 5 : 4,
    builtAt,
    routingConfig: path.relative(skillRoot, routesPath).split(path.sep).join("/"),
    routingFingerprint,
    routingResourceFingerprints,
    eligibilityFingerprint,
    items,
  };
  if (assetSource.binding) queue.assetRegistration = assetSource.binding;
  if (!referenceRedrawMode && items.length === 0) {
    queue.emptyDelivery = {
      version: 1,
      reason: 'no_validated_assets',
      assetCount: 0,
    };
  }
  if (conditionMatching) {
    queue.conditionMatching = {
      version: conditionMatching.version === 3 ? 3 : 2,
      owner: "screenplay-pipeline",
      catalogFingerprint: conditionMatching.catalogFingerprint,
      conditionRegistryFingerprint: conditionMatching.conditionRegistryFingerprint,
      ...(conditionMatching.version === 3 ? {
        bindingFingerprint: makeImageQueueClassificationBindingFingerprint({
          candidateSnapshot: {
            version: 1,
            runId: frozenCandidateSnapshot.runId,
            batchFingerprint: frozenCandidateSnapshot.batchFingerprint,
            candidateFingerprint: frozenCandidateSnapshot.candidateFingerprint,
          },
          activeScope: persistedScope,
        }),
      } : {}),
    };
    queue.classificationFailures = conditionMatching.classificationFailures.map((failure) => ({
      ...failure,
    }));
  }
  if (referenceRedrawMode) {
    queue.operation = "reference_redraw";
    queue.referenceRedraw = {
      version: 1,
      batchId: redrawBatchId,
      sourceRoot: "输出/资产图",
      outputRoot: `输出/资产图/API重绘/${redrawBatchId}`,
      candidateCount: items.length + skippedMissingSources.length,
      sourceCount: items.length,
      skippedMissingSources,
    };
  }
  if (apiPromptBatch) queue.apiPromptBatch = apiPromptBatch;
  if (selectedBuiltinBatch) {
    queue.builtinPromptBatch = selectedBuiltinBatch;
  }
  if (frozenCandidateSnapshot) {
    queue.candidateSnapshot = {
      version: 1,
      runId: frozenCandidateSnapshot.runId,
      batchFingerprint: frozenCandidateSnapshot.batchFingerprint,
      candidateFingerprint: frozenCandidateSnapshot.candidateFingerprint,
    };
  }
  if (finalizedBuiltinQueue) {
    queue.activeScope = persistedScope;
  } else if (scopedBuiltinBatch) {
    queue.preparationScope = persistedScope;
  }
  assertImageQueueByteSize(queue);

  if (
    referenceRedrawMode &&
    Object.entries(previousProgress.items).some(
      ([, state]) => isObject(state) && state.backend === "builtin" && state.status === "generating",
    )
  ) {
    throw new Error("内置 image_gen 任务仍在运行，禁止切换到 API 参考图批量重绘");
  }
  const activeApiTasks = countActiveCompatibleApiTasks({
    previousProgress,
    previousQueueItems,
    items,
  });
  if (activeApiTasks) {
    console.log(
      JSON.stringify(
        {
          queuePath,
          reused: true,
          reason: "api_tasks_active",
          activeApiTasks,
          total: previousQueueItems.length,
        },
        null,
        2,
      ),
    );
  } else {
    const preservedItems = buildPreservedProgressItems({
      items,
      previousProgress,
      referenceRedrawMode,
      reuseReferenceRedrawProgress,
      selectedBuiltinBatch,
      builtinDefinition,
      scopeItemKeys: frozenScope?.itemKeys ?? null,
      classificationFailures: queue.classificationFailures ?? [],
    });
    const galleryRecovery = referenceRedrawMode
      ? { items: preservedItems, recoveredKeys: [], skippedInvalidReceipts: 0 }
      : await recoverCompletedBuiltinProgressFromGallery({
          skillRoot,
          items,
          progressItems: preservedItems,
        });
    const progress = {
      version: 3,
      routingFingerprint,
      items: galleryRecovery.items,
    };

    await assertSafeOutputPath(skillRoot, imageOutputRoot);
    await fs.mkdir(imageOutputRoot, { recursive: true });
    await assertSafeOutputPath(skillRoot, imageOutputRoot, { targetMayBeMissing: false });
    await Promise.all(
      config.sheetOrder.map(async (sheetName) => {
        const outputFolder = referenceRedrawMode
          ? resolveRedrawOutputFolder(config.routes[sheetName].outputFolder)
          : resolveOutputFolder(config.routes[sheetName].outputFolder);
        await assertSafeOutputPath(imageOutputRoot, outputFolder);
        await fs.mkdir(outputFolder, { recursive: true });
        await assertSafeOutputPath(imageOutputRoot, outputFolder, {
          targetMayBeMissing: false,
        });
      }),
    );
    await writeJsonAtomic(queuePath, queue);
    try {
      await writeJsonAtomic(progressPath, progress);
    } catch (error) {
      try {
        if (previousQueue === null) await fs.rm(queuePath, { force: true });
        else await writeJsonAtomic(queuePath, previousQueue);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "出图进度写入失败，且队列回滚失败；禁止继续执行",
        );
      }
      throw error;
    }

    console.log(
      JSON.stringify(
        {
          queuePath,
          total: items.length,
          counts,
          skippedPending,
          operation: referenceRedrawMode ? "reference_redraw" : "generate",
          skippedMissingSources,
          preservedProgress: Object.values(preservedItems)
            .filter((state) => ["generating", "completed", "failed"].includes(
              cleanText(state?.status),
            )).length,
          recoveredCompleted: galleryRecovery.recoveredKeys.length,
          skippedInvalidGalleryReceipts: galleryRecovery.skippedInvalidReceipts,
          builtAt,
          routingFingerprint,
          eligibilityFingerprint,
          emptyDelivery: queue.emptyDelivery ?? null,
        },
        null,
        2,
      ),
    );
  }
  }
} finally {
  await releasePipelineLock(lockPath, { token: lock.token });
}
