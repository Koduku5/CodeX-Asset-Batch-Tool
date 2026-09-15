import { assessCompletedDirectory } from './screenplay-pipeline/directory-importance-service.mjs';
import { freezeDirectoryRuntime } from './screenplay-pipeline/directory-runtime.mjs';
import { createHash } from 'node:crypto';
import { cancellationIsPending, screenplayCancellation } from './screenplay-pipeline/cancellation-status.mjs';
import { readProductionPublicationStatus } from './production-publication-status.mjs';
import { assertLegacyProductionEntryAllowed } from './screenplay-pipeline/legacy-production-entry-guard.mjs';
import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { publishSeriesSeal, preflightSeriesSeal, refreshSeriesReviewSnapshot, withSeriesSeal } from './screenplay-pipeline/series-run.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import { requestEpisodeRetry, applyEpisodeDisposition } from './screenplay-pipeline/episode-retry-request.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import {
  readEpisodeExtractionStates
} from './screenplay-pipeline/episode-extraction-state.mjs';
import { prepareScreenplaySource } from './screenplay-pipeline/source-document.mjs';
import { resetScreenplayAnalysisArtifacts } from './screenplay-pipeline/analysis-reset.mjs';
import { readScreenplayPipelineState } from './screenplay-pipeline/state-store.mjs';
import {
  admitScreenplaySchedulerProject,
  configureEpisodeTicketLimit,
  deregisterScreenplaySchedulerProject,
  readScreenplaySchedulerStatus,
  readScreenplaySchedulerActivity,
  withScreenplayPoolCapacity
} from './screenplay-pipeline/scheduler-state.mjs';
import {
  assertScreenplayRunWritable,
  continueScreenplayRun,
  pauseScreenplayRun,
  recordScreenplayCancelInterruptions,
  recoverDeadScreenplayCalls,
  requestScreenplayCancel,
  restartScreenplayRun,
  readScreenplayRun
} from './screenplay-pipeline/run-control.mjs';
import { generateWorldOverview } from './screenplay-pipeline/world-overview-service.mjs';
import {
  createScreenplayProjectDeletionCoordinator
} from './screenplay-pipeline/project-deletion-coordinator.mjs';
import {
  createScreenplayProjectSession,
  rebuildScreenplayPersistentDag
} from './screenplay-pipeline/project-session.mjs';
import {
  createScreenplayAnalysisExecutionController
} from './screenplay-pipeline/analysis-execution-controller.mjs';
import {
  createScreenplayIdentityReviewController
} from './screenplay-pipeline/identity-review-controller.mjs';
import { buildProductionWorkbenchChangeSet } from './production-workbench-change-set.mjs';
import {
  createScreenplayAdmittedStageController
} from './screenplay-pipeline/admitted-stage-controller.mjs';

export { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

const ACTIVE_EXTRACTIONS_BY_WORKSPACE = new WeakMap();
const ACTIVE_ADMITTED_WORK_BY_WORKSPACE = new WeakMap();
const activeExtractionsFor = (workspace) => {
  let active = ACTIVE_EXTRACTIONS_BY_WORKSPACE.get(workspace);
  if (!active) {
    active = new Map();
    ACTIVE_EXTRACTIONS_BY_WORKSPACE.set(workspace, active);
  }
  return active;
};
const activeAdmittedWorkFor = (workspace) => {
  let active = ACTIVE_ADMITTED_WORK_BY_WORKSPACE.get(workspace);
  if (!active) {
    active = new Map();
    ACTIVE_ADMITTED_WORK_BY_WORKSPACE.set(workspace, active);
  }
  return active;
};

export const createScreenplayPipelineSupervisor = ({
  workspace,
  clock = () => new Date(),
  extractDocxText = extractScreenplayDocxText,
  runEpisodeSession = null,
  categoryPipelines = true,
  readProcessingSpeed = null,
  readRuntimeConfig = null,
  reconcileExcelCompletion = null,
  interruptProjectTurns = async () => [],
  episodeMaybeFault = null,
  reviewMaybeFault = null,
  sealMaybeFault = null,
  worldTargetModel = null,
  resolveWorldModelCapability = null,
  measureWorldInvocation = null,
  runWorldTurn = null,
  reconcileWorldOperation = null,
  reconcileWorldTurn = null,
  worldMaybeFault = null
} = {}) => {
  if (!workspace || typeof workspace.createProjectFromScreenplay !== 'function'
    || typeof workspace.getProject !== 'function'
    || typeof workspace.startScreenplayRun !== 'function') {
    throw new TypeError('workspace must provide project creation, lookup, and run start');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (readProcessingSpeed !== null && typeof readProcessingSpeed !== 'function') throw new TypeError('readProcessingSpeed must be a function');
  if (typeof extractDocxText !== 'function') throw new TypeError('extractDocxText must be a function');
  if (typeof interruptProjectTurns !== 'function') {
    throw new TypeError('interruptProjectTurns must be a function');
  }
  if (reconcileExcelCompletion !== null && typeof reconcileExcelCompletion !== 'function') {
    throw new TypeError('reconcileExcelCompletion must be a function when provided');
  }
  const withAgentPrompt = async (invocation, resource) => Object.freeze({
    ...invocation,
    prompt: await readScreenplayAgentPrompt({
      sharedAssetsRoot: workspace.sharedAssetsRoot,
      ...resource
    })
  });
  const promptedEpisodeSession = runEpisodeSession === null ? null : async (invocation) => {
    if (readRuntimeConfig) {
      await invocation.authorizeDispatch();
      const project = await workspace.getProject(invocation.projectId);
      invocation = { ...invocation, runtimeConfig: await freezeDirectoryRuntime(project.projectRoot, invocation.sourceFingerprint, readRuntimeConfig) };
    }
    if (invocation.phase === 'protagonists') return runEpisodeSession(invocation);
    const tasks = await Promise.all(invocation.tasks.map(task => withAgentPrompt(task,
      { task: 'candidate', category: task.category })));
    const input = invocation.phase === 'extract' ? { ...invocation, tasks }
      : await withAgentPrompt({ ...invocation, tasks }, { task: 'episode_parent' });
    const result = await runEpisodeSession(input);
    return { ...result, results: result.results.map(response => ({ ...response,
      promptSha256: createHash('sha256').update(tasks.find(task => task.category === response.category).prompt, 'utf8').digest('hex') })) };
  };
  const readWorldPrompt = () => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'world'
  });
  const activeExtractions = activeExtractionsFor(workspace);
  const applyProcessingSpeed = async (projectId, operationId) => {
    if (readProcessingSpeed === null) return null;
    const limit = await readProcessingSpeed();
    const projects = projectId === null
      ? (await readScreenplaySchedulerStatus(workspace.workspaceRoot)).projects.map(project => project.projectId)
      : [projectId];
    for (const id of projects) await configureEpisodeTicketLimit(workspace.workspaceRoot, {
      projectId: id, limit,
      operationId: `speed-${createHash('sha256').update(JSON.stringify([operationId, id, limit])).digest('hex')}`
    });
    return limit;
  };
  const activeAdmittedWork = activeAdmittedWorkFor(workspace);
  const trackAdmittedWork = (projectId, promise) => {
    const projectWork = activeAdmittedWork.get(projectId) ?? new Set();
    projectWork.add(promise);
    activeAdmittedWork.set(projectId, projectWork);
    promise.finally(() => {
      projectWork.delete(promise);
      if (projectWork.size === 0) activeAdmittedWork.delete(projectId);
    }).catch(() => undefined);
    return promise;
  };
  const waitForAdmittedWork = async (projectId) => {
    while (activeAdmittedWork.has(projectId)) {
      await Promise.allSettled([...activeAdmittedWork.get(projectId)]);
    }
  };
  // Cancellation is the user's discard action. Once every in-flight turn has
  // reached a terminal state, remove the abandoned analysis artifacts without
  // requiring a second user command. The run authority itself stays cancelled
  // until the next Start action creates a fresh execution fence.
  const discardCancelledAnalysisIfSettled = async ({ projectId, project, document }) => {
    const current = await readScreenplayRun(project.projectRoot, document, []);
    if (current.lifecycle !== 'cancelled') return false;
    // A category scheduler can still be unwinding after the run authority has
    // recorded cancellation. Do not remove its checkpoint files underneath a
    // late settlement; the next status poll will retry after the scheduler is
    // no longer the active project owner.
    const schedulerActivity = await readScreenplaySchedulerActivity(
      workspace.workspaceRoot, projectId
    );
    if (schedulerActivity.active) return false;
    const cancellation = screenplayCancellation(current);
    const episodeSessions = (await readEpisodeExtractionStates(project.projectRoot, document))
      .filter(state => state.protocolVersion === 4 && state.status !== 'succeeded')
      .map(state => ({ ...state.session, episodeIndex: state.episodeIndex }));
    if (cancellationIsPending({ ...cancellation?.result, episodeSessions })) return false;
    await waitForAdmittedWork(projectId);
    await resetScreenplayAnalysisArtifacts(project.projectRoot);
    return true;
  };
  const {
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    readPublicStatus
  } = createScreenplayProjectSession({
    workspace,
    clock,
    extractDocxText
  });
  const {
    schedulerCoordinator
  } = createScreenplayAnalysisExecutionController({
    workspace,
    activeExtractions,
    trackAdmittedWork,
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    promptedEpisodeSession,
    categoryPipelines,
    episodeMaybeFault
  });
  const admittedStageController = createScreenplayAdmittedStageController({
    workspace,
    trackAdmittedWork,
    withFrozenProjectSource
  });
  const reviewController = createScreenplayIdentityReviewController({
    withFrozenProjectSource,
    trackAdmittedWork,
    reviewMaybeFault,
    sealMaybeFault,
    beforeSeal: (project, sourceRevision) => preflightSeriesSeal(workspace, project, sourceRevision),
    withSeal: (project, operation) => withSeriesSeal(workspace, project, operation),
    refreshSeries: (project) => refreshSeriesReviewSnapshot(workspace, project),
    afterSeal: ({ project, document }) => publishSeriesSeal({ workspace, project, document }),
    projectWorkbenchChangeSet: (project, result) => buildProductionWorkbenchChangeSet(project, result,
      { workspaceRoot: workspace.workspaceRoot })
  });
  const coordinateProjectDeletion = createScreenplayProjectDeletionCoordinator({
    workspace,
    schedulerCoordinator,
    activeExtractions,
    waitForAdmittedWork,
    reconcileExcelCompletion,
    interruptProjectTurns
  });
  return Object.freeze({
    async retryImportance({ projectId, operationId }) {
      if (typeof operationId !== 'string' || !operationId) throw new TypeError('operationId is required');
      return withFrozenProjectSource(projectId, async ({ project, document }) => assessCompletedDirectory({
        project, document, runEpisodeSession: promptedEpisodeSession, retryOperationId: operationId
      }));
    },
    async createProject({ displayName, screenplay, screenplays } = {}) {
      const projectId = projectIdFromDisplayName(displayName);
      if (screenplay !== undefined && screenplays !== undefined) {
        fail('INVALID_UPLOAD_BODY', 'screenplay 与 screenplays 不能同时提供');
      }
      const requestedSources = screenplays ?? [screenplay];
      if (!Array.isArray(requestedSources) || requestedSources.length === 0) {
        fail('INVALID_UPLOAD_BODY', '至少需要一个剧本来源');
      }
      const sources = requestedSources.map((source) => ({
        filename: sanitizeScreenplayFilename(source?.filename),
        buffer: source?.buffer
      }));
      const prepared = await prepareScreenplaySource({
        projectId,
        sources,
        extractDocxText,
        createdAt: clock().toISOString()
      });
      const project = await workspace.createProjectFromScreenplay(displayName, prepared);
      return Object.freeze({
        projectId: project.projectId,
        displayName: project.displayName
      });
    },

    async getStatus({ projectId } = {}) {
      const project = await workspace.getProject(projectId);
      const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
      await discardCancelledAnalysisIfSettled({
        projectId, project, document: persisted.document
      });
      const [status, scheduler, productionPublication] = await Promise.all([
        readPublicStatus({
          project,
          document: persisted.document,
          status: persisted.status
        }),
        readScreenplaySchedulerActivity(workspace.workspaceRoot, projectId),
        readProductionPublicationStatus(project, { workspaceRoot: workspace.workspaceRoot })
      ]);
      return Object.freeze({ ...status, schedulerActive: scheduler.active,
        ...(status.run?.lifecycle === 'running' && schedulerCoordinator.queuedFor(projectId) ? { schedulerQueued: true } : {}),
        productionPublication });
    },

    async configureEpisodeTickets({ projectId, limit, operationId } = {}) {
      const project = await workspace.getProject(projectId);
      const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
      if (persisted.document.phase !== 'frozen') {
        fail('SCREENPLAY_SOURCE_NOT_FROZEN', '配置 episode ticket 前必须启动并冻结剧本来源');
      }
      return configureEpisodeTicketLimit(workspace.workspaceRoot, { projectId, limit, operationId });
    },

    async syncProcessingSpeed({ projectId, operationId } = {}) {
      return applyProcessingSpeed(projectId, operationId);
    },

    async getSchedulerStatus() {
      return readScreenplaySchedulerStatus(workspace.workspaceRoot);
    },

    runAdmittedWork: admittedStageController.runAdmittedWork,

    reconcileExcelRepair: admittedStageController.reconcileExcelRepair,
    repairExcelCompletion: admittedStageController.repairExcelCompletion,
    reconcileExcelCompletion: admittedStageController.reconcileExcelCompletion,
    assertWritable: admittedStageController.assertWritable,

    async runScheduler({ projectId = null, operationId } = {}) {
      await applyProcessingSpeed(projectId, operationId);
      return schedulerCoordinator.run({ projectId, operationId });
    },

    coordinateProjectDeletion,

    async deregisterProject({ projectId } = {}) {
      return deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
    },

    async pause({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = [];
        const runOverride = await pauseScreenplayRun(
          project.projectRoot, document, blocks, operationId
        );
        return Object.freeze({ run: runOverride });
      });
    },

    async continue({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = [];
        const runOverride = await continueScreenplayRun(
          project.projectRoot, document, blocks, operationId
        );
        return Object.freeze({ run: runOverride });
      });
    },

    async restart({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = [];
        const current = await readScreenplayRun(project.projectRoot, document, blocks);
        if (current.lifecycle !== 'cancelled') {
          fail('SCREENPLAY_RUN_NOT_CANCELLED', '只有已取消的剧本分析才能放弃结果并从头开始');
        }
        const cancellation = screenplayCancellation(current);
        const episodeSessions = (await readEpisodeExtractionStates(project.projectRoot, document))
          .filter(state => state.protocolVersion === 4 && state.status !== 'succeeded')
          .map(state => ({ ...state.session, episodeIndex: state.episodeIndex }));
        if (cancellationIsPending({ ...cancellation?.result, episodeSessions })) {
          fail('SCREENPLAY_RUN_CANCELLATION_PENDING', '取消仍在收尾，完成后才能从头开始');
        }
        await waitForAdmittedWork(projectId);
        await resetScreenplayAnalysisArtifacts(project.projectRoot);
        const run = await restartScreenplayRun(
          project.projectRoot, document, blocks, operationId
        );
        await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
        return Object.freeze({ run });
      });
    },


    async cancel({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = [];
        const previous = screenplayCancellation(await readScreenplayRun(project.projectRoot, document, blocks));
        if (previous) operationId = previous.operationId;
        const episodeSessions = (await readEpisodeExtractionStates(project.projectRoot, document))
          .filter(state => state.protocolVersion === 4 && state.status !== 'succeeded').map(state => ({ ...state.session, episodeIndex: state.episodeIndex }));
        let cancellation = await requestScreenplayCancel(
          project.projectRoot,
          document,
          blocks,
          operationId,
          { releaseRetiredLeases: false }
        );
        const interruptionFinal = !cancellationIsPending({ ...cancellation, episodeSessions });
        const interruptions = interruptionFinal
          ? cancellation.interruptions
          : await interruptProjectTurns(Object.freeze({
              projectId,
              episodeSessions,
              previousInterruptions: cancellation.interruptions,
              retiredCalls: cancellation.retiredCalls.map(({
                leaseToken: _leaseToken, ...call
              }) => structuredClone(call))
            }));
        if (!interruptionFinal) {
          const recorded = await recordScreenplayCancelInterruptions(
            project.projectRoot,
            document,
            blocks,
            {
              operationId,
              observedOperationRevision: cancellation.run.revision,
              interruptions
            }
          );
          cancellation = { ...cancellation, run: recorded.run, interruptions: recorded.interruptions };
        }
        const cancellationPending = cancellationIsPending({ ...cancellation, episodeSessions });
        if (!cancellationPending) {
          await discardCancelledAnalysisIfSettled({
            projectId, project, document
          });
        }
        return Object.freeze({
          run: cancellation.run,
          cancellationPending,
          interruptions: structuredClone(cancellation.interruptions)
        });
      });
    },

    async recover({ projectId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document, status }) => {
        const blocks = [];
        await recoverDeadScreenplayCalls(project.projectRoot, document, blocks);
        const recoveredStatus = await readPublicStatus({ project, document, status });
        return Object.freeze({
          status: recoveredStatus,
          dag: rebuildScreenplayPersistentDag(recoveredStatus)
        });
      });
    },

    async extractEpisode({ projectId, episodeIndex, operationId } = {}) {
      fail('SCREENPLAY_LEGACY_ANALYSIS_RETIRED', '旧单集提取入口已退役，请使用分类流水线调度；原结果保留可读。');
    },

    async recoverEpisode({ projectId, episodeIndex, operationId } = {}) {
      fail('SCREENPLAY_LEGACY_ANALYSIS_RETIRED', '旧单集主会话恢复执行已退役；分类流水线请使用项目继续/恢复，原结果保留可读。');
    },

    async resolveEpisodeFailure({ projectId, episodeIndex, operationId, disposition } = {}) {
      if (!episodeOperationIdIsValid(operationId)) {
        fail('INVALID_OPERATION_ID', 'operationId 格式无效');
      }
      if (!['cancel', 'retry'].includes(disposition)) {
        fail('INVALID_EPISODE_DISPOSITION', '剧集失败处置必须明确为继续重试或取消');
      }
      const result = await withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = [];
        await assertScreenplayRunWritable(project.projectRoot, document, blocks);
        return applyEpisodeDisposition({ projectRoot: project.projectRoot, document, episodeIndex, operationId, disposition });
      });
      return result;
    },

    async retryExtraction({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => requestEpisodeRetry({
        projectId, projectRoot: project.projectRoot, document, operationId
      }));
    },

    startReview: reviewController.startReview,
    applyReviewCommand: reviewController.applyReviewCommand,
    undoReview: reviewController.undoReview,
    sealReview: reviewController.sealReview,

    async generateWorldOverview({ projectId, operationId, generationTarget = null } = {}) {
      if (!generationTarget) {
        const project = await workspace.getProject(projectId);
        await assertLegacyProductionEntryAllowed(project.projectRoot);
      }
      await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
      const authorizeWait = await prepareCapacityWaitAuthorization(projectId);
      return withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'world', projectId, operationId, authorizeWait
      }, () => admittedStageController.runAdmittedWork({
        projectId, kind: 'world', key: 'world-overview', operationId
      }, async ({
        projectRoot, document, authorizeNewWork, authorizeCompletion, commit,
        recordInvocationIdentity
      }) => (
        generateWorldOverview({
            projectRoot,
            document,
            operationId,
            generationTarget,
            readWorldPrompt,
            worldTargetModel: typeof worldTargetModel === 'function' ? await worldTargetModel() : worldTargetModel,
            resolveWorldModelCapability,
            measureWorldInvocation,
            runWorldTurn: typeof runWorldTurn === 'function'
              ? (invocation) => {
                  const recordWorldIdentity = invocation.recordInvocationIdentity;
                  return runWorldTurn(Object.freeze({
                    ...invocation,
                    projectId,
                    recordInvocationIdentity: async (identity) => {
                      await recordInvocationIdentity({
                        threadId: identity.threadId,
                        turnId: identity.turnId
                      });
                      return recordWorldIdentity(identity);
                    }
                  }));
                }
              : runWorldTurn,
            reconcileWorldOperation,
            reconcileWorldTurn,
            authorizeNewWork,
            authorizeCompletion,
            commit,
            worldMaybeFault: worldMaybeFault ?? undefined
          })
      )));
    },

    async start({ projectId } = {}) {
      return withFrozenProjectSource(projectId, async (context) => {
        const status = await readPublicStatus(context);
        if (status.run.lifecycle !== 'completed') {
          await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
        }
        return status;
      });
    }
  });
};
