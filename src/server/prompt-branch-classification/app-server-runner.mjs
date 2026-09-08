import { classificationModelOutput, referenceModelOutput } from './model-output.mjs';
import { isRecord, cloneValue, pageUnit, referenceUnit, prepareUnitForRun } from './app-server-input.mjs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

import { ManagedCodexThreadLifecycleError } from '../managed-codex-thread-lifecycle.mjs';
import {
  buildManagedThreadTitle
} from '../managed-codex-workspace/thread-display.mjs';
import {
  validateManagedClaimId,
  validateManagedExecutionId,
  validateManagedLane,
  validateManagedProjectId
} from '../managed-codex-workspace/contracts.mjs';
import { PromptBranchAppServerAttemptError, runPromptBranchAppServerAttempt } from './app-server-attempt.mjs';
// A normal field-analysis turn has no wall-clock deadline. Its terminal state
// comes from the App Server lifecycle; callers may inject a deadline only for
// controlled recovery tests or an explicitly configured policy.
export const DEFAULT_CLASSIFICATION_TURN_TIMEOUT_MS = null;
export const MAX_CLASSIFICATION_PAGE_CONCURRENCY = 12;

const isAbortSignalLike = (value) => value === null
  || (isRecord(value) && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function');

const isInside = (root, target) => {
  const offset = relative(root, target);
  return Boolean(offset) && offset !== '..'
    && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const sameWindowsPath = (left, right) => (
  resolve(left).toLocaleLowerCase('en-US') === resolve(right).toLocaleLowerCase('en-US')
);

const throwIfAborted = (signal) => {
  if (!signal?.aborted) return;
  throw new PromptBranchAppServerAttemptError(
    'CODEX_CLASSIFICATION_ABORTED',
    '提示词分支分类已取消',
    { cause: signal.reason ?? null }
  );
};

const timeoutError = (timeoutMs) => new PromptBranchAppServerAttemptError(
  'CODEX_CLASSIFICATION_TURN_TIMEOUT',
  `提示词分支分类单项超过 ${Math.round(timeoutMs / 1_000)} 秒仍未完成，已安全取消该 turn`
);

const withAttemptDeadline = async (signal, timeoutMs, operation) => {
  if (timeoutMs === null) return operation(signal);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal.reason ?? null);
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timer = setTimeout(() => controller.abort(timeoutError(timeoutMs)), timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
};

const mapWithConcurrency = async (values, maximum, operation) => {
  const results = new Array(values.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) return;
      results[index] = await operation(values[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(maximum, values.length) }, worker));
  return results;
};

const notifyProgressSafely = (onProgress, progress) => {
  try {
    Promise.resolve(onProgress(Object.freeze(progress))).catch(() => {});
  } catch {
    // Progress is diagnostic only.  It must never strand an authoritative
    // claim between identity creation and settlement.
  }
};

const requirePinAdapter = (pinAdapter) => {
  if (!isRecord(pinAdapter) || typeof pinAdapter.supported !== 'boolean'
    || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_PIN_ADAPTER_INVALID',
      '分类 App Server runner 的线程置顶适配器合同无效'
    );
  }
  return pinAdapter;
};

const requireSession = (session) => {
  if (!isRecord(session)
    || !Array.isArray(session.pendingReferenceAnalyses)
    || !Array.isArray(session.pendingPages)
    || typeof session.saveReferenceAnalysis !== 'function'
    || typeof session.referenceObservationsForPage !== 'function'
    || typeof session.validatePageResult !== 'function'
    || typeof session.savePageResult !== 'function') {
    throw new TypeError('classification session does not implement the App Server runner contract');
  }
  return session;
};

const normalizeProject = (project) => {
  if (!isRecord(project) || typeof project.projectName !== 'string' || !project.projectName) {
    throw new TypeError('classification project context is invalid');
  }
  return Object.freeze({
    projectId: validateManagedProjectId(project.projectId),
    projectName: project.projectName,
    lane: validateManagedLane(project.lane),
    executionId: validateManagedExecutionId(project.executionId)
  });
};

const validateRunnerDependencies = ({
  withClientAdmission,
  managedCwd,
  managedWorkspace,
  threadStartCoordinator,
  attemptIdentityFactory,
  attemptLedgerFactory,
  settleAttempt,
  model,
  effort,
  attemptTimeoutMs = DEFAULT_CLASSIFICATION_TURN_TIMEOUT_MS,
  pageConcurrency = MAX_CLASSIFICATION_PAGE_CONCURRENCY
}) => {
  if (typeof withClientAdmission !== 'function'
    || typeof managedCwd !== 'string' || !isAbsolute(managedCwd)
    || !isRecord(managedWorkspace)
    || typeof managedWorkspace.prepare !== 'function'
    || typeof managedWorkspace.captureSourceFingerprint !== 'function'
    || typeof managedWorkspace.copyInput !== 'function'
    || typeof managedWorkspace.workspaceRoot !== 'string'
    || !sameWindowsPath(managedWorkspace.workspaceRoot, managedCwd)
    || !isRecord(threadStartCoordinator)
    || typeof attemptIdentityFactory !== 'function'
    || typeof attemptLedgerFactory !== 'function'
    || typeof settleAttempt !== 'function'
    || !(attemptTimeoutMs === null || (Number.isSafeInteger(attemptTimeoutMs)
      && attemptTimeoutMs >= 1_000 && attemptTimeoutMs <= 30 * 60_000))
    || !Number.isSafeInteger(pageConcurrency) || pageConcurrency < 1
    || pageConcurrency > MAX_CLASSIFICATION_PAGE_CONCURRENCY
    || !(model === null || model === undefined || (typeof model === 'string' && model))
    || !(effort === null || effort === undefined || (typeof effort === 'string' && effort))) {
    throw new TypeError('classification App Server runner dependencies are invalid');
  }
};

const validateAttemptIdentity = (identity, project, seenClaimIds) => {
  if (!isRecord(identity)) throw new TypeError('attemptIdentityFactory must return an object');
  const projectId = validateManagedProjectId(identity.projectId);
  const lane = validateManagedLane(identity.lane);
  const executionId = validateManagedExecutionId(identity.executionId);
  const claimId = validateManagedClaimId(identity.claimId);
  if (projectId !== project.projectId || lane !== project.lane
    || executionId !== project.executionId) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH',
      '权威 classification attempt identity 与当前项目/lane/execution 不一致'
    );
  }
  if (seenClaimIds.has(claimId)) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_ATTEMPT_ID_REUSED',
      '分类重试必须原子退休旧 claim，并使用全新 claim identity'
    );
  }
  seenClaimIds.add(claimId);
  return Object.freeze(cloneValue(identity, 'classification attempt identity'));
};

const stageReferenceImages = async ({ managedWorkspace, managedCwd, unit, attemptIdentity }) => {
  const stagedPaths = [];
  for (let index = 0; index < unit.group.localImagePaths.length; index += 1) {
    const sourcePath = unit.group.localImagePaths[index];
    const expectedSha256 = unit.group.referenceSha256[index];
    const sourceFingerprint = await managedWorkspace.captureSourceFingerprint(sourcePath);
    if (sourceFingerprint?.sha256 !== expectedSha256) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_REFERENCE_FINGERPRINT_CHANGED',
        '参考图 SHA-256 与 classification session 快照不一致',
        { details: { index, expectedSha256, actualSha256: sourceFingerprint?.sha256 ?? null } }
      );
    }
    const fileExtension = extname(sourcePath).slice(1).toLowerCase();
    const inputId = `reference-${String(index + 1).padStart(4, '0')}`;
    const copied = await managedWorkspace.copyInput({
      projectId: attemptIdentity.projectId,
      lane: attemptIdentity.lane,
      executionId: attemptIdentity.executionId,
      claimId: attemptIdentity.claimId,
      inputId,
      inputRole: 'reference',
      fileExtension,
      sourcePath,
      expectedSourceFingerprint: sourceFingerprint
    });
    if (copied?.receipt?.version !== 1
      || copied?.receipt?.projectId !== attemptIdentity.projectId
      || copied?.receipt?.lane !== attemptIdentity.lane
      || copied?.receipt?.executionId !== attemptIdentity.executionId
      || copied?.receipt?.claimId !== attemptIdentity.claimId
      || copied?.receipt?.inputId !== inputId
      || copied?.receipt?.inputRole !== 'reference'
      || copied?.receipt?.sourceFingerprint?.sha256 !== expectedSha256
      || copied?.receipt?.destination?.sha256 !== expectedSha256
      || copied?.receipt?.destination?.relativePath !== `inputs/${inputId}.${fileExtension}`
      || typeof copied.inputPath !== 'string'
      || !isInside(resolve(managedCwd), resolve(copied.inputPath))) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_REFERENCE_COPY_INVALID',
        'A1 托管参考图复制没有返回匹配 SHA 和 managedCwd 的 exact receipt'
      );
    }
    stagedPaths.push(copied.inputPath);
  }
  return Object.freeze(stagedPaths);
};

const PROTECTED_RECOVERY_CODES = new Set([
  'CODEX_CLASSIFICATION_INTERRUPT_UNCERTAIN',
  'CODEX_CLASSIFICATION_FAILURE_SETTLEMENT_FAILED',
  'CODEX_MANAGED_THREAD_LEDGER_FAILED',
  'CODEX_TURN_START_LEDGER_FAILED',
  'CODEX_THREAD_START_RECONCILIATION_FAILED',
  'CODEX_THREAD_START_RECONCILIATION_NOT_FOUND',
  'CODEX_THREAD_START_RECONCILIATION_AMBIGUOUS',
  'CODEX_THREAD_START_RECONCILIATION_PROOF_FAILED',
  'CODEX_THREAD_START_RECONCILIATION_EVIDENCE_FAILED'
]);

const needsProtectedRecovery = (error) => error?.protectedRecovery === true
  || error?.outcomeUnknown === true
  || PROTECTED_RECOVERY_CODES.has(error?.code)
  || error?.classificationBusinessCommitted === true
  || error?.classificationSettlementComplete === true;

const markSettlementComplete = (error) => {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    try {
      error.classificationSettlementComplete = true;
    } catch {
      // A foreign frozen error can still be thrown after the proven settlement.
    }
  }
  return error;
};

const settleCreatedAttemptFailure = async ({
  settleAttempt,
  attemptIdentity,
  unit,
  retryIndex,
  error
}) => {
  let settlement;
  try {
    settlement = await settleAttempt(Object.freeze({
      attemptIdentity: cloneValue(attemptIdentity, 'classification attempt identity'),
      outcome: 'classification_failed',
      threadId: typeof error?.threadId === 'string' ? error.threadId : null,
      turnId: typeof error?.turnId === 'string' ? error.turnId : null,
      businessCommitted: false,
      unit: Object.freeze({ kind: unit.kind, key: unit.key }),
      retryIndex,
      error
    }));
  } catch (cause) {
    const settlementError = new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_FAILURE_SETTLEMENT_FAILED',
      '分类 claim 在确定性派发前失败后无法完成 classification_failed 落库与容量释放',
      { cause, details: { originalCode: error?.code ?? null } }
    );
    settlementError.protectedRecovery = true;
    settlementError.attemptIdentity = cloneValue(attemptIdentity, 'classification attempt identity');
    throw settlementError;
  }
  if (!isRecord(settlement) || settlement.businessCommitted !== true
    || settlement.capacityReleased !== true) {
    const settlementError = new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED',
      '分类 claim 的失败收尾缺少 businessCommitted 与 capacityReleased 证明',
      {
        details: {
          originalCode: error?.code ?? null,
          businessCommitted: settlement?.businessCommitted ?? null,
          capacityReleased: settlement?.capacityReleased ?? null
        }
      }
    );
    settlementError.protectedRecovery = true;
    settlementError.attemptIdentity = cloneValue(attemptIdentity, 'classification attempt identity');
    throw settlementError;
  }
  markSettlementComplete(error);
};

const unitFailure = ({ unit, error, retryCount }) => Object.freeze({
  version: 1,
  kind: unit.kind,
  key: unit.key,
  outcome: 'classification_failed',
  code: typeof error?.code === 'string' ? error.code : 'CODEX_CLASSIFICATION_FAILED',
  message: typeof error?.message === 'string' ? error.message : '分类失败',
  retryCount
});

export const createPromptBranchAppServerRunner = (options = {}) => {
  validateRunnerDependencies(options);
  const {
    withClientAdmission,
    managedCwd,
    managedWorkspace,
    threadStartCoordinator,
    pinAdapter,
    attemptIdentityFactory,
    attemptLedgerFactory,
    settleAttempt,
    model = null,
    effort = null,
    attemptTimeoutMs = DEFAULT_CLASSIFICATION_TURN_TIMEOUT_MS,
    pageConcurrency = MAX_CLASSIFICATION_PAGE_CONCURRENCY
  } = options;

  const run = async ({ session: rawSession, project: rawProject, signal = null, onProgress = () => {} } = {}) => {
    const session = requireSession(rawSession);
    const project = normalizeProject(rawProject);
    if (!isAbortSignalLike(signal) || typeof onProgress !== 'function') {
      throw new TypeError('classification App Server run options are invalid');
    }
    if (session.pendingReferenceAnalyses.length === 0 && session.pendingPages.length === 0) {
      return Object.freeze({
        referenceResults: Object.freeze([]),
        pageResults: Object.freeze([]),
        completedUnits: Object.freeze([]),
        failures: Object.freeze([]),
        attemptCount: 0,
        toolRetryCount: 0
      });
    }

    throwIfAborted(signal);
    const fixedPinAdapter = requirePinAdapter(pinAdapter);
    const referenceUnits = session.pendingReferenceAnalyses
      .map(referenceUnit)
      .map((unit) => prepareUnitForRun({ unit, session }));
    const pendingPageUnits = session.pendingPages
      .map((page) => pageUnit(page, session.pages?.length ?? session.pendingPages.length));
    // Pages without reference-analysis dependencies can be fully preflighted
    // before workspace preparation and App Server admission.  Pages that do
    // depend on reference observations are prepared only after those exact
    // observations have been durably saved; freezing them here would silently
    // send an empty/stale observation list.
    const preflightedPageUnits = referenceUnits.length === 0
      ? pendingPageUnits.map((unit) => prepareUnitForRun({ unit, session }))
      : null;
    throwIfAborted(signal);
    await managedWorkspace.prepare();
    throwIfAborted(signal);
    const seenClaimIds = new Set();
    let attemptCount = 0;
    let toolRetryCount = 0;

    return withClientAdmission(async (client, runtimeStatus) => {
      throwIfAborted(signal);
      const runUnit = async (unit, validateAndSaveForUnit) => {
        const outputContract = unit.kind === 'reference'
          ? referenceModelOutput() : classificationModelOutput(unit.page.items[0]);
        for (let retryIndex = 0; retryIndex <= 1; retryIndex += 1) {
          throwIfAborted(signal);
          const identityContext = Object.freeze({
            version: 1,
            projectId: project.projectId,
            lane: project.lane,
            executionId: project.executionId,
            unitKind: unit.kind,
            unitKey: unit.key,
            retryIndex,
            runtimeGeneration: typeof runtimeStatus?.runtimeGeneration === 'string'
              ? runtimeStatus.runtimeGeneration
              : null
          });
          let attemptIdentity = null;
          let attemptCallStarted = false;
          try {
            const rawAttemptIdentity = await attemptIdentityFactory(identityContext);
            attemptIdentity = validateAttemptIdentity(
              rawAttemptIdentity,
              project,
              seenClaimIds
            );
            attemptCount += 1;
            throwIfAborted(signal);
            const attemptLedger = await attemptLedgerFactory(Object.freeze({
              attemptIdentity,
              unit: Object.freeze({ kind: unit.kind, key: unit.key }),
              retryIndex
            }));
            if (!isRecord(attemptLedger)) {
              throw new TypeError('attemptLedgerFactory must return one authoritative ledger object');
            }
            const activeName = buildManagedThreadTitle({
              projectName: project.projectName,
              projectId: project.projectId,
              lane: project.lane,
              assetLabel: unit.assetLabel,
              state: 'running'
            });
            const completedName = buildManagedThreadTitle({
              projectName: project.projectName,
              projectId: project.projectId,
              lane: project.lane,
              assetLabel: unit.assetLabel,
              state: 'completed'
            });
            const failedName = buildManagedThreadTitle({
              projectName: project.projectName,
              projectId: project.projectId,
              lane: project.lane,
              assetLabel: unit.assetLabel,
              state: 'cancelled'
            });
            const localImagePaths = unit.kind === 'reference'
              ? await stageReferenceImages({
                managedWorkspace,
                managedCwd,
                unit,
                attemptIdentity
              })
              : [];
            const input = [
              {
                type: 'text',
                text: unit.prompts[retryIndex],
                text_elements: []
              },
              ...localImagePaths.map((path) => ({ type: 'localImage', path }))
            ];
            await notifyProgressSafely(onProgress, {
              phase: unit.kind === 'reference' ? 'reference_analysis' : 'page_classification',
              unitKey: unit.key,
              retryIndex,
              attemptCount
            });
            throwIfAborted(signal);
            attemptCallStarted = true;
            const result = await withAttemptDeadline(signal, attemptTimeoutMs, (attemptSignal) => (
              runPromptBranchAppServerAttempt({
                client,
                managedCwd,
                attemptLedger,
                threadStartCoordinator,
                pinAdapter: fixedPinAdapter,
                attemptIdentity,
                activeName,
                completedName,
                failedName,
                input,
                outputSchema: outputContract.schema,
                validateAndSave: (value, evidence) => validateAndSaveForUnit(
                  outputContract.restore(value), evidence
                ),
                settleAttempt: (settlement) => settleAttempt(Object.freeze({
                  ...settlement,
                  unit: Object.freeze({ kind: unit.kind, key: unit.key }),
                  retryIndex
                })),
                model,
                effort,
                signal: attemptSignal
              })
            ));
            const pinWarnings = [
              result.pinWarning,
              ...(Array.isArray(result.pinWarnings) ? result.pinWarnings : [])
            ].filter(Boolean);
            if (pinWarnings.length > 0) {
              notifyProgressSafely(onProgress, {
                phase: 'thread_pin_warning',
                unitKey: unit.key,
                retryIndex,
                attemptCount,
                warnings: cloneValue(pinWarnings, 'thread pin warnings')
              });
            }
            return Object.freeze({ ok: true, result });
          } catch (error) {
            if (attemptIdentity && !needsProtectedRecovery(error)
              && (!attemptCallStarted || error?.deterministicPreDispatch === true)) {
              await settleCreatedAttemptFailure({
                settleAttempt,
                attemptIdentity,
                unit,
                retryIndex,
                error
              });
            }
            const safelyRetryable = error?.classificationSettlementComplete === true
              && (error?.retryableToolViolation === true
                || error?.code === 'CODEX_CLASSIFICATION_TURN_TIMEOUT'
                || error?.code === 'CODEX_CLASSIFICATION_TURN_NOT_COMPLETED');
            if (safelyRetryable && retryIndex === 0) {
              if (error?.retryableToolViolation === true) toolRetryCount += 1;
              continue;
            }
            if (safelyRetryable && retryIndex === 1) {
              const failure = unitFailure({ unit, error, retryCount: 1 });
              await notifyProgressSafely(onProgress, {
                phase: 'classification_failed',
                unitKey: unit.key,
                retryIndex,
                attemptCount,
                code: failure.code
              });
              return Object.freeze({ ok: false, failure });
            }
            throw error;
          }
        }
        throw new PromptBranchAppServerAttemptError(
          'CODEX_CLASSIFICATION_RETRY_EXHAUSTED',
          '分类工具违规重试已耗尽'
        );
      };

      const referenceResults = [];
      const completedUnits = [];
      const failures = [];
      const failedReferenceFingerprints = new Set();
      for (const unit of referenceUnits) {
        throwIfAborted(signal);
        const outcome = await runUnit(unit, async (value) => (
          session.saveReferenceAnalysis(unit.group, value)
        ));
        if (!outcome.ok) {
          failures.push(outcome.failure);
          failedReferenceFingerprints.add(unit.key);
          continue;
        }
        referenceResults.push(outcome.result.saved);
        completedUnits.push(Object.freeze({
          kind: unit.kind,
          key: unit.key,
          outputItemId: outcome.result.outputItemId,
          threadId: outcome.result.threadId,
          turnId: outcome.result.turnId
        }));
      }

      const pageResults = [];
      const pageUnits = preflightedPageUnits
        ?? pendingPageUnits.map((unit) => prepareUnitForRun({ unit, session }));
      const pageOutcomes = await mapWithConcurrency(pageUnits, pageConcurrency, async (unit) => {
        throwIfAborted(signal);
        const missingReference = unit.page.items.some(({ referenceAnalysisFingerprint }) => (
          typeof referenceAnalysisFingerprint === 'string'
          && failedReferenceFingerprints.has(referenceAnalysisFingerprint)
        ));
        if (missingReference) {
          return Object.freeze({ ok: false, failure: unitFailure({
            unit,
            error: new PromptBranchAppServerAttemptError(
              'CODEX_CLASSIFICATION_REFERENCE_REQUIRED',
              '资产依赖的参考图视觉分析已安全失败，本项未调用新的分类 turn'
            ),
            retryCount: 0
          }) });
        }
        return runUnit(unit, async (value) => {
          const validated = session.validatePageResult(unit.page, value);
          return session.savePageResult(unit.page, validated);
        });
      });
      for (const [index, outcome] of pageOutcomes.entries()) {
        const unit = pageUnits[index];
        if (!outcome.ok) {
          failures.push(outcome.failure);
          continue;
        }
        pageResults.push(outcome.result.saved);
        completedUnits.push(Object.freeze({
          kind: unit.kind,
          key: unit.key,
          outputItemId: outcome.result.outputItemId,
          threadId: outcome.result.threadId,
          turnId: outcome.result.turnId
        }));
      }

      return Object.freeze({
        referenceResults: Object.freeze(referenceResults),
        pageResults: Object.freeze(pageResults),
        completedUnits: Object.freeze(completedUnits),
        failures: Object.freeze(failures),
        attemptCount,
        toolRetryCount
      });
    });
  };

  return Object.freeze({ run, managedCwd });
};
