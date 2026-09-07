import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createBuiltinGenerationSupervisor } from '../src/server/builtin-generation-supervisor.mjs';
import {
  createBuiltinGenerationRun,
  updateBuiltinGenerationRun,
  validateBuiltinGenerationRun
} from '../src/server/builtin-generation/supervisor-state.mjs';
import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import {
  createClassificationTaskCoordinator
} from '../src/server/builtin-generation/classification-task-coordinator.mjs';
import {
  applyGenerationCancellationSummary
} from '../src/server/builtin-generation/generation-control-port.mjs';

const availableClassificationService = (overrides = {}) => ({
  async assertAvailable() {},
  async run() { return { committed: true }; },
  ...overrides
});

const counts = (overrides = {}) => ({
  total: 2,
  selected: 2,
  unselected: 0,
  pending: 2,
  completed: 0,
  failed: 0,
  active: 0,
  ...overrides
});

const handoff = (status, reasonCode, overrides = {}) => ({
  version: 3,
  projectId: 'project-a',
  status,
  reasonCode,
  message: reasonCode,
  queueEstablished: true,
  presetConfigured: true,
  counts: counts(),
  quota: { limit: 0, claimed: 0, remaining: null },
  activeBackend: null,
  enabledSheets: ['角色'],
  concurrency: { configured: 4, effective: 4 },
  ...overrides
});

const recoveryQuarantine = (state) => createQuarantinedResult({
  claimId: `claim-${state.replaceAll('_', '-')}`,
  executionId: `execution-${'e'.repeat(32)}`,
  lane: 'generation',
  assetKey: `asset-${state}`,
  reasonCode: state === 'project_integrity_blocked'
    ? 'FORMAL_OUTPUT_HASH_CONFLICT'
    : 'PNG_SHA256_MISMATCH',
  message: state,
  generatedImagePath: null,
  pngSha256: null,
  threadId: null,
  turnId: null,
  itemId: null,
  createdAt: '2026-08-20T08:00:00.000Z',
  availableActions: ['recheck_quarantined_result', 'discard_quarantined_result']
});

const recoverySummary = (state, overrides = {}) => {
  const quarantinedResults = state.includes('integrity_blocked')
    ? [recoveryQuarantine(state)]
    : [];
  return {
    state,
    detected: quarantinedResults.length,
    recovered: 0,
    retryQueued: 0,
    blocked: quarantinedResults.length,
    nextRetryAt: state === 'retry_wait' ? '2026-08-20T08:00:30.000Z' : null,
    message: state,
    quarantinedResults,
    blockedCount: quarantinedResults.length,
    projectIntegrityBlocked: state === 'project_integrity_blocked',
    ...overrides
  };
};

const eventually = async (operation, { attempts = 500 } = {}) => {
  let lastValue;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    lastValue = await operation();
    if (lastValue) return lastValue;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`condition did not become true; last value: ${String(lastValue)}`);
};

const legacyRecoverySummary = (result, input) => {
  const detected = result.detected ?? result.detectedDuringRecovery ?? 0;
  const recovered = result.recovered ?? result.completedDuringRecovery ?? 0;
  const state = result.projectIntegrityBlocked ? 'project_integrity_blocked'
    : result.recoveryPending || result.recoveryBlocked ? 'retry_wait'
        : result.executionIsolated ? 'no_trusted_image'
          : 'recovered';
  const blocked = result.blocked ?? (state.includes('integrity_blocked') ? 1 : 0);
  return recoverySummary(state, {
    detected,
    recovered,
    blocked,
    nextRetryAt: state === 'retry_wait'
      ? new Date(Date.parse(input.observedAt) + 30_000).toISOString()
      : null,
    message: result.message ?? state
  });
};

const fixture = async ({
  initialHandoff = handoff('blocked', 'BATCH_OUT_OF_SYNC'),
  startTaskError = null,
  discardQueueError = null,
  recoverCurrentResult = null,
  recoverCurrentHandler = null,
  controlStepHandler = null,
  controlStepResult = null,
  reuseClassificationResult = { reused: false },
  reuseClassificationHandler = null,
  classificationCacheAvailable = reuseClassificationResult.reused === true,
  hasClassificationCacheHandler = null,
  useExecutionLease = false,
  quarantineActionResolver = undefined,
  productionCoordinatorEnabled = false,
  createManagedImagegenExecutionHandler = null,
  releasePreparedManagedExecutionHandler = null,
  releaseProjectExecutionHandler = null,
  sealPendingRebuildPresetHandler = null,
  freezeSealedRebuildCandidatesHandler = null,
  stopNewClaimsHandler = null,
  resumeGenerationHandler = null,
  resolveGenerationControlHandler = null,
  activateSealedRebuildPresetHandler = null,
  cancelSealedRebuildPresetHandler = null,
  getHandoffStatusHandler = null,
  readPresetHandler = null,
  projectIntegrityGate = null
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-builtin-supervisor-'));
  const preset = { confirmedAt: '2026-08-20T08:00:00.000Z' };
  const tasks = [];
  let currentHandoff = structuredClone(initialHandoff);
  let invalidations = 0;
  let pauses = 0;
  let cancels = 0;
  let discards = 0;
  let resumes = 0;
  let recoveries = 0;
  let classificationReuses = 0;
  let executionReleases = 0;
  let sealedRebuilds = 0;
  let frozenRebuilds = 0;
  let activatedRebuilds = 0;
  let lastSealedRunId = null;
  let uuid = 0;
  let clock = new Date('2026-08-20T08:00:00.000Z');
  let currentStartTaskError = startTaskError;
  let currentDiscardQueueError = discardQueueError;
  const controlInputs = [];
  const admissionStops = [];
  const rebuildDecisions = new Map();
  const taskRunner = {
    listTasks: () => tasks.map((task) => ({ ...task })),
    hasActiveTask: () => tasks.some((task) => ['queued', 'running', 'pausing'].includes(task.status)),
    startTask(input) {
      if (currentStartTaskError) throw currentStartTaskError;
      const task = { ...input, taskId: `task-${tasks.length + 1}`, status: 'running' };
      tasks.push(task);
      return { ...task };
    },
    async pauseTask(taskId) {
      const task = tasks.find((candidate) => candidate.taskId === taskId);
      task.status = 'paused';
      return { ...task };
    }
  };
  const classificationService = {
    async assertAvailable() {
      if (currentStartTaskError) throw currentStartTaskError;
    },
    run({ taskId, projectId, signal }) {
      let status = 'running';
      let settle;
      const operation = new Promise((resolve, reject) => {
        settle = { resolve, reject };
      });
      const task = { taskId, projectId, action: 'classify-prompt-branches' };
      Object.defineProperty(task, 'status', {
        enumerable: true,
        get: () => status,
        set(value) {
          status = value;
          if (value === 'succeeded') settle.resolve({ committed: true });
          if (value === 'failed') {
            settle.reject(Object.assign(new Error('classification failed'), {
              code: 'CLASSIFICATION_FAILED'
            }));
          }
        }
      });
      const interrupted = () => {
        if (status !== 'running') return;
        status = 'paused';
        settle.reject(signal.reason ?? Object.assign(new Error('interrupted'), {
          code: 'CLASSIFICATION_INTERRUPTED'
        }));
      };
      if (signal.aborted) interrupted();
      else signal.addEventListener('abort', interrupted, { once: true });
      tasks.push(task);
      return operation;
    }
  };
  const imagegenHandoffService = {
    async getStatus() {
      const observed = structuredClone(currentHandoff);
      return getHandoffStatusHandler
        ? structuredClone(await getHandoffStatusHandler(observed))
        : observed;
    },
    async pauseCurrent() {
      pauses += 1;
      currentHandoff = handoff('blocked', 'USER_PAUSED', {
        counts: currentHandoff.counts,
        activeBackend: currentHandoff.counts.active ? 'builtin' : null
      });
      return { projectId: 'project-a', paused: true };
    },
    async resumeCurrent() {
      resumes += 1;
      currentHandoff = handoff('ready', 'READY', { counts: currentHandoff.counts });
      return { projectId: 'project-a', resumed: true };
    },
    async cancelCurrent() {
      cancels += 1;
      currentHandoff = handoff('ready', 'READY', {
        counts: { ...currentHandoff.counts, active: 0 },
        activeBackend: null
      });
      return { projectId: 'project-a', cancelled: true };
    },
    async recoverCurrent(input) {
      recoveries += 1;
      if (recoverCurrentHandler) {
        return recoverCurrentHandler({
          input,
          handoff: structuredClone(currentHandoff),
          setHandoff(value) { currentHandoff = structuredClone(value); }
        });
      }
      if (recoverCurrentResult) return structuredClone(recoverCurrentResult);
      const detected = currentHandoff.counts.active;
      currentHandoff = handoff('ready', 'READY', {
        counts: { ...currentHandoff.counts, active: 0, completed: detected },
        activeBackend: null
      });
      return {
        projectId: 'project-a',
        cancelled: true,
        detectedDuringRecovery: detected,
        completedDuringRecovery: detected,
        retryQueuedDuringRecovery: 0
      };
    },
    async abandonRecovery() {
      currentHandoff = handoff('ready', 'READY', {
        counts: { ...currentHandoff.counts, active: 0 },
        activeBackend: null
      });
      return {
        projectId: 'project-a',
        cancelled: true,
        detectedDuringRecovery: 1,
        retryQueuedDuringRecovery: 1
      };
    },
    async discardQueue() {
      if (currentDiscardQueueError) throw currentDiscardQueueError;
      discards += 1;
      currentHandoff = handoff('cancelled', 'QUEUE_CANCELLED');
      return { projectId: 'project-a', discarded: true };
    },
    async createNativeBridgeHandoff() {
      currentHandoff = handoff('blocked', 'HANDOFF_PENDING');
      return { handoffText: 'ticket', workingDirectory: root };
    },
    async createManagedImagegenExecution(input) {
      if (!createManagedImagegenExecutionHandler) {
        throw new Error('managed ImageGen execution was not configured for this fixture');
      }
      return createManagedImagegenExecutionHandler({ ...input, root });
    },
    async releasePreparedManagedExecution(input) {
      if (!releasePreparedManagedExecutionHandler) {
        throw new Error('prepared managed execution release was not configured for this fixture');
      }
      return releasePreparedManagedExecutionHandler({ ...input, root });
    },
    async resolveGenerationControl({ projectId, runId, expectedExecutionId }) {
      if (resolveGenerationControlHandler) {
        const overridden = await resolveGenerationControlHandler({
          projectId, runId, expectedExecutionId
        });
        if (overridden) return overridden;
      }
      const executionId = `execution-${runId.slice('builtin-run-'.length)}`;
      assert.equal(projectId, 'project-a');
      if (expectedExecutionId !== null) assert.equal(expectedExecutionId, executionId);
      return {
        scope: {
          projectRootIdentity: `fixture:${root}`,
          projectId,
          lane: 'generation',
          executionId
        },
        async reconcile(input) {
          controlInputs.push(structuredClone(input));
          if (controlStepHandler) {
            return controlStepHandler({
              input,
              handoff: structuredClone(currentHandoff),
              setHandoff(value) { currentHandoff = structuredClone(value); }
            });
          }
          if (controlStepResult) return structuredClone(controlStepResult);
          if (recoverCurrentHandler) {
            const result = await recoverCurrentHandler({
              input: {
                ...input,
                expireTransient: input.mode === 'cancel'
                  && Date.parse(input.observedAt) >= Date.parse(input.deadlineAt)
              },
              handoff: structuredClone(currentHandoff),
              setHandoff(value) { currentHandoff = structuredClone(value); }
            });
            return legacyRecoverySummary(result, input);
          }
          if (recoverCurrentResult) {
            return legacyRecoverySummary(structuredClone(recoverCurrentResult), input);
          }
          if (currentDiscardQueueError) {
            return recoverySummary('retry_wait', {
              nextRetryAt: new Date(Date.parse(input.observedAt) + 30_000).toISOString()
            });
          }
          const active = Number(currentHandoff.counts?.active ?? 0);
          if (input.mode === 'pause') {
            if (currentHandoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
              recoveries += 1;
              currentHandoff = handoff('blocked', 'USER_PAUSED', {
                counts: { ...currentHandoff.counts, active: 0, completed: active },
                activeBackend: null
              });
              return recoverySummary('recovered', { detected: active, recovered: active });
            }
            currentHandoff = handoff('blocked', 'USER_PAUSED', {
              counts: currentHandoff.counts,
              activeBackend: active ? 'builtin' : null
            });
            return active > 0
              ? recoverySummary('retry_wait', { detected: active })
              : recoverySummary('recovered');
          }
          currentHandoff = handoff('cancelled', 'QUEUE_CANCELLED', {
            counts: { ...currentHandoff.counts, active: 0, pending: 0 },
            activeBackend: null
          });
          return recoverySummary('recovered', { detected: active, recovered: active });
        },
        async stopNewClaims(input) {
          admissionStops.push(structuredClone(input));
          if (stopNewClaimsHandler) return stopNewClaimsHandler(input);
          return { closed: true };
        },
        async resumeGeneration() {
          if (resumeGenerationHandler) await resumeGenerationHandler();
          resumes += 1;
          currentHandoff = handoff('ready', 'READY', { counts: currentHandoff.counts });
        }
      };
    }
  };
  const createSupervisor = () => createBuiltinGenerationSupervisor({
    resolveProjectRoot: async () => ({ rootPath: root }),
    scanProjects: async () => [{ metadata: { projectId: 'project-a' }, rootPath: root }],
    builtinBatchService: {
      async readPreset() {
        return readPresetHandler
          ? { ...await readPresetHandler({ ...preset }) }
          : { ...preset };
      },
      async readPendingPreset() { return { ...preset }; },
      async sealPendingRebuildPreset({ pendingRunId, expectedConfirmedAt }) {
        sealedRebuilds += 1;
        lastSealedRunId = pendingRunId;
        assert.equal(expectedConfirmedAt, preset.confirmedAt);
        if (sealPendingRebuildPresetHandler) {
          return sealPendingRebuildPresetHandler({ pendingRunId, expectedConfirmedAt });
        }
        return {
          pendingRunId,
          configBasis: {
            pendingRunId,
            confirmedAt: expectedConfirmedAt,
            completionPolicy: 'rebuild',
            promptPresetId: 'supervisor-fixture',
            basePromptFingerprint: '1'.repeat(64),
            styleFingerprint: '2'.repeat(64),
            referenceFingerprint: '3'.repeat(64),
            enabledSheets: ['角色'],
            generationLimit: 2,
            batchFingerprint: '4'.repeat(64),
            createdAt: new Date(clock).toISOString()
          }
        };
      },
      async freezeSealedRebuildCandidates({ pendingRunId, expectedBatchFingerprint }) {
        frozenRebuilds += 1;
        assert.equal(pendingRunId, lastSealedRunId);
        assert.equal(expectedBatchFingerprint, '4'.repeat(64));
        if (freezeSealedRebuildCandidatesHandler) {
          return freezeSealedRebuildCandidatesHandler({
            pendingRunId,
            expectedBatchFingerprint
          });
        }
        return { candidateFingerprint: '5'.repeat(64), candidateCount: 2 };
      },
      async activateSealedRebuildPreset({ pendingRunId, expectedBatchFingerprint }) {
        if (rebuildDecisions.get(pendingRunId) === 'cancel') {
          throw Object.assign(new Error('automatic rebuild was cancelled'), {
            code: 'SEALED_REBUILD_CANCELLED'
          });
        }
        rebuildDecisions.set(pendingRunId, 'activate');
        activatedRebuilds += 1;
        assert.equal(pendingRunId, lastSealedRunId);
        assert.equal(expectedBatchFingerprint, '4'.repeat(64));
        if (activateSealedRebuildPresetHandler) {
          return activateSealedRebuildPresetHandler({ pendingRunId, expectedBatchFingerprint });
        }
        return { ...preset };
      },
      async cancelSealedRebuildPreset({ pendingRunId }) {
        if (rebuildDecisions.get(pendingRunId) === 'activate') {
          throw Object.assign(new Error('automatic rebuild activation was committed'), {
            code: 'SEALED_REBUILD_ACTIVATION_COMMITTED'
          });
        }
        rebuildDecisions.set(pendingRunId, 'cancel');
        if (cancelSealedRebuildPresetHandler) {
          return cancelSealedRebuildPresetHandler({ pendingRunId });
        }
        return { pendingRunId, cancelled: true };
      },
      async invalidateClassificationCache() {
        invalidations += 1;
        return { invalidatedCount: 2, enabledSheets: ['角色'] };
      },
      async hasClassificationCache() {
        return hasClassificationCacheHandler
          ? hasClassificationCacheHandler()
          : classificationCacheAvailable;
      },
      async tryReuseClassification(input) {
        classificationReuses += 1;
        if (reuseClassificationHandler) return reuseClassificationHandler(input);
        if (reuseClassificationResult.reused) {
          currentHandoff = handoff('ready', 'READY');
        }
        return { ...reuseClassificationResult };
      }
    },
    imagegenHandoffService,
    classificationService,
    quarantineActionResolver,
    taskRunner,
    acquirePipelineTask: async () => ({
      owner: 'pipeline', projectId: 'project-a', executionId: `execution-${'a'.repeat(32)}`
    }),
    releaseProjectExecution: async (lease) => {
      if (useExecutionLease) executionReleases += 1;
      if (releaseProjectExecutionHandler) return releaseProjectExecutionHandler(lease);
      return true;
    },
    productionCoordinatorEnabled,
    projectIntegrityGate,
    createUuid: () => `${String(++uuid).padStart(8, '0')}-0000-0000-0000-000000000000`,
    random: () => 0.5,
    now: () => new Date(clock)
  });
  const supervisor = createSupervisor();
  return {
    root,
    preset,
    supervisor,
    createSupervisor,
    setPresetConfirmedAt(value) { preset.confirmedAt = value; },
    setStartTaskError(value) { currentStartTaskError = value; },
    setDiscardQueueError(value) { currentDiscardQueueError = value; },
    tasks,
    controlInputs,
    admissionStops,
    advance(milliseconds) { clock = new Date(clock.getTime() + milliseconds); },
    setHandoff(value) { currentHandoff = structuredClone(value); },
    async readPersistedRun() {
      return JSON.parse(await readFile(join(
        root,
        '.ka',
        'state',
        'prompt-studio',
        'builtin-generation-run.v1.json'
      ), 'utf8'));
    },
    async setPersistedRun(changes) {
      const statePath = join(
        root,
        '.ka',
        'state',
        'prompt-studio',
        'builtin-generation-run.v1.json'
      );
      const current = JSON.parse(await readFile(statePath, 'utf8'));
      const updated = updateBuiltinGenerationRun(current, changes, new Date(clock).toISOString());
      await writeFile(statePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      return updated;
    },
    stats: () => ({
      invalidations, pauses, cancels, discards, resumes, recoveries, classificationReuses,
      executionReleases, sealedRebuilds, frozenRebuilds, activatedRebuilds, lastSealedRunId
    })
  };
};

test('version 1 persisted runs upgrade to version 4 recovery, cancellation and safety state', () => {
  const current = createBuiltinGenerationRun({
    runId: `builtin-run-${'a'.repeat(32)}`,
    mode: 'reuse-or-build',
    presetConfirmedAt: '2026-08-20T08:00:00.000Z',
    now: '2026-08-20T08:00:00.000Z'
  });
  const legacy = { ...current, version: 1 };
  delete legacy.persistenceRecovery;
  delete legacy.intent;
  delete legacy.postCancelIntent;
  delete legacy.pendingPresetConfirmedAt;
  delete legacy.cancellation;
  delete legacy.sessionTermination;
  delete legacy.quarantinedResults;
  delete legacy.blockedCount;
  delete legacy.projectIntegrityBlocked;
  delete legacy.pendingRebuildConfig;
  delete legacy.pendingRebuildPreparation;
  delete legacy.controlRevision;
  const upgraded = validateBuiltinGenerationRun(legacy);
  assert.equal(upgraded.version, 4);
  assert.deepEqual(upgraded.persistenceRecovery, {
    state: 'idle', attempt: 0, detected: 0, recovered: 0, retryQueued: 0,
    blocked: 0, startedAt: null, nextRetryAt: null, message: ''
  });
  assert.equal(upgraded.intent, 'incremental');
  assert.equal(upgraded.cancellation.state, 'idle');
  assert.equal(upgraded.sessionTermination.state, 'idle');
  assert.deepEqual(upgraded.quarantinedResults, []);
  assert.equal(upgraded.blockedCount, 0);
  assert.equal(upgraded.projectIntegrityBlocked, false);
  assert.equal(upgraded.pendingRebuildConfig, null);
  assert.equal(upgraded.controlRevision, 0);
});

test('version 3 auto rebuild without immutable snapshots migrates fail closed', () => {
  const current = createBuiltinGenerationRun({
    runId: `builtin-run-${'b'.repeat(32)}`,
    mode: 'reuse-or-build',
    presetConfirmedAt: '2026-08-20T08:00:00.000Z',
    now: '2026-08-20T08:00:00.000Z'
  });
  const legacy = {
    ...current,
    version: 3,
    desiredState: 'cancelled',
    phase: 'cancelling',
    postCancelIntent: 'rebuild',
    pendingPresetConfirmedAt: '2026-08-20T08:01:00.000Z'
  };
  delete legacy.quarantinedResults;
  delete legacy.blockedCount;
  delete legacy.projectIntegrityBlocked;
  delete legacy.pendingRebuildConfig;
  delete legacy.pendingRebuildPreparation;
  delete legacy.controlRevision;
  const upgraded = validateBuiltinGenerationRun(legacy);
  assert.equal(upgraded.version, 4);
  assert.equal(upgraded.desiredState, 'cancelled');
  assert.equal(upgraded.postCancelIntent, 'none');
  assert.equal(upgraded.pendingRebuildConfig, null);
  assert.match(upgraded.cancellation.message, /已安全取消自动重建/u);
  assert.equal(upgraded.controlRevision, 0);
});

test('existing version 4 runs default the new rebuild preparation field to null', () => {
  const existing = createBuiltinGenerationRun({
    runId: `builtin-run-${'c'.repeat(32)}`,
    mode: 'reuse-or-build',
    presetConfirmedAt: '2026-08-20T08:00:00.000Z',
    now: '2026-08-20T08:00:00.000Z'
  });
  delete existing.pendingRebuildPreparation;
  assert.equal(validateBuiltinGenerationRun(existing).pendingRebuildPreparation, null);
});

test('one start intent classifies, dispatches and reaches a non-reusable terminal state', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying', JSON.stringify(status));
  assert.equal(f.tasks.length, 1);

  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  const [action] = await f.supervisor.listPendingActions();
  assert.equal(action.action, 'dispatch');
  const dispatch = await f.supervisor.prepareDispatch(action);
  status = await f.supervisor.recordDispatch({
    projectId: 'project-a',
    runId: action.runId,
    attemptId: dispatch.attemptId,
    sessionDispatched: true,
    codexOpened: true,
    dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'dispatching');

  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'generating');
  f.setHandoff(handoff('completed', 'QUEUE_TERMINAL', {
    counts: counts({ pending: 0, completed: 2 })
  }));
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'completed');
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
});

test('a settled finite batch does not start a replacement classification window', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.tasks.length, 1);

  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY', {
    counts: counts({ total: 6, selected: 5, pending: 0, completed: 1, failed: 4 })
  }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });

  assert.equal(status.phase, 'queue-ready');
  assert.equal(f.tasks.length, 1);
});

test('two supervisors cannot create different next runs from one terminal snapshot', async (t) => {
  let blockPreset = false;
  let presetReaders = 0;
  let releasePresetReaders;
  let markPresetReadersEntered;
  const presetReadersEntered = new Promise((resolve) => { markPresetReadersEntered = resolve; });
  const presetBarrier = new Promise((resolve) => { releasePresetReaders = resolve; });
  const f = await fixture({
    reuseClassificationResult: { reused: true },
    readPresetHandler: async (value) => {
      if (!blockPreset) return value;
      presetReaders += 1;
      if (presetReaders === 2) markPresetReadersEntered();
      await presetBarrier;
      return value;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const terminal = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ phase: 'completed' });
  const terminalRun = await f.readPersistedRun();

  blockPreset = true;
  const peer = f.createSupervisor();
  const first = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const second = peer.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await presetReadersEntered;
  releasePresetReaders();
  const results = await Promise.allSettled([first, second]);
  const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
  const rejected = results.filter((entry) => entry.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason?.code, 'RUN_ALREADY_ACTIVE');
  const persisted = await f.readPersistedRun();
  assert.equal(persisted.runId, fulfilled[0].value.runId);
  assert.notEqual(terminal.runId, persisted.runId);
  assert.equal(persisted.controlRevision, terminalRun.controlRevision + 1);
});

test('managed dispatch resolves project lease rollback outcomes after registration failure', async (t) => {
  const executionId = 'execution-0123456789abcdef0123456789abcdef';
  const lease = {
    projectId: 'project-a',
    executionId,
    owner: 'builtin-imagegen',
    token: 'managed-lease-token'
  };
  for (const rollback of [
    { name: 'released', result: true },
    { name: 'already absent', result: false },
    { name: 'outcome unknown', error: new Error('release cleanup failed') }
  ]) {
    await t.test(rollback.name, async (subtest) => {
      const released = [];
      const f = await fixture({
        productionCoordinatorEnabled: true,
        createManagedImagegenExecutionHandler: async ({ root }) => {
          const stateDirectory = join(root, '.ka', 'state', 'prompt-studio');
          await rm(stateDirectory, { recursive: true, force: true });
          await writeFile(stateDirectory, 'force the following durable write to fail', 'utf8');
          return {
            lane: 'generation',
            projectId: 'project-a',
            projectRoot: root,
            projectRootIdentity: 'project-root-identity-a',
            executionId,
            executionLease: lease,
            workerCount: 1
          };
        },
        releaseProjectExecutionHandler: async (observed) => {
          released.push(observed);
          if (observed.owner !== 'builtin-imagegen') return true;
          if (rollback.error) throw rollback.error;
          return rollback.result;
        }
      });
      subtest.after(() => rm(f.root, { recursive: true, force: true }));
      let status = await f.supervisor.start({
        projectId: 'project-a',
        mode: 'reuse-or-build',
        expectedPresetConfirmedAt: f.preset.confirmedAt
      });
      assert.equal(status.phase, 'classifying');
      f.tasks[0].status = 'succeeded';
      f.setHandoff(handoff('ready', 'READY'));
      await new Promise((resolve) => setImmediate(resolve));
      status = await f.supervisor.getStatus({ projectId: 'project-a' });
      assert.equal(status.phase, 'queue-ready');
      const [action] = await f.supervisor.listPendingActions({ consumer: 'app-server-sidecar' });

      let observed;
      await assert.rejects(
        f.supervisor.prepareManagedDispatch(action),
        (error) => {
          observed = error;
          return rollback.error
            ? error.code === 'MANAGED_EXECUTION_RELEASE_FAILED'
            : /项目存储路径含非普通目录/u.test(error.message);
        }
      );
      assert.deepEqual(released.filter((entry) => entry.owner === 'builtin-imagegen'), [lease]);
      if (rollback.error) {
        assert.equal(observed.protectedRecovery, true);
        assert.equal(observed.executionId, executionId);
        assert.match(observed.releaseError, /release cleanup failed/u);
      }
    });
  }
});

test('production reconciliation releases an empty lost dispatch lease and reopens the same queue', async (t) => {
  let released = 0;
  const f = await fixture({
    productionCoordinatorEnabled: true,
    createManagedImagegenExecutionHandler: async ({ root }) => ({
      lane: 'generation',
      projectId: 'project-a',
      projectRoot: root,
      projectRootIdentity: `fixture:${root}`,
      projectName: 'project-a',
      executionId: `execution-${'b'.repeat(32)}`,
      executionLease: {
        projectId: 'project-a',
        cacheDir: root,
        executionId: `execution-${'b'.repeat(32)}`,
        owner: 'builtin-imagegen',
        token: 'lease-token'
      },
      workerCount: 1
    }),
    releasePreparedManagedExecutionHandler: async ({ projectId, executionId }) => {
      released += 1;
      assert.equal(projectId, 'project-a');
      assert.equal(executionId, `execution-${'b'.repeat(32)}`);
      f.setHandoff(handoff('ready', 'READY'));
      return { projectId, executionId, released: true };
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));

  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');

  const [action] = await f.supervisor.listPendingActions({ consumer: 'app-server-sidecar' });
  await f.supervisor.prepareManagedDispatch(action);
  await f.setPersistedRun({
    // Simulates an interrupted retry which cleared the receipt after the
    // execution lease was prepared, before the coordinator obtained a claim.
    dispatchAttemptId: null,
    dispatchStartedAt: null,
    recoveryAttempt: 1
  });
  f.setHandoff(handoff('blocked', 'HANDOFF_PENDING'));

  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(released, 1);
  const run = await f.readPersistedRun();
  assert.equal(run.lastError, '');
  assert.equal(run.dispatchAttemptId, null);
  assert.equal(run.dispatchStartedAt, null);
  assert.equal(run.recoveryAttempt, 0);
  assert.equal(f.stats().cancels, 0);
  assert.equal(f.stats().recoveries, 0);
});

test('a historical cancellation completes when the handoff proves no claims despite an unknown App Server admission error', async (t) => {
  const f = await fixture({
    productionCoordinatorEnabled: true,
    resolveGenerationControlHandler: async () => {
      throw Object.assign(
        new Error('Codex App Server 正在切换或尚未就绪，不能领取新的运行时操作'),
        { code: 'CODEX_RUNTIME_SWITCH_PENDING' }
      );
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));

  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');

  status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  const run = await f.readPersistedRun();
  assert.equal(run.desiredState, 'cancelled');
  assert.equal(run.cancellation.state, 'completed');
  assert.equal(run.sessionTermination.activeClaims, 0);
  assert.equal(run.lastError, '');
  assert.equal(f.stats().cancels, 0);
});

test('production reconciliation uses the bound generation control port, never legacy mutations', async (t) => {
  const f = await fixture({ productionCoordinatorEnabled: true });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'generating');

  status = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(status.phase, 'pausing');
  assert.deepEqual(f.controlInputs, [{
    mode: 'pause',
    startedAt: null,
    deadlineAt: null,
    observedAt: '2026-08-20T08:00:00.000Z'
  }]);
  assert.deepEqual(
    f.stats(),
    {
      invalidations: 0, pauses: 0, cancels: 0, discards: 0, resumes: 0,
      recoveries: 0, classificationReuses: 0, executionReleases: 0,
      sealedRebuilds: 0, frozenRebuilds: 0, activatedRebuilds: 0,
      lastSealedRunId: null
    }
  );
});

test('an in-flight reuse-or-build classification cannot inherit an old queue terminal state', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');

  f.setHandoff(handoff('completed', 'QUEUE_TERMINAL', {
    counts: counts({ pending: 0, completed: 2 })
  }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');

  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
});

test('an unchanged next batch reuses classification without starting another agent task', async (t) => {
  const f = await fixture({
    reuseClassificationResult: { reused: true, pendingCount: 0 }, useExecutionLease: true
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'preparing');
  await new Promise((resolve) => setImmediate(resolve));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(f.tasks.length, 0);
  assert.equal(f.stats().classificationReuses, 1);
  assert.equal(f.stats().executionReleases, 1);
});

test('consecutive unchanged batches consume each completed reuse job exactly once', async (t) => {
  const f = await fixture({
    reuseClassificationResult: { reused: true, pendingCount: 0 }, useExecutionLease: true
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));

  const runBatch = async (confirmedAt) => {
    f.setPresetConfirmedAt(confirmedAt);
    f.setHandoff(handoff('blocked', 'BATCH_OUT_OF_SYNC'));
    assert.equal((await f.supervisor.start({
      projectId: 'project-a', mode: 'reuse-or-build', expectedPresetConfirmedAt: confirmedAt
    })).phase, 'preparing');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'queue-ready');
    f.setHandoff(handoff('completed', 'QUEUE_TERMINAL', {
      counts: counts({ pending: 0, completed: 2 })
    }));
    assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'completed');
  };

  await runBatch('2026-08-20T08:00:00.000Z');
  await runBatch('2026-08-20T08:01:00.000Z');
  assert.equal(f.stats().classificationReuses, 2);
  assert.equal(f.stats().executionReleases, 2);
  assert.equal(f.tasks.length, 0);
});

test('classification cache reuse retries a transient execution lease release failure', async () => {
  let releases = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async () => ({ reused: true, pendingCount: 0 })
    },
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${'b'.repeat(32)}`
    }),
    releaseProjectExecution: async () => {
      releases += 1;
      if (releases === 1) throw new Error('temporary release failure');
    },
    releaseRetryDelays: [0, 0],
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    pending: true, reused: false
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    reused: true, pendingCount: 0
  });
  assert.equal(releases, 2);
});

test('classification cache reuse retains cleanup ownership beyond the immediate retry window', async () => {
  let acquisitions = 0;
  let releases = 0;
  let releaseAllowed = false;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async () => ({ reused: true, pendingCount: 0 })
    },
    acquirePipelineTask: async () => {
      acquisitions += 1;
      return { owner: 'pipeline', executionId: `execution-${'e'.repeat(32)}` };
    },
    releaseProjectExecution: async () => {
      releases += 1;
      if (!releaseAllowed) throw new Error('lease file remains temporarily locked');
    },
    releaseRetryDelays: [0],
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a', { jobKey: 'run-a' }), {
    pending: true, reused: false
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    coordinator.tryReuseClassification('project-a', { jobKey: 'run-a' }),
    /temporarily locked/u
  );
  releaseAllowed = true;
  assert.deepEqual(
    await coordinator.tryReuseClassification('project-a', { jobKey: 'run-a' }),
    { reused: true, pendingCount: 0 }
  );
  assert.equal(acquisitions, 1);
  assert.equal(releases, 3);
});

test('unavailable App Server classification is rejected before taking a project lease', async () => {
  let acquisitions = 0;
  const unavailable = Object.assign(new Error('thread pinning unsupported'), {
    code: 'CODEX_THREAD_PINNING_UNSUPPORTED'
  });
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService({
      async assertAvailable() { throw unavailable; }
    }),
    builtinBatchService: {},
    acquirePipelineTask: async () => {
      acquisitions += 1;
      return { owner: 'pipeline', executionId: `execution-${'f'.repeat(32)}` };
    },
    releaseProjectExecution: async () => {},
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  await assert.rejects(
    coordinator.startClassification('project-a'),
    (error) => error === unavailable
  );
  assert.equal(acquisitions, 0);
});

test('failed App Server classification retains and drains its lease before a later retry', async () => {
  let acquisitions = 0;
  let releases = 0;
  let releaseAllowed = false;
  let runs = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService({
      async run() {
        runs += 1;
        if (runs === 1) throw new Error('App Server classification failed');
        return { committed: true };
      }
    }),
    builtinBatchService: {},
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${String(++acquisitions).padStart(32, 'f')}`
    }),
    releaseProjectExecution: async () => {
      releases += 1;
      if (!releaseAllowed) throw new Error('lease file remains temporarily locked');
    },
    releaseRetryDelays: [0],
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  const failed = await coordinator.startClassification('project-a');
  assert.match(failed.taskId, /^task-classification-/u);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.tasksFor('project-a')[0].status, 'failed');
  releaseAllowed = true;
  const retried = await coordinator.startClassification('project-a');
  assert.equal(retried.status, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.tasksFor('project-a').at(-1).status, 'succeeded');
  assert.equal(acquisitions, 2);
  assert.equal(releases, 3);
});

test('classification cache reuse is cancellable while its deterministic builder is still running', async () => {
  let released = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async ({ signal }) => new Promise((resolve, reject) => {
        const interrupted = () => reject(Object.assign(new Error('interrupted'), {
          code: 'CLASSIFICATION_INTERRUPTED'
        }));
        if (signal.aborted) interrupted();
        else signal.addEventListener('abort', interrupted, { once: true });
      })
    },
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${'c'.repeat(32)}`
    }),
    releaseProjectExecution: async () => { released += 1; },
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    pending: true, reused: false
  });
  assert.equal(await coordinator.abortClassificationReuse('project-a'), true);
  assert.equal(released, 1);
  assert.equal(await coordinator.abortClassificationReuse('project-a'), false);
});

test('classification coordinator shutdown aborts background reuse and rejects new work', async () => {
  let released = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async ({ signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('shutdown'), {
          code: 'CLASSIFICATION_INTERRUPTED'
        })), { once: true });
      })
    },
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${'9'.repeat(32)}`
    }),
    releaseProjectExecution: async () => { released += 1; },
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    pending: true, reused: false
  });
  assert.equal(await coordinator.shutdown(), true);
  assert.equal(released, 1);
  await assert.rejects(
    coordinator.tryReuseClassification('project-a'),
    (error) => error?.code === 'CLASSIFICATION_COORDINATOR_STOPPING'
  );
  assert.equal(await coordinator.shutdown(), true);
});

test('classification coordinator shutdown prevents a cache probe from starting late work', async () => {
  let resolveCache;
  let acquisitions = 0;
  const cacheReady = new Promise((resolve) => { resolveCache = resolve; });
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => cacheReady,
      tryReuseClassification: async () => ({ reused: true, pendingCount: 0 })
    },
    acquirePipelineTask: async () => {
      acquisitions += 1;
      return { owner: 'pipeline', executionId: `execution-${'8'.repeat(32)}` };
    },
    releaseProjectExecution: async () => {},
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  const starting = coordinator.tryReuseClassification('project-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await coordinator.shutdown(), true);
  resolveCache(true);
  await assert.rejects(
    starting,
    (error) => error?.code === 'CLASSIFICATION_COORDINATOR_STOPPING'
  );
  assert.equal(acquisitions, 0);
});

test('classification coordinator shutdown drains a pending task start before returning', async () => {
  let resolveLease;
  let taskStarts = 0;
  let releases = 0;
  const leaseReady = new Promise((resolve) => { resolveLease = resolve; });
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: {
      listTasks: () => [],
      hasActiveTask: () => false,
      startTask: () => { taskStarts += 1; }
    },
    builtinBatchService: {},
    acquirePipelineTask: async () => leaseReady,
    releaseProjectExecution: async () => { releases += 1; },
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  const starting = coordinator.startClassification('project-a');
  await new Promise((resolve) => setImmediate(resolve));
  const firstShutdown = coordinator.shutdown();
  const secondShutdown = coordinator.shutdown();
  assert.strictEqual(secondShutdown, firstShutdown);
  resolveLease({ owner: 'pipeline', executionId: `execution-${'6'.repeat(32)}` });

  await assert.rejects(
    starting,
    (error) => error?.code === 'CLASSIFICATION_COORDINATOR_STOPPING'
  );
  assert.equal(await firstShutdown, true);
  assert.equal(taskStarts, 0);
  assert.equal(releases, 1);
});

test('classification coordinator shutdown succeeds after a pending lease cleanup recovers', async () => {
  let releaseAllowed = false;
  let releases = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async () => ({ reused: true, pendingCount: 0 })
    },
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${'7'.repeat(32)}`
    }),
    releaseProjectExecution: async () => {
      releases += 1;
      if (!releaseAllowed) throw new Error('lease temporarily locked');
    },
    releaseRetryDelays: [0],
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    pending: true, reused: false
  });
  await new Promise((resolve) => setImmediate(resolve));
  releaseAllowed = true;
  assert.equal(await coordinator.shutdown(), true);
  assert.equal(releases, 2);
});

test('classification cache reuse aborts a hung deterministic builder after its bounded timeout', async () => {
  let released = 0;
  const coordinator = createClassificationTaskCoordinator({
    classificationService: availableClassificationService(),
    taskRunner: { listTasks: () => [], hasActiveTask: () => false },
    builtinBatchService: {
      hasClassificationCache: async () => true,
      tryReuseClassification: async ({ signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), {
          code: 'CLASSIFICATION_INTERRUPTED'
        })), { once: true });
      })
    },
    acquirePipelineTask: async () => ({
      owner: 'pipeline', executionId: `execution-${'d'.repeat(32)}`
    }),
    releaseProjectExecution: async () => { released += 1; },
    reuseTimeoutMs: 5,
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); }
  });

  assert.deepEqual(await coordinator.tryReuseClassification('project-a'), {
    pending: true, reused: false
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await assert.rejects(
    coordinator.tryReuseClassification('project-a'),
    (error) => error?.code === 'CLASSIFICATION_INTERRUPTED'
  );
  assert.equal(released, 1);
});

test('pausing a run aborts and drains an in-flight classification cache reuse job', async (t) => {
  const f = await fixture({
    classificationCacheAvailable: true,
    useExecutionLease: true,
    reuseClassificationHandler: ({ signal }) => new Promise((resolve, reject) => {
      const interrupted = () => reject(Object.assign(new Error('interrupted'), {
        code: 'CLASSIFICATION_INTERRUPTED'
      }));
      if (signal.aborted) interrupted();
      else signal.addEventListener('abort', interrupted, { once: true });
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const started = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(started.phase, 'preparing');

  const paused = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(paused.phase, 'paused');
  assert.equal(f.stats().executionReleases, 1);
});

test('a succeeded classification treats delayed queue visibility as recoverable', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  f.tasks[0].status = 'succeeded';
  let status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.notEqual(status.phase, 'attention-required');

  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.retry.attempt, 1);
  f.advance(5_000);
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
});

test('a failed classification preserves its bounded diagnostic during automatic recovery', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  f.tasks[0].status = 'failed';
  await new Promise((resolve) => setImmediate(resolve));
  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.equal(status.retry.lastError, 'classification failed');
});

test('reclassification drains active claims and invalidates selected cache exactly once', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('blocked', 'BATCH_OUT_OF_SYNC', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'waiting-safe-stop');
  assert.equal(f.stats().pauses, 1);
  assert.equal(f.stats().invalidations, 0);

  f.setHandoff(handoff('blocked', 'USER_PAUSED', { counts: counts({ pending: 1, active: 0 }) }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.stats().invalidations, 1);
  assert.equal(f.stats().cancels, 1);
  await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(f.stats().invalidations, 1);
});

test('a recovered reclassification reuses its committed scope instead of expanding a finite window again', async (t) => {
  let committedScopeIsAvailable = false;
  const f = await fixture({
    initialHandoff: handoff('blocked', 'BATCH_OUT_OF_SYNC'),
    reuseClassificationResult: { reused: true, pendingCount: 0 },
    hasClassificationCacheHandler: () => committedScopeIsAvailable
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));

  let status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.tasks.length, 1);

  // The first worker reached the transaction commit but its task receipt was
  // lost. The next reconciliation must prove and reuse that committed scope;
  // it must not ask lazy-window continuation to expand this finite batch.
  f.tasks[0].status = 'failed';
  await new Promise((resolve) => setImmediate(resolve));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  committedScopeIsAvailable = true;
  f.advance(5_000);

  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'preparing');
  await new Promise((resolve) => setImmediate(resolve));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(status.retry.lastError, '');
  assert.equal(f.stats().classificationReuses, 1);
  assert.equal(f.tasks.length, 1);

  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(f.tasks.length, 1);
});

test('reclassification waits for the previous task lease instead of reporting recovery failure', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const busy = Object.assign(new Error('previous execution lease is still closing'), {
    code: 'PROJECT_TASK_BUSY'
  });
  f.setStartTaskError(busy);
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'cancelling_rebuild');
  status = await eventually(async () => {
    const current = await f.supervisor.getStatus({ projectId: 'project-a' });
    return current.runId !== original.runId ? current : null;
  });
  assert.equal(status.phase, 'waiting-safe-stop');
  assert.equal(status.runId, f.stats().lastSealedRunId);
  assert.equal(status.pendingRebuildConfig, null);
  assert.equal(f.stats().sealedRebuilds, 1);
  assert.equal(f.stats().frozenRebuilds, 1);
  assert.equal(f.stats().activatedRebuilds, 1);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'waiting-safe-stop');
  assert.equal(status.retry.attempt, 0);
  assert.equal(status.retry.lastError, '');

  f.setStartTaskError(null);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.tasks.length, 2);
});

test('active rebuild closes admission and persists its fixed deadline before candidate freeze', async (t) => {
  let releaseFreeze;
  let markFreezeEntered;
  const freezeEntered = new Promise((resolve) => { markFreezeEntered = resolve; });
  const f = await fixture({
    freezeSealedRebuildCandidatesHandler: async () => {
      assert.ok(f.admissionStops.length > 0);
      markFreezeEntered();
      return new Promise((resolve) => {
        releaseFreeze = () => resolve({
          candidateFingerprint: '5'.repeat(64),
          candidateCount: 2
        });
      });
    },
    controlStepHandler: async ({ input }) => recoverySummary('retry_wait', {
      detected: 1,
      nextRetryAt: new Date(Date.parse(input.observedAt) + 1_000).toISOString()
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));

  const rebuilding = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await freezeEntered;

  const registered = await f.readPersistedRun();
  assert.equal(registered.runId, original.runId);
  assert.equal(registered.desiredState, 'cancelled');
  assert.equal(registered.postCancelIntent, 'rebuild');
  assert.equal(registered.phase, 'cancelling_rebuild');
  assert.equal(registered.pendingRebuildConfig, null);
  assert.equal(registered.pendingRebuildPreparation.pendingRunId, f.stats().lastSealedRunId);
  assert.equal(registered.cancellation.startedAt, '2026-08-20T08:00:00.000Z');
  assert.equal(registered.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
  assert.ok(f.admissionStops.length >= 2);

  f.advance(30_000);
  releaseFreeze();
  const initialDrain = await rebuilding;
  assert.equal(initialDrain.phase, 'cancelling_rebuild');
  const draining = await eventually(async () => {
    const current = await f.supervisor.getStatus({ projectId: 'project-a' });
    return current.pendingRebuildConfig ? current : null;
  });
  assert.equal(draining.phase, 'cancelling_rebuild');
  assert.equal(draining.pendingRebuildConfig.pendingRunId, f.stats().lastSealedRunId);
  assert.equal(draining.cancellation.startedAt, registered.cancellation.startedAt);
  assert.equal(draining.cancellation.deadlineAt, registered.cancellation.deadlineAt);
});

test('active rebuild freezes the newly confirmed draft instead of the old run preset', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const nextConfirmedAt = '2026-08-20T08:00:10.000Z';
  f.setPresetConfirmedAt(nextConfirmedAt);

  const registered = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: nextConfirmedAt
  });
  assert.equal(registered.desiredState === 'cancelled' || registered.runId !== original.runId, true);
  const nextRun = await eventually(async () => {
    const current = await f.supervisor.getStatus({ projectId: 'project-a' });
    return current.runId !== original.runId ? f.readPersistedRun() : null;
  });
  assert.equal(nextRun.runId, f.stats().lastSealedRunId);
  assert.equal(nextRun.presetConfirmedAt, nextConfirmedAt);
  assert.equal(f.stats().sealedRebuilds, 1);
  assert.equal(f.stats().frozenRebuilds, 1);
  assert.equal(f.stats().activatedRebuilds, 1);
});

test('a hung rebuild freeze cannot delay the fixed cancellation deadline', async (t) => {
  let releaseFreeze;
  let markFreezeEntered;
  const freezeEntered = new Promise((resolve) => { markFreezeEntered = resolve; });
  const f = await fixture({
    freezeSealedRebuildCandidatesHandler: async () => {
      markFreezeEntered();
      return new Promise((resolve) => {
        releaseFreeze = () => resolve({
          candidateFingerprint: '5'.repeat(64),
          candidateCount: 2
        });
      });
    },
    controlStepHandler: async ({ input }) => (
      Date.parse(input.observedAt) >= Date.parse(input.deadlineAt)
        ? recoverySummary('no_trusted_image', { detected: 1 })
        : recoverySummary('retry_wait', {
            detected: 1,
            nextRetryAt: new Date(Date.parse(input.observedAt) + 1_000).toISOString()
          })
    )
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  const draining = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await freezeEntered;
  assert.equal(draining.phase, 'cancelling_rebuild');
  f.advance(60_000);

  const expired = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(expired.phase, 'cancelling_rebuild');
  assert.equal(expired.cancellation.state, 'completed');
  assert.equal(expired.sessionTermination.state, 'isolated');
  assert.equal(f.controlInputs.at(-1).deadlineAt, '2026-08-20T08:01:00.000Z');

  await f.supervisor.cancelPendingRebuild({ projectId: 'project-a' });
  releaseFreeze();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.stats().activatedRebuilds, 0);
});

test('cancelling pending rebuild wins while candidate freeze is still running', async (t) => {
  let releaseFreeze;
  let markFreezeEntered;
  const freezeEntered = new Promise((resolve) => { markFreezeEntered = resolve; });
  const f = await fixture({
    freezeSealedRebuildCandidatesHandler: async () => {
      markFreezeEntered();
      return new Promise((resolve) => {
        releaseFreeze = () => resolve({
          candidateFingerprint: '5'.repeat(64),
          candidateCount: 2
        });
      });
    },
    controlStepHandler: async ({ input }) => recoverySummary('retry_wait', {
      detected: 1,
      nextRetryAt: new Date(Date.parse(input.observedAt) + 1_000).toISOString()
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await freezeEntered;

  const cancelled = await Promise.race([
    f.supervisor.cancelPendingRebuild({ projectId: 'project-a' }),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('cancel pending rebuild was blocked by freeze')),
      100
    ))
  ]);
  assert.equal(cancelled.postCancelIntent, 'none');
  assert.equal(cancelled.pendingRebuildConfig, null);
  releaseFreeze();
  await f.supervisor.shutdown();
  assert.equal(f.stats().activatedRebuilds, 0);
  assert.equal((await f.readPersistedRun()).postCancelIntent, 'none');
});

test('rebuild intent and deadline are durable before admission closure is attempted', async (t) => {
  let rejectAdmission = true;
  const f = await fixture({
    stopNewClaimsHandler: async () => {
      if (rejectAdmission) throw new Error('admission persistence unavailable');
      return { closed: true };
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(blocked.phase, 'attention-required');
  const durable = await f.readPersistedRun();
  assert.equal(durable.runId, original.runId);
  assert.equal(durable.cancellation.startedAt, '2026-08-20T08:00:00.000Z');
  assert.equal(durable.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
  const pendingRunId = durable.pendingRebuildPreparation.pendingRunId;

  rejectAdmission = false;
  const restarted = f.createSupervisor();
  await restarted.getStatus({ projectId: 'project-a' });
  const recovered = await eventually(async () => {
    const current = await restarted.getStatus({ projectId: 'project-a' });
    return current.runId === pendingRunId ? current : null;
  });
  assert.equal(recovered.runId, pendingRunId);
  const cancellationInput = f.controlInputs.find((input) => input.mode === 'cancel');
  assert.equal(cancellationInput.startedAt, durable.cancellation.startedAt);
  assert.equal(cancellationInput.deadlineAt, durable.cancellation.deadlineAt);
});

test('rebuild intent remains durable when generation control binding fails before admission', async (t) => {
  let rejectBinding = true;
  const f = await fixture({
    resolveGenerationControlHandler: async () => {
      if (rejectBinding) throw new Error('control scope temporarily unavailable');
      return null;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(blocked.phase, 'attention-required');
  const durable = await f.readPersistedRun();
  assert.equal(durable.runId, original.runId);
  assert.equal(durable.cancellation.startedAt, '2026-08-20T08:00:00.000Z');
  assert.equal(durable.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
  const pendingRunId = durable.pendingRebuildPreparation.pendingRunId;

  rejectBinding = false;
  const restarted = f.createSupervisor();
  await restarted.getStatus({ projectId: 'project-a' });
  const recovered = await eventually(async () => {
    const current = await restarted.getStatus({ projectId: 'project-a' });
    return current.runId === pendingRunId ? current : null;
  });
  assert.equal(recovered.runId, pendingRunId);
});

test('a peer cancellation cannot be overwritten by a late admission failure', async (t) => {
  let rejectAdmission;
  let markAdmissionEntered;
  const admissionEntered = new Promise((resolve) => { markAdmissionEntered = resolve; });
  const f = await fixture({
    stopNewClaimsHandler: async () => {
      markAdmissionEntered();
      return new Promise((_, reject) => {
        rejectAdmission = () => reject(new Error('late admission failure'));
      });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const startingRebuild = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await admissionEntered;
  const peer = f.createSupervisor();
  const cancelled = await peer.cancelPendingRebuild({ projectId: 'project-a' });
  assert.equal(cancelled.postCancelIntent, 'none');
  rejectAdmission();
  await startingRebuild;

  const persisted = await f.readPersistedRun();
  assert.equal(persisted.postCancelIntent, 'none');
  assert.equal(persisted.pendingRebuildPreparation, null);
  assert.notEqual(persisted.cancellation.state, 'blocked');
});

test('two supervisor instances cannot both register an active rebuild', async (t) => {
  let releaseAdmission;
  let markAdmissionEntered;
  let blockAdmission = true;
  const admissionEntered = new Promise((resolve) => { markAdmissionEntered = resolve; });
  const f = await fixture({
    stopNewClaimsHandler: async () => {
      if (!blockAdmission) return { closed: true };
      markAdmissionEntered();
      return new Promise((resolve) => {
        releaseAdmission = () => {
          blockAdmission = false;
          resolve({ closed: true });
        };
      });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const first = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await admissionEntered;
  const peer = f.createSupervisor();
  await assert.rejects(
    peer.start({
      projectId: 'project-a',
      mode: 'reclassify-selected',
      expectedPresetConfirmedAt: f.preset.confirmedAt
    }),
    (error) => error?.code === 'RUN_ALREADY_CANCELLING'
  );
  const registered = await f.readPersistedRun();
  assert.equal(registered.postCancelIntent, 'rebuild');
  assert.notEqual(registered.pendingRebuildPreparation, null);
  await peer.cancelPendingRebuild({ projectId: 'project-a' });
  releaseAdmission();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await f.readPersistedRun()).postCancelIntent, 'none');
  assert.equal(f.stats().activatedRebuilds, 0);
});

test('a second supervisor cancellation cannot be overwritten by a stale control summary', async (t) => {
  let releaseControl;
  let markControlEntered;
  let controlCalls = 0;
  const controlEntered = new Promise((resolve) => { markControlEntered = resolve; });
  const f = await fixture({
    controlStepHandler: async () => {
      controlCalls += 1;
      if (controlCalls > 1) return recoverySummary('recovered');
      markControlEntered();
      return new Promise((resolve) => { releaseControl = resolve; });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const startingRebuild = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await controlEntered;
  const peer = f.createSupervisor();
  const cancelled = await peer.cancelPendingRebuild({ projectId: 'project-a' });
  assert.equal(cancelled.postCancelIntent, 'none');
  releaseControl(recoverySummary('recovered'));
  await startingRebuild;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const persisted = await f.readPersistedRun();
  assert.equal(persisted.runId, original.runId);
  assert.equal(persisted.postCancelIntent, 'none');
  assert.equal(persisted.pendingRebuildConfig, null);
  assert.equal(persisted.pendingRebuildPreparation, null);
  assert.equal(f.stats().activatedRebuilds, 0);
  assert.equal(controlCalls, 2);
});

test('a stale cancelled control failure cannot reopen a completed cancellation', async (t) => {
  let stage = 'initial';
  let concurrentCalls = 0;
  let releaseStale;
  let markStaleEntered;
  const staleEntered = new Promise((resolve) => { markStaleEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    controlStepHandler: async ({ input }) => {
      if (input.mode !== 'cancel') return recoverySummary('recovered');
      if (stage === 'initial') {
        return recoverySummary('retry_wait', {
          detected: 1,
          nextRetryAt: '2026-08-20T08:00:30.000Z'
        });
      }
      concurrentCalls += 1;
      if (concurrentCalls === 1) {
        markStaleEntered();
        return new Promise((_, reject) => {
          releaseStale = () => {
            const error = new Error('generation cancellation was superseded by reopen');
            error.code = 'GENERATION_CONTROL_FENCE_STALE';
            reject(error);
          };
        });
      }
      return recoverySummary('recovered');
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const cancelling = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(cancelling.cancellation.state, 'draining');

  stage = 'concurrent';
  const stale = f.supervisor.getStatus({ projectId: 'project-a' });
  await staleEntered;
  const peer = f.createSupervisor();
  const completed = await peer.getStatus({ projectId: 'project-a' });
  assert.equal(completed.phase, 'cancelled');
  assert.equal(completed.cancellation.state, 'completed');

  releaseStale();
  await stale;
  const persisted = await f.readPersistedRun();
  assert.equal(persisted.phase, 'cancelled');
  assert.equal(persisted.cancellation.state, 'completed');
  assert.notEqual(persisted.sessionTermination.state, 'blocked');
});

test('a terminal paused-intent run does not replay its superseded pause fence', async (t) => {
  let pauseControls = 0;
  const f = await fixture({
    controlStepHandler: async ({ input }) => {
      if (input.mode !== 'pause') return recoverySummary('recovered');
      pauseControls += 1;
      const error = new Error('generation pause was superseded by a verified reopen');
      error.code = 'GENERATION_CONTROL_FENCE_STALE';
      throw error;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ desiredState: 'paused', phase: 'completed' });

  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  const persisted = await f.readPersistedRun();

  assert.equal(status.phase, 'completed');
  assert.equal(persisted.phase, 'completed');
  assert.equal(pauseControls, 0);
});

test('a stale pause fence does not mark the authoritative paused run blocked', async (t) => {
  let pauseControls = 0;
  const f = await fixture({
    controlStepHandler: async ({ input }) => {
      if (input.mode !== 'pause') return recoverySummary('recovered');
      pauseControls += 1;
      const error = new Error('generation pause was superseded by a newer control head');
      error.code = 'GENERATION_CONTROL_FENCE_STALE';
      throw error;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ desiredState: 'paused', phase: 'paused' });

  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  const persisted = await f.readPersistedRun();

  assert.equal(status.phase, 'paused');
  assert.equal(persisted.phase, 'paused');
  assert.equal(persisted.persistenceRecovery.state, 'idle');
  assert.equal(pauseControls, 1);
});

test('a stale peer reconcile cannot overwrite durable cancellation intent or its fixed deadline', async (t) => {
  let blockNextStatus = false;
  let releaseStatus;
  let markStatusEntered;
  const statusEntered = new Promise((resolve) => { markStatusEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    getHandoffStatusHandler: async (observed) => {
      if (!blockNextStatus) return observed;
      blockNextStatus = false;
      markStatusEntered();
      await new Promise((resolve) => { releaseStatus = resolve; });
      return observed;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const running = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(running.desiredState, 'running');
  assert.equal(running.phase, 'queue-ready');

  blockNextStatus = true;
  const staleReconcile = f.supervisor.getStatus({ projectId: 'project-a' });
  await statusEntered;

  const peer = f.createSupervisor();
  const cancelled = await peer.cancel({ projectId: 'project-a' });
  assert.equal(cancelled.desiredState, 'cancelled');
  assert.equal(cancelled.postCancelIntent, 'none');
  assert.equal(cancelled.cancellation.startedAt, '2026-08-20T08:00:00.000Z');
  assert.equal(cancelled.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');

  releaseStatus();
  await staleReconcile;

  const persisted = await f.readPersistedRun();
  assert.equal(persisted.runId, cancelled.runId);
  assert.equal(persisted.desiredState, 'cancelled');
  assert.equal(persisted.postCancelIntent, 'none');
  assert.equal(persisted.cancellation.startedAt, cancelled.cancellation.startedAt);
  assert.equal(persisted.cancellation.deadlineAt, cancelled.cancellation.deadlineAt);
});

test('a stale paused handoff snapshot cannot reopen generation admission after peer cancellation', async (t) => {
  let blockNextStatus = false;
  let releaseStatus;
  let markStatusEntered;
  const statusEntered = new Promise((resolve) => { markStatusEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    getHandoffStatusHandler: async (observed) => {
      if (!blockNextStatus) return observed;
      blockNextStatus = false;
      markStatusEntered();
      await new Promise((resolve) => { releaseStatus = resolve; });
      return observed;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('blocked', 'USER_PAUSED', {
    counts: counts({ pending: 1, active: 0 })
  }));

  blockNextStatus = true;
  const staleReconcile = f.supervisor.getStatus({ projectId: 'project-a' });
  await statusEntered;

  const peer = f.createSupervisor();
  const cancelled = await peer.cancel({ projectId: 'project-a' });
  assert.equal(cancelled.desiredState, 'cancelled');
  const resumesAfterCancel = f.stats().resumes;

  releaseStatus();
  await staleReconcile;

  assert.equal(f.stats().resumes, resumesAfterCancel);
  assert.equal((await f.readPersistedRun()).desiredState, 'cancelled');
});

test('a stale paused reconcile cannot close generation admission after peer continue', async (t) => {
  let blockNextStatus = false;
  let releaseStatus;
  let markStatusEntered;
  const statusEntered = new Promise((resolve) => { markStatusEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    productionCoordinatorEnabled: true,
    getHandoffStatusHandler: async (observed) => {
      if (!blockNextStatus) return observed;
      blockNextStatus = false;
      markStatusEntered();
      await new Promise((resolve) => { releaseStatus = resolve; });
      return observed;
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ desiredState: 'paused', phase: 'paused' });
  f.setHandoff(handoff('blocked', 'USER_PAUSED', {
    counts: counts({ pending: 1, active: 0 })
  }));

  blockNextStatus = true;
  const stalePause = f.supervisor.getStatus({ projectId: 'project-a' });
  await statusEntered;

  const peer = f.createSupervisor();
  const continued = await peer.continueRun({ projectId: 'project-a' });
  assert.equal(continued.desiredState, 'running');
  assert.equal(continued.phase, 'queue-ready');

  releaseStatus();
  await stalePause;

  assert.deepEqual(f.controlInputs, []);
  assert.equal(f.stats().resumes, 1);
  assert.equal((await f.readPersistedRun()).desiredState, 'running');
});

test('a blocked resume cannot delay persistence or restart the peer cancellation clock', async (t) => {
  let releaseResume;
  let markResumeEntered;
  let cancelControlStarted = false;
  const resumeEntered = new Promise((resolve) => { markResumeEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    controlStepHandler: async ({ input }) => {
      if (input.mode === 'cancel') cancelControlStarted = true;
      return recoverySummary('recovered');
    },
    resumeGenerationHandler: async () => {
      markResumeEntered();
      return new Promise((resolve) => { releaseResume = resolve; });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ desiredState: 'paused', phase: 'paused' });

  const continuing = f.supervisor.continueRun({ projectId: 'project-a' });
  await resumeEntered;
  const peer = f.createSupervisor();
  const requestedAt = '2026-08-20T08:00:00.000Z';
  const cancelling = peer.cancel({ projectId: 'project-a' });
  f.advance(10_000);

  let persistedBeforeResume;
  try {
    await eventually(async () => {
      if (cancelControlStarted) return true;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return null;
    }, { attempts: 100 });
    persistedBeforeResume = await f.readPersistedRun();
  } finally {
    releaseResume();
    await Promise.allSettled([continuing, cancelling]);
  }

  assert.equal(persistedBeforeResume.cancellation.startedAt, requestedAt);
  assert.equal(persistedBeforeResume.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
  const final = await f.readPersistedRun();
  assert.equal(final.desiredState, 'cancelled');
  assert.equal(final.cancellation.startedAt, requestedAt);
  assert.equal(final.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
});

test('a stale peer reconcile cannot discard a registered rebuild intent or frozen deadline', async (t) => {
  let blockNextStatus = false;
  let releaseStatus;
  let markStatusEntered;
  let releaseFreeze;
  let markFreezeEntered;
  const statusEntered = new Promise((resolve) => { markStatusEntered = resolve; });
  const freezeEntered = new Promise((resolve) => { markFreezeEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('ready', 'READY'),
    reuseClassificationResult: { reused: true },
    controlStepResult: recoverySummary('retry_wait', {
      detected: 1,
      nextRetryAt: '2026-08-20T08:00:30.000Z'
    }),
    getHandoffStatusHandler: async (observed) => {
      if (!blockNextStatus) return observed;
      blockNextStatus = false;
      markStatusEntered();
      await new Promise((resolve) => { releaseStatus = resolve; });
      return observed;
    },
    freezeSealedRebuildCandidatesHandler: async () => {
      markFreezeEntered();
      return new Promise((resolve) => {
        releaseFreeze = () => resolve({
          candidateFingerprint: '5'.repeat(64),
          candidateCount: 2
        });
      });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  blockNextStatus = true;
  const staleReconcile = f.supervisor.getStatus({ projectId: 'project-a' });
  await statusEntered;

  const peer = f.createSupervisor();
  const rebuilding = await peer.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(rebuilding.runId, original.runId);
  assert.equal(rebuilding.desiredState, 'cancelled');
  assert.equal(rebuilding.postCancelIntent, 'rebuild');
  await freezeEntered;
  const registered = await f.readPersistedRun();

  releaseStatus();
  await staleReconcile;

  const persisted = await f.readPersistedRun();
  assert.equal(persisted.runId, original.runId);
  assert.equal(persisted.desiredState, 'cancelled');
  assert.equal(persisted.postCancelIntent, 'rebuild');
  assert.equal(persisted.cancellation.startedAt, registered.cancellation.startedAt);
  assert.equal(persisted.cancellation.deadlineAt, registered.cancellation.deadlineAt);
  assert.equal(
    persisted.pendingRebuildConfig?.pendingRunId
      ?? persisted.pendingRebuildPreparation?.pendingRunId,
    registered.pendingRebuildPreparation.pendingRunId
  );

  let shutdownSettled = false;
  const shuttingDown = peer.shutdown().then(() => { shutdownSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownSettled, false);
  releaseFreeze();
  await shuttingDown;
});

test('shutdown drains every rebuild preparation even when a newer binding replaces the same project', {
  timeout: 10_000
}, async (t) => {
  const releases = [];
  let firstFreezeEntered;
  let secondFreezeEntered;
  const oneFreeze = new Promise((resolve) => { firstFreezeEntered = resolve; });
  const twoFreezes = new Promise((resolve) => { secondFreezeEntered = resolve; });
  const f = await fixture({
    freezeSealedRebuildCandidatesHandler: async () => new Promise((resolve) => {
      releases.push(() => resolve({
        candidateFingerprint: '5'.repeat(64),
        candidateCount: 2
      }));
      if (releases.length === 1) firstFreezeEntered();
      if (releases.length === 2) secondFreezeEntered();
    }),
    controlStepResult: recoverySummary('retry_wait', {
      detected: 1,
      nextRetryAt: '2026-08-20T08:00:30.000Z'
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  const rebuilding = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await oneFreeze;
  await f.setPersistedRun({ runId: `builtin-run-${'b'.repeat(32)}` });
  const reconciling = f.supervisor.getStatus({ projectId: 'project-a' });
  await twoFreezes;

  let shutdownSettled = false;
  const shuttingDown = f.supervisor.shutdown().then(() => { shutdownSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownSettled, false);
  releases[1]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownSettled, false);
  releases[0]();
  await Promise.all([shuttingDown, rebuilding, reconciling]);
  assert.equal(shutdownSettled, true);
});

test('a completed persistence recovery cannot overwrite a peer cancellation', async (t) => {
  let releaseRecovery;
  let markRecoveryEntered;
  const recoveryEntered = new Promise((resolve) => { markRecoveryEntered = resolve; });
  const f = await fixture({
    initialHandoff: handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    }),
    controlStepResult: recoverySummary('recovered', { detected: 1, recovered: 1 }),
    recoverCurrentHandler: async () => {
      markRecoveryEntered();
      return new Promise((resolve) => {
        releaseRecovery = () => resolve({
          projectId: 'project-a',
          cancelled: false,
          detectedDuringRecovery: 1,
          completedDuringRecovery: 1,
          retryQueuedDuringRecovery: 0
        });
      });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const recovering = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(recovering.phase, 'recovering-output');
  await recoveryEntered;

  const peer = f.createSupervisor();
  const cancelled = await peer.cancel({ projectId: 'project-a' });
  assert.equal(cancelled.desiredState, 'cancelled');
  const deadlineAt = cancelled.cancellation.deadlineAt;

  releaseRecovery();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const restarted = f.createSupervisor();
  const restored = await restarted.getStatus({ projectId: 'project-a' });
  assert.equal(restored.desiredState, 'cancelled');
  assert.equal(restored.cancellation.startedAt, cancelled.cancellation.startedAt);
  assert.equal(restored.cancellation.deadlineAt, deadlineAt);
});

test('activation decision is an immutable commit point across supervisor instances', async (t) => {
  let releaseActivation;
  let markActivationEntered;
  const activationEntered = new Promise((resolve) => { markActivationEntered = resolve; });
  const f = await fixture({
    activateSealedRebuildPresetHandler: async () => {
      markActivationEntered();
      return new Promise((resolve) => {
        releaseActivation = () => resolve({ ...f.preset });
      });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await activationEntered;
  const peer = f.createSupervisor();
  let cancellationSettled = false;
  const pendingCancellation = peer.cancelPendingRebuild({ projectId: 'project-a' })
    .finally(() => { cancellationSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    cancellationSettled,
    false,
    'the activation transaction owns the run fence until the new run is durable'
  );
  releaseActivation();
  await assert.rejects(
    pendingCancellation,
    (error) => error?.code === 'PENDING_REBUILD_NOT_FOUND'
  );
  const activated = await eventually(async () => {
    const current = await f.supervisor.getStatus({ projectId: 'project-a' });
    return current.runId !== original.runId ? current : null;
  });
  assert.equal(activated.runId, f.stats().lastSealedRunId);
  assert.equal(f.stats().activatedRebuilds, 1);
});

test('project blocker queued behind final activation cannot split preset activation from new-run commit', async (t) => {
  let releaseActivation;
  let markActivationEntered;
  const activationEntered = new Promise((resolve) => { markActivationEntered = resolve; });
  let gateTail = Promise.resolve();
  let blocked = false;
  let inspectPersistedRun = async () => null;
  let blockerObservedRunId = null;
  const withGateLock = async (operation) => {
    let release;
    const previous = gateTail;
    gateTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  const projectIntegrityGate = {
    readProjectGate: async () => blocked,
    withProjectIntegrityClear: (_scope, operation) => withGateLock(async () => {
      if (blocked) {
        throw Object.assign(new Error('project integrity gate is active'), {
          code: 'PROJECT_INTEGRITY_GATE_ACTIVE'
        });
      }
      return operation();
    }),
    blockForTest: () => withGateLock(async () => {
      blockerObservedRunId = (await inspectPersistedRun())?.runId ?? null;
      blocked = true;
    })
  };
  const f = await fixture({
    projectIntegrityGate,
    activateSealedRebuildPresetHandler: async () => {
      markActivationEntered();
      return new Promise((resolve) => {
        releaseActivation = () => resolve({ ...f.preset });
      });
    }
  });
  inspectPersistedRun = f.readPersistedRun;
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await activationEntered;

  let blockerSettled = false;
  const queuedBlocker = projectIntegrityGate.blockForTest()
    .finally(() => { blockerSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(blockerSettled, false);
  releaseActivation();
  await queuedBlocker;
  const activated = await f.readPersistedRun();

  assert.notEqual(activated.runId, original.runId);
  assert.equal(activated.runId, f.stats().lastSealedRunId);
  assert.equal(blockerObservedRunId, activated.runId);
  assert.equal(blocked, true);
  assert.equal(f.stats().activatedRebuilds, 1);
});

test('restart reconciles a durable cancel decision that crashed before clearing the run intent', async (t) => {
  const injected = Object.assign(new Error('crash after durable cancel decision'), { code: 'EIO' });
  const f = await fixture({
    recoverCurrentHandler: async () => ({
      projectId: 'project-a',
      cancelled: false,
      recoveryPending: true,
      pending: 1,
      recovered: 0,
      executionId: `execution-${'a'.repeat(32)}`
    }),
    cancelSealedRebuildPresetHandler: async () => { throw injected; }
  });
  const supervisors = [f.supervisor];
  t.after(async () => {
    await Promise.all(supervisors.map((supervisor) => supervisor.shutdown()));
    await rm(f.root, { recursive: true, force: true });
  });
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  assert.equal((await f.supervisor.pause({ projectId: 'project-a' })).phase, 'pausing');
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const draining = await eventually(async () => {
    const current = await f.readPersistedRun();
    return current.pendingRebuildConfig ? current : null;
  });
  await assert.rejects(
    f.supervisor.cancelPendingRebuild({ projectId: 'project-a' }),
    (error) => error === injected
  );
  const crashSnapshot = await f.readPersistedRun();
  assert.equal(crashSnapshot.postCancelIntent, 'rebuild');
  assert.notEqual(crashSnapshot.pendingRebuildConfig, null);

  const terminal = applyGenerationCancellationSummary({
    run: crashSnapshot,
    summary: recoverySummary('recovered'),
    executionId: `execution-${crashSnapshot.runId.slice('builtin-run-'.length)}`,
    observedAt: crashSnapshot.cancellation.startedAt
  });
  await f.setPersistedRun({
    phase: terminal.phase,
    nextRetryAt: terminal.nextRetryAt,
    persistenceRecovery: terminal.persistenceRecovery,
    cancellation: terminal.cancellation,
    sessionTermination: terminal.sessionTermination
  });
  const deadlineAt = terminal.cancellation.deadlineAt;

  const restarted = f.createSupervisor();
  supervisors.push(restarted);
  await restarted.getStatus({ projectId: 'project-a' });
  const reconciled = await eventually(async () => {
    const current = await restarted.getStatus({ projectId: 'project-a' });
    return current.postCancelIntent === 'none' ? current : null;
  });
  assert.equal(reconciled.phase, 'cancelled');
  assert.equal(reconciled.postCancelIntent, 'none');
  assert.equal(reconciled.pendingRebuildConfig, null);
  assert.equal((await f.readPersistedRun()).pendingRebuildPreparation, null);
  assert.equal(reconciled.cancellation.deadlineAt, deadlineAt);
  assert.equal(f.stats().activatedRebuilds, 0);
  assert.equal(f.stats().resumes, 0);
});

test('rebuild snapshot failure keeps admission closed and the original intent recoverable', async (t) => {
  const f = await fixture({
    freezeSealedRebuildCandidatesHandler: async () => {
      throw new Error('candidate freeze unavailable');
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const draining = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(draining.phase, 'cancelling_rebuild');
  const blocked = await eventually(async () => {
    const current = await f.readPersistedRun();
    if (current.phase === 'attention-required') return current;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return null;
  });
  assert.equal(blocked.runId, original.runId);
  assert.equal(blocked.phase, 'attention-required');
  assert.equal(blocked.desiredState, 'cancelled');
  assert.equal(blocked.postCancelIntent, 'rebuild');
  assert.equal(blocked.pendingRebuildConfig, null);
  assert.equal(blocked.cancellation.startedAt, '2026-08-20T08:00:00.000Z');
  assert.equal(blocked.cancellation.deadlineAt, '2026-08-20T08:01:00.000Z');
  assert.ok(f.admissionStops.length >= 2);

  const persisted = await f.readPersistedRun();
  assert.equal(persisted.pendingRebuildPreparation.pendingRunId, f.stats().lastSealedRunId);
  assert.equal(persisted.cancellation.state, 'completed');
  assert.ok(['acknowledged', 'isolated'].includes(persisted.sessionTermination.state));
  assert.match(persisted.lastError, /candidate freeze unavailable/u);

  const cancelled = await f.supervisor.cancelPendingRebuild({ projectId: 'project-a' });
  assert.equal(cancelled.postCancelIntent, 'none');
  assert.equal(cancelled.pendingRebuildConfig, null);
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal((await f.readPersistedRun()).pendingRebuildPreparation, null);
  assert.equal(f.stats().activatedRebuilds, 0);
  assert.equal(f.stats().resumes, 0);
});

test('rebuild freezes config after admission close and cancelling the pending rebuild never resumes old work', async (t) => {
  const f = await fixture({
    recoverCurrentHandler: async () => ({
      projectId: 'project-a',
      cancelled: false,
      recoveryPending: true,
      pending: 1,
      recovered: 0,
      executionId: `execution-${'a'.repeat(32)}`
    })
  });
  t.after(async () => {
    await f.supervisor.shutdown();
    await rm(f.root, { recursive: true, force: true });
  });
  const original = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  assert.equal((await f.supervisor.pause({ projectId: 'project-a' })).phase, 'pausing');
  const draining = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(draining.runId, original.runId);
  assert.equal(draining.phase, 'cancelling_rebuild');
  assert.equal(draining.postCancelIntent, 'rebuild');
  const prepared = await eventually(async () => {
    const current = await f.supervisor.getStatus({ projectId: 'project-a' });
    return current.pendingRebuildConfig ? current : null;
  });
  assert.equal(prepared.pendingRebuildConfig.pendingRunId, f.stats().lastSealedRunId);
  assert.equal(prepared.pendingRebuildConfig.candidateFingerprint, '5'.repeat(64));
  assert.equal(f.stats().activatedRebuilds, 0);

  const cancelledIntent = await f.supervisor.cancelPendingRebuild({ projectId: 'project-a' });
  assert.equal(cancelledIntent.phase, 'cancelling');
  assert.equal(cancelledIntent.postCancelIntent, 'none');
  assert.equal(cancelledIntent.pendingRebuildConfig, null);
  assert.equal(cancelledIntent.desiredState, 'cancelled');
  assert.equal(f.stats().resumes, 0);
  assert.equal(f.stats().activatedRebuilds, 0);
});

test('cancellation waits for bound control closure before completing the safe drain', async (t) => {
  const busy = Object.assign(new Error('previous execution lease is still closing'), {
    code: 'PROJECT_TASK_BUSY'
  });
  const f = await fixture({ discardQueueError: busy });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(await f.supervisor.withGalleryCreationAdmission(
    'project-a',
    async () => 'admitted-before-drain'
  ), 'admitted-before-drain');

  let status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelling');
  const deadlineAt = status.cancellation.deadlineAt;
  await assert.rejects(
    f.supervisor.withGalleryCreationAdmission('project-a', async () => 'must-not-run'),
    (error) => error?.code === 'GALLERY_CREATION_DURING_SAFE_DRAIN'
      && /正在安全收尾/u.test(error.message)
  );
  const restarted = f.createSupervisor();
  status = await restarted.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelling');
  assert.equal(status.cancellation.deadlineAt, deadlineAt);
  assert.equal(status.retry.attempt, 0);

  f.setDiscardQueueError(null);
  status = await restarted.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.equal(f.stats().discards, 0);
  assert.equal(await f.supervisor.withGalleryCreationAdmission(
    'project-a',
    async () => 'admitted-after-safe-drain'
  ), 'admitted-after-safe-drain');
});

test('duplicate cancel and late rebuild registration are rejected without restarting the clock', async (t) => {
  const busy = Object.assign(new Error('project lease is closing'), {
    code: 'PROJECT_TASK_BUSY'
  });
  const f = await fixture({ discardQueueError: busy });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal((await f.supervisor.pause({ projectId: 'project-a' })).phase, 'pausing');
  const first = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(first.phase, 'cancelling');
  await assert.rejects(
    f.supervisor.cancel({ projectId: 'project-a' }),
    (error) => error?.code === 'RUN_ALREADY_CANCELLING'
  );
  const afterDuplicate = JSON.parse(await readFile(join(
    f.root,
    '.ka',
    'state',
    'prompt-studio',
    'builtin-generation-run.v1.json'
  ), 'utf8'));
  assert.equal(afterDuplicate.cancellation.startedAt, first.cancellation.startedAt);
  assert.equal(afterDuplicate.cancellation.deadlineAt, first.cancellation.deadlineAt);
  assert.equal(f.controlInputs.length, 2);
  await assert.rejects(
    f.supervisor.start({
      projectId: 'project-a',
      mode: 'reclassify-selected',
      expectedPresetConfirmedAt: f.preset.confirmedAt
    }),
    (error) => error?.code === 'RUN_ALREADY_CANCELLING'
  );
  assert.equal(f.stats().sealedRebuilds, 0);
  assert.equal(f.stats().frozenRebuilds, 0);
});

test('cancellation delegates active image closure to the bound generation control port', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.deepEqual(f.stats(), {
    invalidations: 0, pauses: 0, cancels: 0, discards: 0, resumes: 0, recoveries: 0,
    classificationReuses: 0, executionReleases: 0,
    sealedRebuilds: 0, frozenRebuilds: 0, activatedRebuilds: 0, lastSealedRunId: null
  });
  assert.equal(f.controlInputs.length, 1);
});

test('continue is forbidden while pausing and becomes available only after active claims settle', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal((await f.supervisor.pause({ projectId: 'project-a' })).phase, 'pausing');
  assert.equal(await f.supervisor.withGalleryCreationAdmission(
    'project-a',
    async () => 'admitted-while-pausing'
  ), 'admitted-while-pausing');
  f.advance(60_001);
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'pausing');
  await assert.rejects(
    f.supervisor.continueRun({ projectId: 'project-a' }),
    (error) => error?.code === 'RUN_STILL_PAUSING'
  );
  f.setHandoff(handoff('blocked', 'USER_PAUSED', {
    counts: counts({ pending: 1, active: 0 })
  }));
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'paused');

  const status = await f.supervisor.continueRun({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(status.desiredState, 'running');
  assert.equal(f.stats().cancels, 0);
  assert.equal(f.stats().resumes, 1);
});

test('a peer cancel persists during paused continue and remains the final durable intent', async (t) => {
  let releaseResume;
  let markResumeEntered;
  const resumeEntered = new Promise((resolve) => { markResumeEntered = resolve; });
  const f = await fixture({
    resumeGenerationHandler: async () => {
      markResumeEntered();
      return new Promise((resolve) => { releaseResume = resolve; });
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ desiredState: 'paused', phase: 'paused' });

  const continuing = f.supervisor.continueRun({ projectId: 'project-a' });
  await resumeEntered;
  const peer = f.createSupervisor();
  let cancelSettled = false;
  const cancelling = peer.cancel({ projectId: 'project-a' }).finally(() => {
    cancelSettled = true;
  });
  await eventually(async () => {
    if (cancelSettled) return true;
    await new Promise((resolve) => setTimeout(resolve, 1));
    return null;
  });
  assert.equal((await f.readPersistedRun()).desiredState, 'cancelled');
  releaseResume();
  await continuing;
  await cancelling;

  const persisted = await f.readPersistedRun();
  assert.equal(persisted.desiredState, 'cancelled');
  assert.equal(['cancelled', 'cancelling'].includes(persisted.phase), true);
  assert.equal(f.stats().resumes, 1);
});

test('project integrity blocking rejects new Gallery creation without running the operation', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    }),
    recoverCurrentResult: {
      projectId: 'project-a',
      recoveryBlocked: true,
      projectIntegrityBlocked: true,
      detected: 1,
      recovered: 0,
      blocked: 1,
      message: '正式输出存在不同哈希'
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.projectIntegrityBlocked, true);
  let ran = false;
  await assert.rejects(
    f.supervisor.withGalleryCreationAdmission('project-a', async () => { ran = true; }),
    (error) => error?.code === 'PROJECT_INTEGRITY_BLOCKED'
  );
  assert.equal(ran, false);
});

test('destructive project operations share the generation serial and cannot race a new run', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const events = [];
  let enterRegistration;
  let releaseRegistration;
  const entered = new Promise((resolve) => { enterRegistration = resolve; });
  const release = new Promise((resolve) => { releaseRegistration = resolve; });
  const registration = f.supervisor.withExternalAssetRegistrationAdmission(
    'project-a',
    async () => {
      events.push('registration-start');
      enterRegistration();
      await release;
      events.push('registration-end');
      return 'registered';
    }
  );
  await entered;
  const starting = f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  }).then((status) => {
    events.push(`run:${status.phase}`);
    return status;
  });
  await Promise.resolve();
  assert.deepEqual(events, ['registration-start']);
  releaseRegistration();
  assert.equal(await registration, 'registered');
  assert.equal((await starting).phase, 'classifying');
  assert.deepEqual(events, ['registration-start', 'registration-end', 'run:classifying']);

  await assert.rejects(
    f.supervisor.withProjectDeletionAdmission('project-a', async () => 'deleted'),
    (error) => error?.code === 'PROJECT_DELETE_BLOCKED_BY_GENERATION'
      && /尚未完全结束/u.test(error.message)
  );
});

test('destructive project operations reject every unsettled generation phase with stable codes', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const unsettledPhases = [
    'generating',
    'pausing',
    'paused',
    'cancelling',
    'cancelling_rebuild'
  ];
  for (const phase of unsettledPhases) {
    await f.setPersistedRun({ phase });
    let ran = false;
    await assert.rejects(
      f.supervisor.withExternalAssetRegistrationAdmission('project-a', async () => { ran = true; }),
      (error) => error?.code === 'EXTERNAL_ASSET_REGISTRATION_BLOCKED_BY_GENERATION'
        && /不能注册或替换外部资产表/u.test(error.message),
      phase
    );
    await assert.rejects(
      f.supervisor.withProjectDeletionAdmission('project-a', async () => { ran = true; }),
      (error) => error?.code === 'PROJECT_DELETE_BLOCKED_BY_GENERATION'
        && /不能删除项目/u.test(error.message),
      phase
    );
    assert.equal(ran, false, phase);
  }
});

test('project deletion reconciles a requested cancellation before deciding it is still active', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const started = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const startedAt = '2026-08-20T08:00:00.000Z';
  const deadlineAt = '2026-08-20T08:01:00.000Z';
  await f.setPersistedRun({
    desiredState: 'cancelled',
    phase: 'cancelling',
    cancellation: {
      state: 'requested', startedAt, deadlineAt, completedAt: null,
      active: 0, recovered: 0, retryQueued: 0, blocked: 0, message: 'cancelling'
    },
    sessionTermination: {
      state: 'stop_requested',
      executionId: `execution-${started.runId.slice('builtin-run-'.length)}`,
      requestedAt: startedAt, deadlineAt, acknowledgedAt: null,
      activeClaims: 0, message: 'stopping'
    }
  });

  assert.equal(await f.supervisor.withProjectDeletionAdmission(
    'project-a',
    async () => 'deleted'
  ), 'deleted');
  const settled = await f.readPersistedRun();
  assert.equal(settled.phase, 'cancelled');
  assert.equal(settled.cancellation.state, 'completed');
});

test('project deletion completes a historical cancellation with an unclaimed stale queue', async (t) => {
  const f = await fixture({
    productionCoordinatorEnabled: true,
    initialHandoff: handoff('blocked', 'BATCH_OUT_OF_SYNC', {
      counts: counts({ total: 724, selected: 2, pending: 2, active: 0 }),
      activeBackend: null
    }),
    resolveGenerationControlHandler: async () => {
      throw Object.assign(
        new Error('Codex App Server 正在切换或尚未就绪，不能领取新的运行时操作'),
        { code: 'CODEX_RUNTIME_ADMISSION_CLOSED' }
      );
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const started = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const startedAt = '2026-08-20T08:00:00.000Z';
  const deadlineAt = '2026-08-20T08:01:00.000Z';
  await f.setPersistedRun({
    desiredState: 'cancelled',
    phase: 'cancelling',
    cancellation: {
      state: 'requested', startedAt, deadlineAt, completedAt: null,
      active: 0, recovered: 0, retryQueued: 0, blocked: 0, message: 'cancelling'
    },
    sessionTermination: {
      state: 'stop_requested',
      executionId: `execution-${started.runId.slice('builtin-run-'.length)}`,
      requestedAt: startedAt, deadlineAt, acknowledgedAt: null,
      activeClaims: 0, message: 'stopping'
    }
  });

  assert.equal(await f.supervisor.withProjectDeletionAdmission(
    'project-a',
    async () => 'deleted'
  ), 'deleted');
  const settled = await f.readPersistedRun();
  assert.equal(settled.phase, 'cancelled');
  assert.equal(settled.cancellation.state, 'completed');
});

test('unresolved quarantine blocks destructive operations until the terminal run is fully clear', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = createQuarantinedResult({
    claimId: 'claim-a',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: '角色:CHR-001',
    reasonCode: 'CLAIM_ID_MISMATCH',
    message: 'claim identity mismatch',
    createdAt: '2026-08-20T08:00:00.000Z'
  });
  await f.setPersistedRun({
    phase: 'completed_with_blocked',
    quarantinedResults: [blocked],
    blockedCount: 1
  });
  let ran = false;
  for (const admit of [
    f.supervisor.withExternalAssetRegistrationAdmission,
    f.supervisor.withProjectDeletionAdmission
  ]) {
    await assert.rejects(
      admit('project-a', async () => { ran = true; }),
      (error) => error?.code === 'QUARANTINED_RESULTS_UNRESOLVED'
        && /未处理的隔离结果/u.test(error.message)
    );
  }
  assert.equal(ran, false);

  await f.setPersistedRun({ quarantinedResults: [], blockedCount: 0 });
  assert.equal(await f.supervisor.withExternalAssetRegistrationAdmission(
    'project-a',
    async () => 'registered'
  ), 'registered');
  assert.equal(await f.supervisor.withProjectDeletionAdmission(
    'project-a',
    async () => 'deleted'
  ), 'deleted');
});

test('quarantine recheck is serialized through the authoritative resolver without regeneration', async (t) => {
  const calls = [];
  const f = await fixture({
    quarantineActionResolver: {
      async recheckQuarantinedResult(input) {
        calls.push(input);
        return {
          version: 1,
          action: 'recheck_quarantined_result',
          claimId: input.claimId,
          outcome: 'committed',
          quarantinedResults: [],
          projectIntegrityBlocked: false,
          terminalPhase: 'completed',
          targetedRetryQueued: false
        };
      },
      async discardQuarantinedResult() { throw new Error('not used'); }
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = createQuarantinedResult({
    claimId: 'claim-a',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: '角色:CHR-001',
    reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
    message: 'formal hash conflict',
    createdAt: '2026-08-20T08:00:00.000Z'
  });
  await f.setPersistedRun({
    phase: 'completed_with_blocked',
    quarantinedResults: [blocked],
    blockedCount: 1,
    projectIntegrityBlocked: true
  });

  const status = await f.supervisor.recheckQuarantinedResult({
    projectId: 'project-a',
    claimId: 'claim-a'
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].quarantinedResult.claimId, 'claim-a');
  assert.equal(calls[0].expectedRunId, status.runId);
  assert.equal(Object.hasOwn(calls[0], 'requeue'), false);
  assert.equal(status.phase, 'completed');
  assert.equal(status.blockedCount, 0);
  assert.equal(status.projectIntegrityBlocked, false);
});

test('discard requires confirmation and only the resolver may queue a targeted retry', async (t) => {
  const calls = [];
  const f = await fixture({
    quarantineActionResolver: {
      async recheckQuarantinedResult() { throw new Error('not used'); },
      async discardQuarantinedResult(input) {
        calls.push(input);
        return {
          version: 1,
          action: 'discard_quarantined_result',
          claimId: input.claimId,
          outcome: 'discarded_requeued',
          quarantinedResults: [],
          projectIntegrityBlocked: false,
          terminalPhase: 'completed_with_failures',
          targetedRetryQueued: true
        };
      }
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = createQuarantinedResult({
    claimId: 'claim-a',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: '角色:CHR-001',
    reasonCode: 'CLAIM_ID_MISMATCH',
    message: 'claim mismatch',
    createdAt: '2026-08-20T08:00:00.000Z'
  });
  await f.setPersistedRun({
    phase: 'completed_with_blocked',
    quarantinedResults: [blocked],
    blockedCount: 1
  });

  await assert.rejects(
    f.supervisor.discardQuarantinedResult({
      projectId: 'project-a', claimId: 'claim-a', requeue: true, confirmed: false
    }),
    (error) => error.code === 'QUARANTINE_DISCARD_CONFIRMATION_REQUIRED'
  );
  assert.equal(calls.length, 0);

  const status = await f.supervisor.discardQuarantinedResult({
    projectId: 'project-a', claimId: 'claim-a', requeue: true, confirmed: true
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requeue, true);
  assert.equal(status.phase, 'completed_with_failures');
  assert.equal(status.blockedCount, 0);
});

test('default quarantine resolver fails closed and leaves the persisted block untouched', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const blocked = createQuarantinedResult({
    claimId: 'claim-a',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: '角色:CHR-001',
    reasonCode: 'CLAIM_ID_MISMATCH',
    message: 'claim mismatch',
    createdAt: '2026-08-20T08:00:00.000Z'
  });
  await f.setPersistedRun({
    phase: 'completed_with_blocked', quarantinedResults: [blocked], blockedCount: 1
  });
  await assert.rejects(
    f.supervisor.recheckQuarantinedResult({ projectId: 'project-a', claimId: 'claim-a' }),
    (error) => error.code === 'QUARANTINE_ACTION_UNAVAILABLE' && error.status === 503
  );
  const persisted = await f.supervisor.withExternalAssetRegistrationAdmission(
    'project-a',
    async () => 'unexpected'
  ).catch((error) => error);
  assert.equal(persisted.code, 'QUARANTINED_RESULTS_UNRESOLVED');
});

test('project integrity conflict blocks registration and deletion before either mutation runs', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.setPersistedRun({ phase: 'completed', projectIntegrityBlocked: true });
  let ran = false;
  for (const admit of [
    f.supervisor.withExternalAssetRegistrationAdmission,
    f.supervisor.withProjectDeletionAdmission
  ]) {
    await assert.rejects(
      admit('project-a', async () => { ran = true; }),
      (error) => error?.code === 'PROJECT_INTEGRITY_BLOCKED'
    );
  }
  assert.equal(ran, false);
});

test('legacy ready queues without a paused run remain fail closed for continue', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'idle');
  assert.equal(status.canContinue, false);
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
  await assert.rejects(
    f.supervisor.continueRun({ projectId: 'project-a' }),
    (error) => error?.code === 'RUN_NOT_CONTINUABLE'
  );
});

test('a failed automatic dispatch revokes the prepared handoff and enters bounded recovery', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const ready = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const dispatch = await f.supervisor.prepareDispatch({
    projectId: 'project-a', runId: ready.runId
  });
  const status = await f.supervisor.recordDispatch({
    projectId: 'project-a',
    runId: ready.runId,
    attemptId: dispatch.attemptId,
    sessionDispatched: false,
    codexOpened: false,
    dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.equal(f.stats().cancels, 1);
  assert.equal(Date.parse(status.retry.nextRetryAt) > Date.parse('2026-08-20T08:00:00.000Z'), true);
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
  await assert.rejects(
    f.supervisor.recordDispatch({
      projectId: 'project-a', runId: ready.runId, attemptId: dispatch.attemptId,
      sessionDispatched: true, codexOpened: true, dispatchMode: 'codex-desktop-task'
    }),
    (error) => error?.code === 'DISPATCH_RECEIPT_STALE'
  );
});

test('a missing worker claim is reclaimed after the handoff window and then backs off', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const ready = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const dispatch = await f.supervisor.prepareDispatch({
    projectId: 'project-a', runId: ready.runId
  });
  let status = await f.supervisor.recordDispatch({
    projectId: 'project-a', runId: ready.runId, attemptId: dispatch.attemptId,
    sessionDispatched: true, codexOpened: true, dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'dispatching');
  f.advance(30_001);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'dispatching');
  assert.equal(f.stats().cancels, 0);
  f.advance(9 * 60_000 + 30_000);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.equal(f.stats().cancels, 1);
  f.advance(5_000);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.deepEqual(await f.supervisor.listPendingActions(), [{
    projectId: 'project-a', runId: ready.runId, action: 'dispatch'
  }]);
});

test('an orphaned active claim is recovered automatically before redispatch', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'recovering-output');
  assert.equal(status.recovery.state, 'pending');
  await new Promise((resolve) => setImmediate(resolve));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(status.recovery.state, 'recovered');
  assert.equal(status.recovery.recovered, 1);
  assert.equal(f.stats().cancels, 0);
  assert.equal(f.stats().recoveries, 1);
});

test('pause rescues an orphaned generated image before remaining paused', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
    activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
  }));
  let status = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(status.phase, 'paused');
  assert.equal(status.desiredState, 'paused');
  assert.match(status.message, /暂停/u);
  assert.equal(status.recovery.recovered, 1);
  assert.equal(f.stats().recoveries, 1);
  assert.equal(f.stats().cancels, 0);
});

test('cancel rescues an orphaned generated image before discarding the remaining queue', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
    activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
  }));
  let status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.equal(status.desiredState, 'cancelled');
  assert.equal(status.cancellation.recovered, 1);
  assert.equal(f.stats().recoveries, 0);
  assert.equal(f.stats().discards, 0);
  assert.equal(f.stats().cancels, 0);
});

test('cancellation preserves the original claim for 60 seconds before isolating a missing result', async (t) => {
  let expired = false;
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    }),
    recoverCurrentHandler: ({ input, handoff: current, setHandoff }) => {
      expired = input.expireTransient === true;
      if (!expired) return { projectId: 'project-a', recoveryPending: true, detected: 1, recovered: 0, pending: 1 };
      setHandoff(handoff('ready', 'READY', {
        counts: { ...current.counts, active: 0 }, activeBackend: null
      }));
      return {
        projectId: 'project-a', cancelled: true, executionIsolated: true,
        detectedDuringRecovery: 1, completedDuringRecovery: 0, retryQueuedDuringRecovery: 1
      };
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  let status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelling');
  assert.equal(status.cancellation.state, 'draining');
  assert.equal(expired, false);
  f.advance(60_001);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.equal(status.cancellation.retryQueued, 0);
  assert.equal(status.sessionTermination.state, 'isolated');
  assert.equal(expired, true);
});

test('claim-local cancellation isolation cannot be abandoned or requeued', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    }),
    controlStepResult: recoverySummary('integrity_blocked')
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  f.setHandoff(handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
    activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
  }));
  let status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.equal(status.desiredState, 'cancelled');
  assert.equal(status.cancellation.state, 'completed');
  assert.equal(status.sessionTermination.state, 'isolated');
  await assert.rejects(
    f.supervisor.abandonRecovery({ projectId: 'project-a' }),
    (error) => error?.code === 'QUARANTINE_ACTION_REQUIRED'
  );
  assert.equal(f.stats().discards, 0);
});

test('legacy recovery without quarantine evidence stays protected and cannot be abandoned', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    }),
    recoverCurrentResult: {
      projectId: 'project-a',
      recoveryBlocked: true,
      detected: 1,
      recovered: 0,
      blocked: 1,
      message: 'Prompt 证据与当前 claim 不一致'
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await new Promise((resolve) => setImmediate(resolve));
  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering-output');
  assert.equal(status.recovery.state, 'retry_wait');
  await assert.rejects(
    f.supervisor.abandonRecovery({ projectId: 'project-a' }),
    (error) => error?.code === 'RUN_RECOVERY_NOT_BLOCKED'
  );
  assert.equal(f.stats().discards, 0);
});

test('legacy missing session evidence never expires or requeues without a confirmed discard', async (t) => {
  const expireFlags = [];
  const f = await fixture({
    initialHandoff: handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    }),
    recoverCurrentHandler({ input, handoff: current, setHandoff }) {
      expireFlags.push(input.expireTransient === true);
      if (!input.expireTransient) {
        return { projectId: 'project-a', recoveryPending: true, detected: 1, recovered: 0, pending: 1 };
      }
      setHandoff(handoff('ready', 'READY', {
        counts: { ...current.counts, active: 0 }, activeBackend: null
      }));
      return {
        projectId: 'project-a', cancelled: true,
        detectedDuringRecovery: 1, retryQueuedDuringRecovery: 1
      };
    }
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  while (f.stats().recoveries < 1) await new Promise((resolve) => setImmediate(resolve));
  let expectedRecoveries = 1;
  for (const delay of [2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 90_000, 90_000]) {
    f.advance(delay);
    await f.supervisor.getStatus({ projectId: 'project-a' });
    expectedRecoveries += 1;
    while (f.stats().recoveries < expectedRecoveries) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(expireFlags.length, 9);
  assert.equal(expireFlags.every((value) => value === false), true);
  assert.equal(status.phase, 'recovering-output');
  assert.equal(status.recovery.state, 'retry_wait');
  assert.equal(status.recovery.retryQueued, 0);
});

test('an immediate transient start failure still returns a durable recovering intent', async (t) => {
  const error = Object.assign(new Error('temporary task runner outage'), { code: 'TASK_RUNNER_STOPPING' });
  const f = await fixture({ startTaskError: error });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.match(status.retry.lastError, /temporary task runner outage/u);
});

test('a stale unsupported-pinning diagnostic is transient instead of a permanent attention gate', async (t) => {
  const error = Object.assign(new Error('thread pinning unsupported'), {
    code: 'CODEX_THREAD_PINNING_UNSUPPORTED'
  });
  const f = await fixture({ startTaskError: error });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.notEqual(status.retry.nextRetryAt, null);
  assert.match(status.retry.lastError, /thread pinning unsupported/u);
});

test('manual pause remains authoritative after a supervisor restart', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  const paused = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(paused.phase, 'paused');

  const restarted = f.createSupervisor();
  const restored = await restarted.getStatus({ projectId: 'project-a' });
  assert.equal(restored.phase, 'paused');
  assert.equal(restored.desiredState, 'paused');
  assert.equal(restored.canContinue, true);
  assert.deepEqual(await restarted.listPendingActions(), []);
});

test('a paused run continues its frozen snapshot after the next draft changes', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  await f.supervisor.pause({ projectId: 'project-a' });
  f.setPresetConfirmedAt('2026-08-20T09:00:00.000Z');

  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'paused');
  assert.equal(status.canContinue, true);
  assert.equal(status.canStart, false);
  assert.equal((await f.supervisor.continueRun({ projectId: 'project-a' })).phase, 'queue-ready');
});
