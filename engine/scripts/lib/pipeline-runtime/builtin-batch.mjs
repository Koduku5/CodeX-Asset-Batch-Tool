import {
  makeConditionModuleRegistryFingerprint,
  resolvePromptTemplate,
} from "../prompt_catalog.mjs";
import { MAX_REFERENCE_IMAGE_BYTES } from "./image-validation.mjs";
import {
  BUILTIN_CATALOG_FINGERPRINT,
  isBuiltinGenerationLimit,
  BUILTIN_REFERENCE_MODE_IDS,
  IMAGE_SHEET_ORDER,
  PROMPT_CATALOG,
} from "./prompt-context.mjs";
import { makeCustomFieldSchemaFingerprint, normalizeCustomFieldLabels } from "./prompt-fields.mjs";
import {
  canonicalJson,
  canonicalSha256,
  cleanText,
  hasExactKeys,
  isObject,
} from "./runtime-core.mjs";

const validateReferenceSnapshot = (snapshot) =>
  hasExactKeys(snapshot, ["path", "sourceName", "size", "sha256"]) &&
  cleanText(snapshot.path) &&
  cleanText(snapshot.sourceName) &&
  Number.isInteger(snapshot.size) &&
  snapshot.size > 0 &&
  snapshot.size <= MAX_REFERENCE_IMAGE_BYTES &&
  /^[a-f0-9]{64}$/.test(cleanText(snapshot.sha256));

const validateBuiltinReferencesBySheet = (referencesBySheet) =>
  hasExactKeys(referencesBySheet, IMAGE_SHEET_ORDER) &&
  IMAGE_SHEET_ORDER.every(
    (sheetName) =>
      Array.isArray(referencesBySheet[sheetName]) &&
      referencesBySheet[sheetName].every(validateReferenceSnapshot),
  );

const validateBuiltinReferenceModeBySheet = (referenceModeBySheet, referencesBySheet) =>
  hasExactKeys(referenceModeBySheet, IMAGE_SHEET_ORDER) &&
  IMAGE_SHEET_ORDER.every((sheetName) => {
    const referenceMode = referenceModeBySheet[sheetName];
    const referenceCount = referencesBySheet[sheetName].length;
    return (
      BUILTIN_REFERENCE_MODE_IDS.includes(referenceMode) &&
      (referenceCount > 0 || referenceMode === "style") &&
      (referenceMode !== "visual_consistency" || referenceCount >= 2)
    );
  });

const validateBuiltinPromptOverridesBySheet = (promptOverridesBySheet) =>
  hasExactKeys(promptOverridesBySheet, IMAGE_SHEET_ORDER) &&
  IMAGE_SHEET_ORDER.every((sheetName) => {
    const override = promptOverridesBySheet[sheetName];
    const customFieldLabels = normalizeCustomFieldLabels(override?.customFieldLabels);
    return (
      (hasExactKeys(override, ["routeMode", "promptText"]) ||
        hasExactKeys(override, ["routeMode", "promptText", "customFieldLabels"])) &&
      ["default", "reference"].includes(override.routeMode) &&
      typeof override.promptText === "string" &&
      customFieldLabels !== null
    );
  });

const validateEnabledSheets = (enabledSheets) =>
  Array.isArray(enabledSheets) &&
  enabledSheets.length > 0 &&
  new Set(enabledSheets).size === enabledSheets.length &&
  enabledSheets.every((sheetName) => IMAGE_SHEET_ORDER.includes(sheetName)) &&
  JSON.stringify(enabledSheets) ===
    JSON.stringify(IMAGE_SHEET_ORDER.filter((sheetName) => enabledSheets.includes(sheetName)));

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const validateRouteFingerprintsBySheet = (routeFingerprintsBySheet, enabledSheets) =>
  hasExactKeys(routeFingerprintsBySheet, enabledSheets) &&
  enabledSheets.every((sheetName) =>
    SHA256_PATTERN.test(cleanText(routeFingerprintsBySheet[sheetName])),
  );

const validateCustomFieldSchemaFingerprintsBySheet = (fingerprints, overrides) =>
  hasExactKeys(fingerprints, IMAGE_SHEET_ORDER) && IMAGE_SHEET_ORDER.every((sheetName) =>
    SHA256_PATTERN.test(cleanText(fingerprints[sheetName]))
    && fingerprints[sheetName] === makeCustomFieldSchemaFingerprint(overrides[sheetName]?.customFieldLabels ?? []));

export const getBuiltinCatalogFingerprint = () => BUILTIN_CATALOG_FINGERPRINT;

export const getConditionModuleRegistryFingerprint = () =>
  makeConditionModuleRegistryFingerprint(PROMPT_CATALOG);

export const assertConditionMatchingQueueCurrent = (queue, { frozenSnapshot = false } = {}) => {
  const items = Array.isArray(queue?.items) ? queue.items : [];
  const carriesAssignments = items.some(
    (item) => isObject(item) && Object.hasOwn(item, "selectedConditionModuleIds"),
  );
  const carriesFailures = Array.isArray(queue?.classificationFailures)
    && queue.classificationFailures.length > 0;
  const matching = queue?.conditionMatching;
  if (!matching && !carriesAssignments && !carriesFailures) return false;
  const legacyMatching = hasExactKeys(matching, [
      "version",
      "owner",
      "catalogFingerprint",
      "conditionRegistryFingerprint",
    ]) && matching.version === 2;
  const scopedFailureMatching = hasExactKeys(matching, [
      "version",
      "owner",
      "catalogFingerprint",
      "conditionRegistryFingerprint",
      "bindingFingerprint",
    ])
    && matching.version === 3
    && SHA256_PATTERN.test(cleanText(matching.bindingFingerprint));
  if (
    (!legacyMatching && !scopedFailureMatching) ||
    matching.owner !== "screenplay-pipeline" ||
    (!frozenSnapshot && matching.catalogFingerprint !== getBuiltinCatalogFingerprint()) ||
    (!frozenSnapshot
      && matching.conditionRegistryFingerprint !== getConditionModuleRegistryFingerprint())
  ) {
    throw new Error("提示词分支匹配与当前 Prompt Catalog 或分支注册表不一致，请重新执行智能匹配并建立队列");
  }
  const scopeKeys = Array.isArray(queue?.activeScope?.itemKeys)
    ? queue.activeScope.itemKeys
    : [];
  const scopeKeySet = new Set(scopeKeys);
  const failures = queue?.classificationFailures ?? [];
  const failureKeys = new Set();
  if (!Array.isArray(failures)) {
    throw new Error("出图队列的分类失败结果无效，请重新建立队列");
  }
  for (const failure of failures) {
    if (!hasExactKeys(failure, ["key", "reasonCode"])
      || !scopeKeySet.has(failure.key)
      || failureKeys.has(failure.key)
      || !/^[A-Z][A-Z0-9_]{0,79}$/u.test(failure.reasonCode)) {
      throw new Error("出图队列的分类失败结果无效，请重新建立队列");
    }
    failureKeys.add(failure.key);
  }
  const expectedFailureOrder = scopeKeys.filter((key) => failureKeys.has(key));
  if (expectedFailureOrder.some((key, index) => failures[index]?.key !== key)) {
    throw new Error("出图队列的分类失败结果顺序与 activeScope 不一致，请重新建立队列");
  }
  if (legacyMatching && failureKeys.size > 0) {
    throw new Error("旧版提示词分支匹配不能携带分类失败结果，请重新建立队列");
  }
  if (scopedFailureMatching && matching.bindingFingerprint !== canonicalSha256({
    version: 1,
    candidateSnapshot: queue.candidateSnapshot,
    activeScope: queue.activeScope,
  })) {
    throw new Error("提示词分支匹配不属于当前冻结候选快照与 activeScope，请重新建立队列");
  }
  const itemByKey = new Map(items.map((item) => [item?.key, item]));
  for (const key of scopeKeys) {
    const item = itemByKey.get(key);
    if (!isObject(item)) {
      throw new Error("出图队列的 activeScope 包含不存在的资产，请重新建立队列");
    }
    const failed = failureKeys.has(key);
    const assigned = isObject(item)
      && Object.hasOwn(item, "selectedConditionModuleIds")
      && Array.isArray(item.selectedConditionModuleIds)
      && new Set(item.selectedConditionModuleIds).size === item.selectedConditionModuleIds.length
      && item.selectedConditionModuleIds.every((id) => cleanText(id));
    if (assigned === failed
      || (failed && Object.hasOwn(item, "selectedConditionModuleIds"))
      || (failed && Object.hasOwn(item ?? {}, "builtinRequest"))) {
      throw new Error("出图队列的 activeScope 未满足 assignment XOR classificationFailure，请重新建立队列");
    }
  }
  return true;
};

export const makeBuiltinCatalogRouteFingerprint = (
  styleId,
  sheetName,
  referenceMode,
  referenceCount,
  loadedCatalog = PROMPT_CATALOG,
) => {
  const count = Math.max(0, Number(referenceCount) || 0);
  const effectiveReferenceMode = count > 0 ? cleanText(referenceMode || "style") : "none";
  const resolved = resolvePromptTemplate(loadedCatalog, {
    style: styleId,
    asset: sheetName,
    referenceMode: effectiveReferenceMode,
    referenceCount: count,
  });
  const referenceModifierFingerprints = resolved.fingerprints.modifierFingerprints.map(
    ({ id, fingerprint }) => ({ id, fingerprint }),
  );
  if (referenceModifierFingerprints.length !== 1 || resolved.enhancer) {
    throw new Error("内置批次路由指纹只能包含一个参考模式条件修饰器");
  }
  return canonicalSha256({
    version: 1,
    compiler: loadedCatalog.catalog.compilation,
    activeFieldSchema: {
      id: resolved.activeFieldSchema,
      fields: loadedCatalog.catalog.fieldSchemas[resolved.activeFieldSchema],
    },
    baseRouteFingerprint: resolved.fingerprints.baseRouteFingerprint,
    referenceModifierFingerprints,
  });
};

export const makeBuiltinRouteFingerprintsBySheet = (
  batch,
  loadedCatalog = PROMPT_CATALOG,
) => {
  if (!validateEnabledSheets(batch?.enabledSheets)) {
    throw new Error("内置提示词配置缺少有效的 enabledSheets");
  }
  return Object.fromEntries(
    batch.enabledSheets.map((sheetName) => {
      const references = batch?.referencesBySheet?.[sheetName];
      if (!Array.isArray(references)) {
        throw new Error(`内置提示词配置缺少 ${sheetName} 参考图列表`);
      }
      return [
        sheetName,
        makeBuiltinCatalogRouteFingerprint(
          batch.styleId,
          sheetName,
          batch?.referenceModeBySheet?.[sheetName],
          references.length,
          loadedCatalog,
        ),
      ];
    }),
  );
};

export const validateBuiltinPromptPreset = (preset) => (
  (hasExactKeys(preset, [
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
  ]) || hasExactKeys(preset, [
    "version",
    "catalogFingerprint",
    "routeFingerprintsBySheet",
    "confirmedAt",
    "promptPresetId",
    "styleId",
    "generationLimit",
    "enabledSheets",
    "referencesBySheet",
    "referenceModeBySheet",
    "promptOverridesBySheet",
    "customFieldSchemaFingerprintsBySheet",
    "builtinConcurrency",
  ]) || hasExactKeys(preset, [
    "version",
    "catalogFingerprint",
    "routeFingerprintsBySheet",
    "confirmedAt",
    "promptPresetId",
    "styleId",
    "generationLimit",
    "enabledSheets",
    "referencesBySheet",
    "referenceModeBySheet",
    "promptOverridesBySheet",
    "customFieldSchemaFingerprintsBySheet",
  ]) || hasExactKeys(preset, [
    "version",
    "catalogFingerprint",
    "routeFingerprintsBySheet",
    "confirmedAt",
    "styleId",
    "generationLimit",
    "enabledSheets",
    "referencesBySheet",
    "referenceModeBySheet",
    "promptOverridesBySheet",
  ])) &&
  [6, 7, 8, 9].includes(preset.version) &&
  SHA256_PATTERN.test(cleanText(preset.catalogFingerprint)) &&
  cleanText(preset.confirmedAt) &&
  (preset.version === 6 || /^[a-z0-9][a-z0-9._-]*$/u.test(cleanText(preset.promptPresetId))) &&
  (preset.version !== 9 || ["incremental", "rebuild"].includes(preset.completionPolicy)) &&
  (![8, 9].includes(preset.version) || (Number.isInteger(preset.builtinConcurrency) && preset.builtinConcurrency >= 1 && preset.builtinConcurrency <= 4)) &&
  cleanText(preset.styleId) &&
  isBuiltinGenerationLimit(preset.generationLimit) &&
  validateEnabledSheets(preset.enabledSheets) &&
  validateRouteFingerprintsBySheet(preset.routeFingerprintsBySheet, preset.enabledSheets) &&
  Number.isFinite(Date.parse(preset.confirmedAt)) &&
  validateBuiltinReferencesBySheet(preset.referencesBySheet) &&
  validateBuiltinReferenceModeBySheet(preset.referenceModeBySheet, preset.referencesBySheet) &&
  validateBuiltinPromptOverridesBySheet(preset.promptOverridesBySheet) &&
  (preset.version === 6 || validateCustomFieldSchemaFingerprintsBySheet(
    preset.customFieldSchemaFingerprintsBySheet,
    preset.promptOverridesBySheet,
  ))
);

export const validateBuiltinPromptBatch = (batch) => validateBuiltinPromptPreset(batch);

export const builtinPromptBatchMatchesCatalog = (
  batch,
  loadedCatalog = PROMPT_CATALOG,
) => {
  if (!validateBuiltinPromptBatch(batch)) return false;
  try {
    return (
      canonicalJson(batch.routeFingerprintsBySheet) ===
      canonicalJson(makeBuiltinRouteFingerprintsBySheet(batch, loadedCatalog))
    );
  } catch {
    return false;
  }
};

export const builtinPromptPresetMatchesCatalog = (
  preset,
  loadedCatalog = PROMPT_CATALOG,
) => {
  if (!validateBuiltinPromptPreset(preset)) return false;
  try {
    return (
      canonicalJson(preset.routeFingerprintsBySheet) ===
      canonicalJson(makeBuiltinRouteFingerprintsBySheet(preset, loadedCatalog))
    );
  } catch {
    return false;
  }
};

export const getBuiltinGenerationQuotaState = (
  batch,
  progressItems,
  queueKeys = null,
  generationSession = null,
  itemByKey = null,
) => {
  const generationLimit = isBuiltinGenerationLimit(batch?.generationLimit)
    ? batch.generationLimit
    : 5;
  const resolvedGenerationSession = generationSession === null
    ? cleanText(batch?.confirmedAt)
    : cleanText(generationSession);
  const allowedKeys = queueKeys instanceof Set ? queueKeys : null;
  const successfulKeys = new Set();
  const activeKeys = new Set();
  const successfulBySheet = new Map();
  const activeBySheet = new Map();
  const sheetFor = (key, item) => {
    const declared = cleanText(item?.sheetName);
    if (declared) return declared;
    const separator = String(key).indexOf(":");
    return separator > 0 ? String(key).slice(0, separator) : String(key);
  };
  if (resolvedGenerationSession && isObject(progressItems)) {
    for (const [key, state] of Object.entries(progressItems)) {
      if ((!allowedKeys || allowedKeys.has(key))
        && isObject(state)
        && state.backend === "builtin"
        && cleanText(state.builtinGenerationSession) === resolvedGenerationSession) {
        const transition = state.transition;
        if (state.integrityState !== undefined
          && !["clear", "integrity_blocked"].includes(state.integrityState)) {
          throw new Error(`当前内置出图批次包含无法证明结果的完整性状态：${key}`);
        }
        if (transition !== undefined
          && !["claim_pending", "pause_pending"].includes(transition)) {
          throw new Error(`当前内置出图批次包含无法证明结果的过渡状态：${key}`);
        }
        if (transition !== undefined && state.status !== undefined) {
          throw new Error(`当前内置出图批次包含冲突的状态与过渡标记：${key}`);
        }
        if (state.integrityState === "integrity_blocked") {
          if (transition !== undefined) {
            throw new Error(`当前内置出图批次包含冲突的完整性与过渡状态：${key}`);
          }
          continue;
        } else if (state.status === "completed") {
          if (!(itemByKey instanceof Map)) {
            throw new TypeError("内置出图成功额度缺少当前资产身份映射");
          }
          const item = itemByKey.get(key);
          if (!item
            || state.inputFingerprint !== item.inputFingerprint
            || state.assetFingerprint !== item.assetFingerprint
            || state.assetInputFingerprint !== item.assetInputFingerprint) {
            continue;
          }
          successfulKeys.add(key);
          const sheet = sheetFor(key, item);
          successfulBySheet.set(sheet, (successfulBySheet.get(sheet) ?? 0) + 1);
        } else if (state.status === "generating" || transition !== undefined) {
          activeKeys.add(key);
          const sheet = sheetFor(key, itemByKey instanceof Map ? itemByKey.get(key) : null);
          activeBySheet.set(sheet, (activeBySheet.get(sheet) ?? 0) + 1);
        } else if (!["failed", "classification_failed", "blocked", "integrity_blocked", "quarantined", "isolated", "cancelled"].includes(state.status)
        ) {
          throw new Error(`当前内置出图批次包含无法证明结果的旧状态：${key}`);
        }
      }
    }
  }
  const unlimited = generationLimit === 0;
  // `claimed` is retained for the existing public/worker DTO, but from v1.3 it
  // means proven successful output only.  Active work reserves admission slots
  // separately so concurrent workers cannot overshoot a finite success target.
  const claimed = successfulKeys.size;
  const claimedKeys = new Set([...successfulKeys, ...activeKeys]);
  const reserved = claimedKeys.size;
  const configuredSheets = Array.isArray(batch?.enabledSheets)
    ? batch.enabledSheets.map(cleanText).filter(Boolean)
    : [];
  const enabledSheets = configuredSheets.length > 0
    ? [...new Set(configuredSheets)]
    : [...new Set([
      ...(allowedKeys ?? new Set(Object.keys(progressItems ?? {})))
    ].map((key) => sheetFor(key, itemByKey instanceof Map ? itemByKey.get(key) : null)))];
  const reservedBySheet = Object.fromEntries(enabledSheets.map((sheet) => [
    sheet, (successfulBySheet.get(sheet) ?? 0) + (activeBySheet.get(sheet) ?? 0)
  ]));
  const limitReachedBySheet = Object.fromEntries(enabledSheets.map((sheet) => [
    sheet, !unlimited && reservedBySheet[sheet] >= generationLimit
  ]));
  return {
    generationLimit,
    targetSuccessCount: unlimited ? null : generationLimit * enabledSheets.length,
    generationSession: resolvedGenerationSession,
    claimedKeys,
    claimed,
    successfulKeys,
    successful: claimed,
    successfulCount: claimed,
    activeKeys,
    active: activeKeys.size,
    reserved,
    reservedBySheet,
    limitReachedBySheet,
    remaining: unlimited ? null : enabledSheets.reduce(
      (total, sheet) => total + Math.max(0, generationLimit - (successfulBySheet.get(sheet) ?? 0)), 0
    ),
    limitReached: !unlimited && enabledSheets.every((sheet) => limitReachedBySheet[sheet]),
  };
};

export const builtinSheetIsEnabled = (batch, itemOrSheetName) => {
  const sheetName = cleanText(
    typeof itemOrSheetName === "string" ? itemOrSheetName : itemOrSheetName?.sheetName,
  );
  return Array.isArray(batch?.enabledSheets) && batch.enabledSheets.includes(sheetName);
};

export const validateApiPromptBatch = (batch) => {
  if (
    !hasExactKeys(batch, ["version", "confirmedAt", "bySheet"]) ||
    batch.version !== 2 ||
    !cleanText(batch.confirmedAt) ||
    !hasExactKeys(batch.bySheet, IMAGE_SHEET_ORDER)
  ) {
    return false;
  }
  return IMAGE_SHEET_ORDER.every(
    (sheetName) => typeof batch.bySheet[sheetName] === "string",
  );
};
