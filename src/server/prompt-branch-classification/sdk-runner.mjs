import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { codexThreadRuntimeOptions, readCodexRuntimeConfig } from '../codex-runtime-config.mjs';
import { resolveBundledCodexRuntime } from '../codex-local-runtime.mjs';
import { pageUnit, referenceUnit, prepareUnitForRun } from './input.mjs';
import { PromptBranchSdkError } from './input-contract.mjs';
import { classificationModelOutput, referenceModelOutput } from './model-output.mjs';
import { classificationAborted, createPromptBranchSdkClient, runPromptBranchSdkAttempt } from './sdk-attempt.mjs';

export const MAX_CLASSIFICATION_PAGE_CONCURRENCY = 12;
export const DEFAULT_CLASSIFICATION_TURN_TIMEOUT_MS = null;

const notify = (callback, value) => {
  try { Promise.resolve(callback(Object.freeze(value))).catch(() => {}); } catch { /* diagnostic only */ }
};
const throwIfAborted = (signal) => { if (signal.aborted) throw signal.reason; };
const unitFailure = (unit, error, retryCount) => ({
  version: 1, kind: unit.kind, key: unit.key, outcome: 'classification_failed',
  code: error.code, message: error.message, retryCount
});
const RETRYABLE_CODES = new Set([
  'CODEX_CLASSIFICATION_TOOL_ATTEMPT', 'CODEX_CLASSIFICATION_TURN_TIMEOUT',
  'CODEX_CLASSIFICATION_TURN_NOT_COMPLETED', 'CODEX_CLASSIFICATION_SDK_FAILED',
  'INVALID_CLASSIFICATION_RESULT'
]);

const stageReferences = async (group, directory, offset) => {
  const paths = [];
  for (const [index, source] of group.localImagePaths.entries()) {
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024) throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_REFERENCE_INVALID', '参考图片不可读取'
    );
    const bytes = await readFile(source);
    if (createHash('sha256').update(bytes).digest('hex') !== group.referenceSha256[index]) throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_REFERENCE_FINGERPRINT_CHANGED', '参考图片内容已变化，请重新准备队列'
    );
    const path = join(directory, `reference-${offset}-${index}${extname(source)}`);
    await writeFile(path, bytes, { flag: 'wx' });
    paths.push(path);
  }
  return paths;
};

export const createPromptBranchSdkRunner = ({
  createCodex = createPromptBranchSdkClient,
  assertRuntimeAvailable = async () => { resolveBundledCodexRuntime(); },
  readRuntimeConfig = readCodexRuntimeConfig,
  pageConcurrency = MAX_CLASSIFICATION_PAGE_CONCURRENCY,
  attemptTimeoutMs = DEFAULT_CLASSIFICATION_TURN_TIMEOUT_MS
} = {}) => {
  if (typeof createCodex !== 'function' || typeof assertRuntimeAvailable !== 'function'
    || typeof readRuntimeConfig !== 'function' || !Number.isSafeInteger(pageConcurrency)
    || pageConcurrency < 1 || pageConcurrency > MAX_CLASSIFICATION_PAGE_CONCURRENCY
    || !(attemptTimeoutMs === null || (Number.isSafeInteger(attemptTimeoutMs) && attemptTimeoutMs >= 1_000))) {
    throw new TypeError('classification SDK runner dependencies are invalid');
  }
  const run = async ({ session, signal = null, onProgress = () => {} }) => {
    if (signal?.aborted) throw classificationAborted(signal);
    const references = session.pendingReferenceAnalyses.map(referenceUnit)
      .map((unit) => prepareUnitForRun({ unit, session }));
    const pendingPages = session.pendingPages.map((page) => pageUnit(page, session.pages?.length ?? session.pendingPages.length));
    const preflightedPages = references.length ? null
      : pendingPages.map((unit) => prepareUnitForRun({ unit, session }));
    await assertRuntimeAvailable();
    const runtime = await readRuntimeConfig();
    const runtimeOptions = codexThreadRuntimeOptions(runtime);
    const concurrency = runtime.analysisConcurrency ?? pageConcurrency;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_CLASSIFICATION_PAGE_CONCURRENCY) {
      throw new TypeError('处理速度必须在 1–12 之间');
    }
    const codex = await createCodex();
    const directory = await mkdtemp(join(tmpdir(), 'ka-prompt-fill-'));
    const controller = new AbortController();
    const abort = () => controller.abort(classificationAborted(signal));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let attemptCount = 0;
    let toolRetryCount = 0;
    const referenceResults = [];
    const completedUnits = [];
    const failures = [];
    const failedReferences = new Set();
    const runUnit = async (unit, imagePaths, save) => {
      const outputContract = unit.kind === 'reference' ? referenceModelOutput()
        : classificationModelOutput(unit.page.items[0]);
      for (let retryIndex = 0; retryIndex <= 1; retryIndex += 1) {
        throwIfAborted(controller.signal);
        attemptCount += 1;
        notify(onProgress, {
          phase: unit.kind === 'reference' ? 'reference_analysis' : 'page_classification',
          unitKey: unit.key, retryIndex, attemptCount
        });
        let result;
        try {
          result = await runPromptBranchSdkAttempt({
            codex, input: [
              { type: 'text', text: unit.prompts[retryIndex] },
              ...imagePaths.map((path) => ({ type: 'local_image', path }))
            ], outputContract, workingDirectory: directory, runtimeOptions,
            signal: controller.signal, attemptTimeoutMs
          });
        } catch (error) {
          throwIfAborted(controller.signal);
          if (!RETRYABLE_CODES.has(error.code)) throw error;
          if (retryIndex === 0) {
            if (error.retryableToolViolation) toolRetryCount += 1;
            continue;
          }
          const failure = unitFailure(unit, error, retryIndex);
          failures.push(failure);
          notify(onProgress, { phase: 'classification_failed', unitKey: unit.key, code: error.code });
          return null;
        }
        throwIfAborted(controller.signal);
        // Persistence failures are never retried as model calls. The service
        // owns rollback; already-saved semantic checkpoints survive it.
        const saved = await save(result.value);
        completedUnits.push({ kind: unit.kind, key: unit.key, threadId: result.threadId, outputItemId: result.outputItemId });
        return { saved };
      }
    };
    try {
      for (const [index, unit] of references.entries()) {
        throwIfAborted(controller.signal);
        const paths = await stageReferences(unit.group, directory, index);
        const outcome = await runUnit(unit, paths, (value) => session.saveReferenceAnalysis(unit.group, value));
        if (outcome) referenceResults.push(outcome.saved);
        else failedReferences.add(unit.key);
      }
      const pageUnits = preflightedPages ?? pendingPages.map((unit) => prepareUnitForRun({ unit, session }));
      const pageResults = new Array(pageUnits.length);
      let cursor = 0;
      const worker = async () => {
        try {
          while (cursor < pageUnits.length) {
            throwIfAborted(controller.signal);
            const index = cursor++;
            const unit = pageUnits[index];
            if (unit.page.items.some((item) => failedReferences.has(item.referenceAnalysisFingerprint))) {
              failures.push(unitFailure(unit, new PromptBranchSdkError(
                'CODEX_CLASSIFICATION_REFERENCE_REQUIRED', '参考图分析未完成，本项未进行提示词装填'
              ), 0));
              continue;
            }
            const outcome = await runUnit(unit, [], (value) => session.savePageResult(
              unit.page, session.validatePageResult(unit.page, value)
            ));
            if (outcome) pageResults[index] = outcome.saved;
          }
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      };
      // Never roll back while a sibling is still saving a page or consuming an
      // SDK stream. Abort siblings on a fatal error, then drain every worker.
      const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, pageUnits.length) }, worker));
      const failed = workers.find((result) => result.status === 'rejected');
      if (failed) throw controller.signal.reason ?? failed.reason;
      throwIfAborted(controller.signal);
      return { referenceResults, pageResults: pageResults.filter(Boolean), completedUnits, failures, attemptCount, toolRetryCount };
    } finally {
      signal?.removeEventListener('abort', abort);
      await rm(directory, { recursive: true, force: true });
    }
  };
  return Object.freeze({ run, assertAvailable: assertRuntimeAvailable });
};
