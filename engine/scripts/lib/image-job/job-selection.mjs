import {
  MAX_IMAGE_ATTEMPTS,
  attemptEntryFor,
  builtinSheetIsEnabled,
  cleanText,
  isObject,
  normalizeAttemptLedger,
  readStableFileSnapshot
} from '../pipeline_runtime.mjs';
import { makeClaimSelectionBinding } from './claim-contracts.mjs';

// Keep queue order within one category, but rotate categories between claims.
// This prevents a large "角色" selection from starving an equally selected
// "场景" selection when several desktop slots are working concurrently.
const roundRobinItems = (items, sheetOrder, startSheetIndex) => {
  if (!Array.isArray(sheetOrder) || sheetOrder.length < 2) return items;
  const sheets = [...new Set(sheetOrder)].filter((sheet) => typeof sheet === 'string' && sheet);
  if (sheets.length < 2) return items;
  const grouped = new Map(sheets.map((sheet) => [sheet, []]));
  const remainder = [];
  for (const item of items) {
    const group = grouped.get(item.sheetName);
    if (group) group.push(item);
    else remainder.push(item);
  }
  const normalizedStart = Number.isInteger(startSheetIndex)
    ? ((startSheetIndex % sheets.length) + sheets.length) % sheets.length
    : 0;
  const ordered = [];
  for (let offset = 0; offset < sheets.length; offset += 1) {
    ordered.push(...grouped.get(sheets[(normalizedStart + offset) % sheets.length]));
  }
  return [...ordered, ...remainder];
};

function* lazyRoundRobinItems(items, sheetOrder, startSheetIndex) {
  if (!Array.isArray(sheetOrder) || sheetOrder.length < 2) {
    yield* items;
    return;
  }
  const sheets = [...new Set(sheetOrder)].filter((sheet) => typeof sheet === 'string' && sheet);
  if (sheets.length < 2) {
    yield* items;
    return;
  }
  const normalizedStart = Number.isInteger(startSheetIndex)
    ? ((startSheetIndex % sheets.length) + sheets.length) % sheets.length
    : 0;
  const knownSheets = new Set(sheets);
  for (let offset = 0; offset < sheets.length; offset += 1) {
    const sheet = sheets[(normalizedStart + offset) % sheets.length];
    for (const item of items) {
      if (item.sheetName === sheet) yield item;
    }
  }
  for (const item of items) {
    if (!knownSheets.has(item.sheetName)) yield item;
  }
}

export async function selectNextImageJob({
  queue,
  onlyKey,
  builtinPromptBatch,
  builtinPromptSpecByKey,
  builtinPromptFingerprintByKey,
  progress,
  generationQuota,
  resolveImageOutput,
  validPngFile,
  sheetOrder = [],
  startSheetIndex = 0,
  stopAfterSelection = false
}) {
  let completed = 0;
  let blocked = 0;
  let notSelected = 0;
  let unconfigured = 0;
  let limited = 0;
  let selected = null;
  const classificationFailedKeys = new Set(
    (queue.classificationFailures ?? []).map(({ key }) => key)
  );
  const orderedItems = stopAfterSelection
    ? lazyRoundRobinItems(queue.items, onlyKey ? [] : sheetOrder, startSheetIndex)
    : roundRobinItems(queue.items, onlyKey ? [] : sheetOrder, startSheetIndex);
  for (const item of orderedItems) {
    if (onlyKey && item.key !== onlyKey) continue;
    if (classificationFailedKeys.has(item.key)) {
      if (onlyKey) throw new Error(`指定任务的提示词分支分类失败，不能领取 ImageGen：${item.key}`);
      blocked += 1;
      continue;
    }
    if (!builtinSheetIsEnabled(builtinPromptBatch, item)) {
      if (onlyKey) {
        throw new Error(`指定任务所属类型未勾选：${item.sheetName}；请在风格路由窗口勾选后再试`);
      }
      notSelected += 1;
      continue;
    }
    if (builtinPromptSpecByKey.get(item.key)?.status !== 'configured') {
      if (onlyKey) throw new Error(`指定任务的提示词路由待配置：${item.sheetName}`);
      unconfigured += 1;
      continue;
    }
    const rawPrior = progress.items[item.key];
    if (isObject(rawPrior)) {
      if (rawPrior.status !== undefined
        && ![
          'generating',
          'completed',
          'failed',
          'classification_failed',
          'blocked',
          'integrity_blocked',
          'quarantined',
          'isolated',
          'cancelled'
        ].includes(rawPrior.status)) {
        throw new Error(`任务 ${item.key} 的结果状态无法证明，禁止普通领取`);
      }
      if (rawPrior.integrityState !== undefined
        && !['clear', 'integrity_blocked'].includes(rawPrior.integrityState)) {
        throw new Error(`任务 ${item.key} 的完整性状态无法证明，禁止普通领取`);
      }
      if (rawPrior.transition !== undefined
        && !['claim_pending', 'pause_pending'].includes(rawPrior.transition)) {
        throw new Error(`任务 ${item.key} 的过渡状态无法证明，禁止普通领取`);
      }
      if (rawPrior.integrityState === 'integrity_blocked'
        || ['classification_failed', 'blocked', 'integrity_blocked', 'quarantined', 'isolated', 'cancelled'].includes(rawPrior.status)) {
        blocked += 1;
        continue;
      }
    }
    const builtinPromptFingerprint = builtinPromptFingerprintByKey.get(item.key);
    const attemptLedger = normalizeAttemptLedger(rawPrior);
    const builtinAttempt = attemptEntryFor(attemptLedger, 'builtin', builtinPromptFingerprint);
    attemptLedger.builtin = builtinAttempt;
    const priorMatches =
      isObject(rawPrior)
      && (rawPrior.backend === 'builtin'
        ? cleanText(rawPrior.assetFingerprint)
          ? rawPrior.assetFingerprint === item.assetFingerprint
            && rawPrior.assetInputFingerprint === item.assetInputFingerprint
            && rawPrior.builtinPromptFingerprint === builtinPromptFingerprint
          : rawPrior.status === 'completed'
            && rawPrior.assetInputFingerprint === item.assetInputFingerprint
            && rawPrior.inputFingerprint === item.inputFingerprint
        : rawPrior.inputFingerprint === item.inputFingerprint);
    const prior =
      priorMatches && !(rawPrior.backend === 'api' && rawPrior.status === 'failed')
        ? rawPrior
        : {};
    // A v5 queue can have several independent desktop slots. A generating
    // item belongs to one of them and must never be selected by another.
    // The owning slot is recovered before selection by imagegen_worker.
    if (prior.status === 'generating' || prior.transition) continue;
    const queueOutput = resolveImageOutput(item.outputPath);
    let recordedOutputMatches = false;
    if (cleanText(prior.outputPath)) {
      try {
        recordedOutputMatches =
          resolveImageOutput(prior.outputPath).absolute.toLowerCase()
          === queueOutput.absolute.toLowerCase();
      } catch {
        recordedOutputMatches = false;
      }
    }
    const outputValid = recordedOutputMatches ? await validPngFile(queueOutput.absolute) : false;
    if (prior.status === 'completed' && outputValid) {
      completed += 1;
      continue;
    }
    const alreadyClaimedThisSession = generationQuota.claimedKeys.has(item.key);
    const sheetLimitReached = generationQuota.limitReachedBySheet
      ? generationQuota.limitReachedBySheet[item.sheetName] === true
      : generationQuota.limitReached;
    if (sheetLimitReached && !alreadyClaimedThisSession) {
      limited += 1;
      continue;
    }
    const unboundOutput = await readStableFileSnapshot(queueOutput.absolute);
    if (unboundOutput.exists) {
      throw new Error(
        `目标位置已有未被当前完成状态绑定的文件，禁止覆盖：${queueOutput.relative}；请先移动或备份该文件`
      );
    }
    const attempts = builtinAttempt.attempts;
    const matchingBuiltinTerminal = prior.backend === 'builtin' && prior.terminal === true;
    // An explicit recovery requeue keeps the attempt ledger for audit, but
    // removes the failed/generating state only after the old turn has been
    // proven not to own a usable image.  Historical attempts alone therefore
    // cannot make that pending item permanently unclaimable.
    const matchingBuiltinExhaustedFailure = prior.backend === 'builtin'
      && prior.status === 'failed'
      && attempts >= MAX_IMAGE_ATTEMPTS;
    if (matchingBuiltinTerminal || matchingBuiltinExhaustedFailure) {
      blocked += 1;
      continue;
    }
    if (!selected) {
      selected = {
        item,
        prior,
        outputValid,
        attemptLedger,
        builtinAttempt,
        claimSelectionBinding: makeClaimSelectionBinding(
          progress,
          item,
          builtinPromptFingerprint
        )
      };
      // Pool workers need only the next claim.  Avoid probing every remaining
      // output file after the answer is known; the legacy single-worker CLI
      // keeps the default full scan because it publishes aggregate counters.
      if (stopAfterSelection) {
        return Object.freeze({ selected, completed, blocked, notSelected, unconfigured, limited });
      }
    }
  }
  return Object.freeze({ selected, completed, blocked, notSelected, unconfigured, limited });
}
