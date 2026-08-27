import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertConditionMatchingQueueCurrent,
  assertSafeOutputPath,
  builtinPromptBatchMatchesCatalog,
  builtinSheetIsEnabled,
  canonicalSha256,
  cleanText,
  isObject,
  isPathWithinOrSame,
  makeAssetFingerprint,
  makeBuiltinPromptFingerprint,
  makeBuiltinPromptSpec,
  matchesAssetId,
  parseJsonText,
  readJsonFile,
  readValidatedReferenceImageInfo,
  sha256,
  validateBuiltinPromptBatch,
  validateBuiltinPromptDefinition
} from '../pipeline_runtime.mjs';
import { imageQueueScopeIsValid } from '../image_queue_item_builder.mjs';
import { validateFinalBuiltinRequest } from './final-request.mjs';
import {
  queueValidationReceiptMatches,
  requireCurrentValidationReceipt
} from '../validation_receipt.mjs';
import { externalAssetRegistrationBindingFromQueue } from '../image_queue_asset_source.mjs';

const VIEWER_SAFE_REFERENCE_MAX_BYTES = 3 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const NORMALIZER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'pipeline', 'normalize_reference_image.py'
);

const runReferenceNormalizer = (source, destination) => new Promise((resolvePromise, rejectPromise) => {
  const executable = cleanText(process.env.KA_PYTHON_RUNTIME) || 'python';
  const child = spawn(executable, [
    NORMALIZER_PATH,
    source,
    destination,
    String(20 * 1024 * 1024),
    String(24 * 1024 * 1024)
  ], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let errorText = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => { errorText = `${errorText}${chunk}`.slice(-2048); });
  child.once('error', () => rejectPromise(new Error('参考图查看副本处理工具无法启动')));
  child.once('close', (code) => {
    if (code === 0) resolvePromise();
    else rejectPromise(new Error(`参考图查看副本生成失败：${errorText.trim() || '未知错误'}`));
  });
});

const materializeViewerSafeReference = async ({
  skillRoot,
  viewerReferenceRoot,
  source,
  sourceInfo
}) => {
  const target = path.join(viewerReferenceRoot, `${sourceInfo.sha256}.png`);
  await assertSafeOutputPath(skillRoot, viewerReferenceRoot, { targetMayBeMissing: true });
  await fs.mkdir(viewerReferenceRoot, { recursive: true });
  await assertSafeOutputPath(skillRoot, viewerReferenceRoot, { targetMayBeMissing: false });
  await assertSafeOutputPath(viewerReferenceRoot, target, { targetMayBeMissing: true });
  const current = await readValidatedReferenceImageInfo(target);
  if (current && current.size <= VIEWER_SAFE_REFERENCE_MAX_BYTES) return target;

  await runReferenceNormalizer(source, target);
  const sourceAfterNormalization = await readValidatedReferenceImageInfo(source);
  if (
    !sourceAfterNormalization
    || sourceAfterNormalization.size !== sourceInfo.size
    || sourceAfterNormalization.sha256 !== sourceInfo.sha256
  ) {
    throw new Error('内置参考图片在生成查看副本期间发生变化，请重新建立出图队列');
  }
  const normalized = await readValidatedReferenceImageInfo(target);
  if (!normalized || normalized.size > VIEWER_SAFE_REFERENCE_MAX_BYTES) {
    throw new Error('参考图查看副本超出图像查看工具可读取的限制');
  }
  return target;
};

export const assertScopedConditionMatchingCurrent = (queue, scopeKeys) => {
  const activeKeys = queue?.activeScope?.itemKeys;
  const providedKeys = scopeKeys instanceof Set
    ? scopeKeys
    : Array.isArray(scopeKeys) ? new Set(scopeKeys) : null;
  if (!Array.isArray(activeKeys)
    || providedKeys === null
    || providedKeys.size !== activeKeys.length
    || activeKeys.some((key) => !providedKeys.has(key))) {
    throw new Error('提示词分支匹配校验范围与当前 activeScope 不一致');
  }
  assertConditionMatchingQueueCurrent(queue);
};

export async function loadImageJobQueueContext({
  skillRoot,
  onlyKey,
  queuePath,
  pendingPath,
  builtinDefinitionPath,
  builtinReferenceRoot,
  viewerReferenceRoot,
  imageOutputRoot,
  resolveImageOutput
}) {
  const builtinDefinitionRaw = await fs.readFile(builtinDefinitionPath, 'utf8');
  const builtinDefinition = parseJsonText(builtinDefinitionRaw, '内置 image_gen 固定字段');
  if (!validateBuiltinPromptDefinition(builtinDefinition)) {
    throw new Error('内置 image_gen 固定字段结构无效');
  }
  const queue = await readJsonFile(queuePath, { label: '出图队列', retries: 2 });
  if (queue?.registrationPendingBuild === true) {
    throw new Error('外部资产表已注册，请先重新完成出图配置并建立队列');
  }
  const externalRegistration = externalAssetRegistrationBindingFromQueue(queue, [
    '角色', '生物', '群演', '场景', '道具'
  ]);
  if (
    !isObject(queue)
    || ![4, 5].includes(queue.version)
    || !Array.isArray(queue.items)
    || !cleanText(queue.builtAt)
    || !cleanText(queue.routingFingerprint)
    || !cleanText(queue.eligibilityFingerprint)
  ) {
    throw new Error('出图队列尚未建立或结构无效，请先重新建立出图队列');
  }
  if (cleanText(queue.operation) && queue.operation !== 'generate') {
    throw new Error('当前队列属于 API 参考图批量重绘，不能交给内置 image_gen 执行');
  }
  let validationReceipt = null;
  if (externalRegistration) {
    if (queue.eligibilityFingerprint !== `external:${externalRegistration.sha256}`) {
      throw new Error('外部资产表注册指纹与出图队列不一致，请重新建立出图队列');
    }
  } else {
    const pendingRaw = await fs.readFile(pendingPath, 'utf8');
    const pendingRecords = parseJsonText(pendingRaw, '待确认记录');
    if (!Array.isArray(pendingRecords)) throw new Error('待确认记录顶层必须是数组');
    const eligibilityFingerprint = sha256(pendingRaw);
    if (queue.eligibilityFingerprint !== eligibilityFingerprint) {
      throw new Error('待确认记录已变化，资产出图资格需要重新计算，请重新建立出图队列');
    }
    validationReceipt = await requireCurrentValidationReceipt(skillRoot);
    if (!queueValidationReceiptMatches(queue, validationReceipt)) {
      throw new Error('资产正式校验回执与出图队列不一致，请重新建立出图队列');
    }
  }
  if (queue.items.length === 0) {
    if (
      !isObject(queue.emptyDelivery)
      || Object.keys(queue.emptyDelivery).sort().join('|') !== 'assetCount|reason|version'
      || queue.emptyDelivery.version !== 1
      || queue.emptyDelivery.reason !== 'no_validated_assets'
      || queue.emptyDelivery.assetCount !== 0
    ) {
      throw new Error('空出图队列缺少明确的 emptyDelivery 回执，请重新建立出图队列');
    }
    if (onlyKey) throw new Error(`指定的内置出图任务不存在：${onlyKey}`);
    if (queue.version !== 5) {
      if (isObject(queue.builtinPromptBatch)
        || Object.hasOwn(queue, 'preparationScope')
        || Object.hasOwn(queue, 'activeScope')) {
        throw new Error('当前队列只是 v4 分类准备队列，不能领取内置 ImageGen 任务');
      }
      return Object.freeze({
        queue,
        queueKeys: new Set(),
        batchCandidateKeys: new Set(),
        windowScopeKeys: new Set(),
        activeScopeKeys: new Set(),
        classificationFailedKeys: new Set(),
        itemByKey: new Map(),
        builtinPromptBatch: null,
        builtinConfigFingerprint: '',
        builtinPromptSpecByKey: new Map(),
        builtinPromptFingerprintByKey: new Map(),
        finalRequestByKey: new Map(),
        referencePathsByKey: new Map(),
        validationReceipt
      });
    }
    const emptyBatch = queue.builtinPromptBatch;
    if (!validateBuiltinPromptBatch(emptyBatch)
      || !builtinPromptBatchMatchesCatalog(emptyBatch)
      || !imageQueueScopeIsValid(queue.activeScope, {
        expectedVersion: 2,
        batchConfirmedAt: emptyBatch.confirmedAt,
        items: queue.items,
        enabledSheets: emptyBatch.enabledSheets,
      })) {
      throw new Error('空出图队列当前批次作用域无效，请重新准备所选类别');
    }
    assertScopedConditionMatchingCurrent(queue, queue.activeScope.itemKeys);
    return Object.freeze({
      queue,
      queueKeys: new Set(),
      batchCandidateKeys: new Set(),
      windowScopeKeys: new Set(),
      activeScopeKeys: new Set(),
      classificationFailedKeys: new Set(),
      itemByKey: new Map(),
      builtinPromptBatch: null,
      builtinConfigFingerprint: '',
      builtinPromptSpecByKey: new Map(),
      builtinPromptFingerprintByKey: new Map(),
      finalRequestByKey: new Map(),
      referencePathsByKey: new Map(),
      validationReceipt
    });
  }
  if (Object.hasOwn(queue, 'emptyDelivery')) {
    throw new Error('非空出图队列不能携带 emptyDelivery 回执');
  }
  if (queue.version !== 5) {
    throw new Error('当前队列只是 v4 分类准备队列，不能领取内置 ImageGen 任务');
  }
  const builtinPromptBatch = queue.builtinPromptBatch;
  if (!validateBuiltinPromptBatch(builtinPromptBatch)) {
    throw new Error('本批次尚未确认内置 image_gen 风格与生成类型，请先完成选择式配置');
  }
  if (!builtinPromptBatchMatchesCatalog(builtinPromptBatch)) {
    throw new Error('内置 image_gen 当前活动风格路由已变化，请重新打开风格路由窗口确认');
  }
  const builtinConfigFingerprint = canonicalSha256(builtinPromptBatch);
  if (!imageQueueScopeIsValid(queue.activeScope, {
    expectedVersion: 2,
    batchConfirmedAt: builtinPromptBatch.confirmedAt,
    items: queue.items,
    enabledSheets: builtinPromptBatch.enabledSheets,
  })) {
    throw new Error('出图队列当前批次作用域无效，请重新准备所选类别');
  }
  const windowScopeKeys = new Set(queue.activeScope.itemKeys);
  assertScopedConditionMatchingCurrent(queue, windowScopeKeys);
  const classificationFailedKeys = new Set(
    (queue.classificationFailures ?? []).map(({ key }) => key)
  );
  const activeScopeKeys = new Set(
    queue.activeScope.itemKeys.filter((key) => !classificationFailedKeys.has(key))
  );
  if (onlyKey && classificationFailedKeys.has(onlyKey)) {
    throw new Error(`指定任务的提示词分支分类失败，不能领取 ImageGen：${onlyKey}`);
  }
  if (onlyKey && !activeScopeKeys.has(onlyKey)) {
    if (queue.items.some((item) => cleanText(item?.key) === onlyKey)) {
      throw new Error(`指定任务不在当前内置出图活动窗口：${onlyKey}`);
    }
    throw new Error(`指定的内置出图任务不存在：${onlyKey}`);
  }
  if (!Number.isFinite(Date.parse(queue.builtAt))) {
    throw new Error('出图队列 builtAt 无效，请重新建立出图队列');
  }

  const queueKeys = new Set();
  const batchCandidateKeys = new Set();
  const itemByKey = new Map();
  const builtinPromptSpecByKey = new Map();
  const builtinPromptFingerprintByKey = new Map();
  const finalRequestByKey = new Map();
  const referencePathsByKey = new Map();
  const validatedReferencePaths = new Map();
  const viewerReferencePaths = new Map();
  for (const item of queue.items) {
    if (
      !isObject(item)
      || !cleanText(item.key)
      || !cleanText(item.assetName)
      || !cleanText(item.productionNotes)
      || !cleanText(item.outputPath)
      || !SHA256_PATTERN.test(cleanText(item.inputFingerprint))
      || !SHA256_PATTERN.test(cleanText(item.assetFingerprint))
      || !SHA256_PATTERN.test(cleanText(item.assetInputFingerprint))
      || queueKeys.has(item.key)
    ) {
      throw new Error('出图队列含无效或重复 key，请重新建立出图队列');
    }
    queueKeys.add(item.key);
    itemByKey.set(item.key, item);
    if (builtinPromptBatch.enabledSheets.includes(item.sheetName)) {
      batchCandidateKeys.add(item.key);
    }
    if (!matchesAssetId(item.sheetName, cleanText(item.assetId), {
      externalAssetSource: Boolean(externalRegistration)
    })) {
      throw new Error(`任务资产ID无效：${item.key}；请重新建立出图队列`);
    }
    if (item.assetFingerprint !== makeAssetFingerprint(item)) {
      throw new Error(`内置任务输入已变化或队列损坏：${item.key}；请重新建立出图队列`);
    }
    const isInWindowScope = windowScopeKeys.has(item.key);
    const isInActiveScope = activeScopeKeys.has(item.key);
    if (isInWindowScope && !builtinSheetIsEnabled(builtinPromptBatch, item)) {
      throw new Error(`内置任务作用域与已选类别不一致：${item.key}`);
    }
    if (!isInWindowScope || classificationFailedKeys.has(item.key)) {
      // Inactive candidates cannot be claimed from this prepared scope. Their
      // references and output paths are validated when that category is next
      // prepared, avoiding unrelated image I/O on every worker command.
      referencePathsByKey.set(item.key, []);
      continue;
    }
    const promptSpec = makeBuiltinPromptSpec(builtinDefinition, builtinPromptBatch, item);
    const finalRequest = item.builtinRequest;
    if (!validateFinalBuiltinRequest(finalRequest)) {
      throw new Error(`内置任务缺少已定稿的最终 Prompt：${item.key}`);
    }
    builtinPromptSpecByKey.set(item.key, promptSpec);
    builtinPromptFingerprintByKey.set(item.key, finalRequest.promptFingerprint
      ?? makeBuiltinPromptFingerprint(item.assetFingerprint, promptSpec));
    const referencePaths = [];
    const referenceSnapshots = finalRequest?.referenceSnapshots ?? promptSpec.referenceImages;
    if (!Array.isArray(referenceSnapshots)) {
      throw new Error(`内置任务参考图快照无效：${item.key}`);
    }
    for (const snapshot of referenceSnapshots) {
      const absolute = path.resolve(skillRoot, snapshot.path);
      if (!isPathWithinOrSame(absolute, builtinReferenceRoot)) {
        throw new Error(`内置参考图片越出 Cache 目录：${snapshot.path}`);
      }
      await assertSafeOutputPath(builtinReferenceRoot, absolute, { targetMayBeMissing: false });
      const cacheKey = `${absolute.toLowerCase()}|${snapshot.size}|${snapshot.sha256}`;
      if (!validatedReferencePaths.has(cacheKey)) {
        const info = await readValidatedReferenceImageInfo(absolute);
        if (!info || info.size !== snapshot.size || info.sha256 !== snapshot.sha256) {
          throw new Error(`内置参考图片已变化、格式无效或损坏：${snapshot.path}`);
        }
        validatedReferencePaths.set(cacheKey, { absolute, info });
      }
      if (!viewerReferencePaths.has(cacheKey)) {
        viewerReferencePaths.set(cacheKey, await materializeViewerSafeReference({
          skillRoot,
          viewerReferenceRoot,
          source: validatedReferencePaths.get(cacheKey).absolute,
          sourceInfo: validatedReferencePaths.get(cacheKey).info
        }));
      }
      referencePaths.push(viewerReferencePaths.get(cacheKey));
    }
    if (
      isInActiveScope
      && promptSpec.referencePolicy === 'required'
      && referencePaths.length === 0
    ) {
      throw new Error(`内置路由缺少必填参考图片：${promptSpec.styleId}/${item.sheetName}`);
    }
    if (isInActiveScope && promptSpec.status !== 'configured') {
      throw new Error(`内置任务提示词配置无效：${item.key}：${promptSpec.message || promptSpec.status}`);
    }
    referencePathsByKey.set(item.key, referencePaths);
    if (finalRequest) finalRequestByKey.set(item.key, finalRequest);
    const queueOutput = resolveImageOutput(item.outputPath);
    await assertSafeOutputPath(imageOutputRoot, queueOutput.absolute);
  }

  return Object.freeze({
    queue,
    queueKeys,
    batchCandidateKeys,
    windowScopeKeys,
    activeScopeKeys,
    classificationFailedKeys,
    itemByKey,
    builtinPromptBatch,
    builtinConfigFingerprint,
    builtinPromptSpecByKey,
    builtinPromptFingerprintByKey,
    finalRequestByKey,
    referencePathsByKey,
    validationReceipt
  });
}
