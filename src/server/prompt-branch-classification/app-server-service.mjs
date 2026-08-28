import { isAbsolute, resolve } from 'node:path';

import {
  validateManagedExecutionId,
  validateManagedProjectId
} from '../managed-codex-workspace/contracts.mjs';
import { createPromptBranchClassificationSession } from '../prompt-branch-classification.mjs';

const NOOP = () => {};
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const isAbortSignalLike = (value) => value === null
  || (isRecord(value)
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function');

const cleanRequiredText = (value, label, maximumLength) => {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > maximumLength
    || value.trim() !== value
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_PROJECT_INVALID',
      `分类项目的 ${label} 无效`
    );
  }
  return value;
};

const samePath = (left, right) => (
  resolve(left).toLocaleLowerCase('en-US')
  === resolve(right).toLocaleLowerCase('en-US')
);

const normalizeProjectRecord = (raw, expectedProjectId) => {
  if (!isRecord(raw) || !isRecord(raw.metadata)) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_PROJECT_INVALID',
      '分类项目记录结构无效'
    );
  }
  const projectId = validateManagedProjectId(raw.metadata.projectId);
  if (projectId !== expectedProjectId
    || raw.metadata.storageMode !== 'isolated-project'
    || raw.metadata.availability !== 'available'
    || typeof raw.rootPath !== 'string'
    || !isAbsolute(raw.rootPath)) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_PROJECT_INVALID',
      '分类项目记录没有唯一指向可用的隔离项目根'
    );
  }
  const rootIdentity = cleanRequiredText(raw.identity, 'root identity', 512);
  const displayName = cleanRequiredText(raw.metadata.displayName, 'displayName', 200);
  return Object.freeze({
    projectId,
    rootPath: resolve(raw.rootPath),
    rootIdentity,
    displayName,
    storageMode: raw.metadata.storageMode,
    availability: raw.metadata.availability
  });
};

const sameProjectRecord = (left, right) => left.projectId === right.projectId
  && samePath(left.rootPath, right.rootPath)
  && left.rootIdentity === right.rootIdentity
  && left.displayName === right.displayName
  && left.storageMode === right.storageMode
  && left.availability === right.availability;

const canonicalTime = (value, label) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_RUN_INVALID',
      `分类 run 的 ${label} 无效`
    );
  }
  return value;
};

const normalizeClassificationScope = (raw, {
  runId,
  expectedPresetConfirmedAt
}) => {
  const scope = raw?.classificationScope;
  const reference = raw?.candidateSnapshotReference;
  if (!isRecord(raw) || Object.keys(raw).sort().join('\0')
      !== ['candidateSnapshotReference', 'classificationScope'].sort().join('\0')
    || !isRecord(scope)
    || Object.keys(scope).sort().join('\0')
      !== ['version', 'batchConfirmedAt', 'itemKeys', 'hasMore', 'cursor', 'candidateFingerprint']
        .sort().join('\0')
    || scope.version !== 1
    || scope.batchConfirmedAt !== expectedPresetConfirmedAt
    || !Array.isArray(scope.itemKeys)
    || scope.itemKeys.length > 50_000
    || new Set(scope.itemKeys).size !== scope.itemKeys.length
    || scope.itemKeys.some((key) => typeof key !== 'string' || !key
      || key.length > 200 || /[\\/\u0000-\u001f\u007f]/u.test(key))
    || typeof scope.hasMore !== 'boolean'
    || !Number.isSafeInteger(scope.cursor) || scope.cursor < 0
    || !SHA256_PATTERN.test(scope.candidateFingerprint)
    || !isRecord(reference)
    || Object.keys(reference).sort().join('\0')
      !== [
        'version', 'runId', 'batchConfirmedAt', 'batchFingerprint',
        'candidateFingerprint', 'scopeStartCursor'
      ].sort().join('\0')
    || reference.version !== 1
    || reference.runId !== runId
    || reference.batchConfirmedAt !== scope.batchConfirmedAt
    || !SHA256_PATTERN.test(reference.batchFingerprint)
    || reference.candidateFingerprint !== scope.candidateFingerprint
    || !Number.isSafeInteger(reference.scopeStartCursor)
    || reference.scopeStartCursor < 0
    || reference.scopeStartCursor > scope.cursor) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_SCOPE_INVALID',
      '分类冻结范围与候选快照引用不一致'
    );
  }
  return Object.freeze({
    classificationScope: Object.freeze({
      ...scope,
      itemKeys: Object.freeze([...scope.itemKeys])
    }),
    candidateSnapshotReference: Object.freeze({ ...reference })
  });
};

const normalizeRuntime = (raw, project) => {
  if (!isRecord(raw)
    || raw.projectId !== project.projectId
    || typeof raw.projectRoot !== 'string'
    || !isAbsolute(raw.projectRoot)
    || !samePath(raw.projectRoot, project.rootPath)
    || typeof raw.scriptsRoot !== 'string'
    || !isAbsolute(raw.scriptsRoot)) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_RUNTIME_INVALID',
      '分类项目 runtime 没有绑定 exact project record'
    );
  }
  return Object.freeze({
    projectId: raw.projectId,
    projectRoot: resolve(raw.projectRoot),
    scriptsRoot: resolve(raw.scriptsRoot)
  });
};

const normalizeRunnerResult = (raw) => {
  if (!isRecord(raw)
    || !Array.isArray(raw.pageResults)
    || !Array.isArray(raw.failures)
    || !Number.isSafeInteger(raw.attemptCount)
    || raw.attemptCount < 0
    || !Number.isSafeInteger(raw.toolRetryCount)
    || raw.toolRetryCount < 0) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_RUNNER_RESULT_INVALID',
      '分类 App Server runner 返回结构无效'
    );
  }
  return raw;
};

const normalizeCommitResult = (raw) => {
  if (!isRecord(raw)
    || !Number.isSafeInteger(raw.processedCount)
    || raw.processedCount < 0
    || !Number.isSafeInteger(raw.semanticPageCount)
    || raw.semanticPageCount < 0
    || !Number.isSafeInteger(raw.classificationFailureCount)
    || raw.classificationFailureCount < 0) {
    throw new PromptBranchAppServerClassificationServiceError(
      'CODEX_CLASSIFICATION_COMMIT_RESULT_INVALID',
      '提示词分支 commit 返回结构无效'
    );
  }
  return raw;
};

const needsProtectedRecovery = (error) => error?.protectedRecovery === true
  || error?.outcomeUnknown === true
  || error?.classificationBusinessCommitted === true;

export class PromptBranchAppServerClassificationServiceError extends Error {
  constructor(code, message, { cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PromptBranchAppServerClassificationServiceError';
    this.code = code;
  }
}

export function createUnavailablePromptBranchAppServerClassificationService() {
  const unavailable = () => new PromptBranchAppServerClassificationServiceError(
    'CODEX_APP_SERVER_CLASSIFICATION_UNAVAILABLE',
    '当前环境没有可用的 Codex App Server 分类运行时'
  );
  const assertAvailable = async () => { throw unavailable(); };
  const run = async () => { throw unavailable(); };
  return Object.freeze({ assertAvailable, run });
}

export function createPromptBranchAppServerClassificationService({
  assertAppServerAvailable,
  resolveProjectRecord,
  materializeProjectRuntime,
  appServerRunner,
  resolveClassificationScope,
  createClassificationSession = createPromptBranchClassificationSession
} = {}) {
  if (typeof assertAppServerAvailable !== 'function'
    || typeof resolveProjectRecord !== 'function'
    || typeof materializeProjectRuntime !== 'function'
    || !isRecord(appServerRunner)
    || typeof appServerRunner.run !== 'function'
    || typeof resolveClassificationScope !== 'function'
    || typeof createClassificationSession !== 'function') {
    throw new TypeError('dedicated App Server classification service dependencies are invalid');
  }

  const assertAvailable = async () => {
    await assertAppServerAvailable();
    return true;
  };

  const run = async ({
    projectId: rawProjectId,
    executionId: rawExecutionId,
    runId,
    expectedPresetConfirmedAt,
    runCreatedAt,
    signal = null,
    onProgress = NOOP
  } = {}) => {
    const projectId = validateManagedProjectId(rawProjectId);
    const executionId = validateManagedExecutionId(rawExecutionId);
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new PromptBranchAppServerClassificationServiceError(
        'CODEX_CLASSIFICATION_RUN_INVALID',
        '分类 runId 无效'
      );
    }
    canonicalTime(expectedPresetConfirmedAt, 'presetConfirmedAt');
    canonicalTime(runCreatedAt, 'createdAt');
    if (!isAbortSignalLike(signal) || typeof onProgress !== 'function') {
      throw new TypeError('classification service run options are invalid');
    }

    // Availability is intentionally checked before project lookup or any
    // materialization/transaction write. An unavailable App Server must fail
    // closed without touching project state.
    await assertAvailable();

    const project = normalizeProjectRecord(
      await resolveProjectRecord(projectId),
      projectId
    );
    const runtime = normalizeRuntime(await materializeProjectRuntime({
      projectId,
      projectRoot: project.rootPath,
      expectedProjectRootIdentity: project.rootIdentity
    }), project);

    // Materialization can be comparatively long. Re-resolve through the
    // authoritative index before opening the classification transaction so a
    // replaced project root or renamed/rebound record cannot inherit this run.
    const verifiedProject = normalizeProjectRecord(
      await resolveProjectRecord(projectId),
      projectId
    );
    if (!sameProjectRecord(project, verifiedProject)) {
      throw new PromptBranchAppServerClassificationServiceError(
        'CODEX_CLASSIFICATION_PROJECT_IDENTITY_CHANGED',
        '分类项目身份在 runtime materialize 期间发生变化'
      );
    }

    const frozenScope = normalizeClassificationScope(await resolveClassificationScope({
      projectId,
      runId,
      expectedPresetConfirmedAt,
      runCreatedAt,
      signal
    }), { runId, expectedPresetConfirmedAt });
    const finalProject = normalizeProjectRecord(
      await resolveProjectRecord(projectId),
      projectId
    );
    if (!sameProjectRecord(project, finalProject)) {
      throw new PromptBranchAppServerClassificationServiceError(
        'CODEX_CLASSIFICATION_PROJECT_IDENTITY_CHANGED',
        '分类项目身份在冻结候选范围期间发生变化'
      );
    }

    const session = await createClassificationSession(project.rootPath, {
      softwareScriptsRoot: runtime.scriptsRoot,
      signal,
      onProgress,
      classificationScope: frozenScope.classificationScope,
      candidateSnapshotReference: frozenScope.candidateSnapshotReference
    });
    if (!isRecord(session)
      || typeof session.commit !== 'function'
      || typeof session.rollback !== 'function') {
      throw new TypeError('classification session contract is invalid');
    }

    try {
      const runnerResult = normalizeRunnerResult(await appServerRunner.run({
        session,
        project: Object.freeze({
          projectId,
          projectName: project.displayName,
          lane: 'generation',
          executionId
        }),
        signal,
        onProgress
      }));
      const rawCommitted = await session.commit(
        runnerResult.pageResults,
        runnerResult.failures
      );
      let committed;
      try {
        committed = normalizeCommitResult(rawCommitted);
      } catch (error) {
        // A resolved commit is authoritative even if its public summary is
        // malformed. Preserve the committed transaction and force recovery at
        // the service boundary instead of attempting to undo business state.
        error.classificationBusinessCommitted = true;
        throw error;
      }
      return Object.freeze({
        version: 1,
        projectId,
        executionId,
        processedCount: committed.processedCount,
        semanticPageCount: committed.semanticPageCount,
        classificationFailureCount: committed.classificationFailureCount,
        attemptCount: runnerResult.attemptCount,
        toolRetryCount: runnerResult.toolRetryCount
      });
    } catch (error) {
      if (needsProtectedRecovery(error) || session.committed === true) throw error;
      try {
        await session.rollback();
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          '提示词分支 App Server 分类失败且事务回滚失败'
        );
      }
      throw error;
    }
  };

  return Object.freeze({ assertAvailable, run });
}
