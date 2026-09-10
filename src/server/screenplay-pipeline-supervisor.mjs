import { createHash } from 'node:crypto';
import { recoverMatchingExecution } from './screenplay-pipeline/matching-recovery.mjs';
import { recoverNarrativeExecution } from './screenplay-pipeline/narrative-recovery.mjs';
import { cancellationIsPending, screenplayCancellation } from './screenplay-pipeline/cancellation-status.mjs';
import { readProductionPublicationStatus } from './production-publication-status.mjs';
import { assertLegacyProductionEntryAllowed } from './screenplay-pipeline/legacy-production-entry-guard.mjs';
import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { retryAssetImportance } from './asset-importance-service.mjs';
import { retiredScreenplayActionError } from './retired-screenplay-action.mjs';
import { readNarrativeCatalog } from './screenplay-pipeline/narrative-project.mjs';
import { join } from 'node:path';
import { executeParallelMerge, publishSeriesSeal, preflightSeriesSeal, refreshSeriesReviewSnapshot, withSeriesSeal } from './screenplay-pipeline/series-run.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import { createBlockedMergeRetry } from './screenplay-pipeline/merge-retry-request.mjs';
import { requestEpisodeRetry, applyEpisodeDisposition } from './screenplay-pipeline/episode-retry-request.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import { readMergeBlocks } from './screenplay-pipeline/first-merge-block-state.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import {
  assertPartitionChainForPlan,
  createMergeBlockRunner
} from './screenplay-pipeline/merge-block-runner.mjs';
import {
  readEpisodeExtractionStates
} from './screenplay-pipeline/episode-extraction-state.mjs';
import { prepareScreenplaySource } from './screenplay-pipeline/source-document.mjs';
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
  readProcessingSpeed = null,
  readRuntimeConfig = null,
  reconcileExcelCompletion = null,
  interruptProjectTurns = async () => [],
  runMergeTurn = null,
  reconcileMergeTurn = null,
  mergeMaybeFault = null,
  partitionMaybeFault = null,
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
    const tasks = await Promise.all(invocation.tasks.map(task => withAgentPrompt(task,
      { task: 'candidate', category: task.category })));
    const input = await withAgentPrompt({ ...invocation, tasks }, { task: 'episode_parent' });
    const result = await runEpisodeSession(input);
    return { ...result, results: result.results.map(response => ({ ...response,
      promptSha256: createHash('sha256').update(tasks.find(task => task.category === response.category).prompt, 'utf8').digest('hex') })) };
  };
  const promptedMergeTurn = runMergeTurn === null ? null : async (invocation, control) => {
    const runtimeConfig = readRuntimeConfig ? await readRuntimeConfig() : null;
    return executeParallelMerge({ workspace, project: await workspace.getProject(control.projectId),
      runtimeConfig, runEpisodeSession,
      maximumConcurrentTasks: runtimeConfig?.analysisConcurrency ?? (readProcessingSpeed === null ? 12 : await readProcessingSpeed()),
      invocation: await withAgentPrompt(invocation, { task: 'entity_visual_merge' }), control, runTurn: runMergeTurn });
  };
  const readWorldPrompt = () => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'world'
  });
  const activeExtractions = activeExtractionsFor(workspace);
  const applyProcessingSpeed = async (projectId, operationId) => {
    if (readProcessingSpeed === null) return;
    const limit = await readProcessingSpeed();
    const projects = projectId === null
      ? (await readScreenplaySchedulerStatus(workspace.workspaceRoot)).projects.map(project => project.projectId)
      : [projectId];
    for (const id of projects) await configureEpisodeTicketLimit(workspace.workspaceRoot, {
      projectId: id, limit,
      operationId: `speed-${createHash('sha256').update(JSON.stringify([operationId, id, limit])).digest('hex')}`
    });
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
  const {
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    readPublicStatus
  } = createScreenplayProjectSession({
    workspace,
    clock,
    extractDocxText,
    partitionMaybeFault
  });
  const runMergeBlock = createMergeBlockRunner({
    runMergeTurn: promptedMergeTurn,
    recoverMatchingTurn: async args => await recoverMatchingExecution({ ...args, reconcileTurn: reconcileMergeTurn })
      || await recoverNarrativeExecution({ ...args, reconcileTurn: reconcileMergeTurn }),
    partitionMaybeFault,
    ...(mergeMaybeFault ? { mergeMaybeFault } : {})
  });
  const {
    executeEpisode,
    merge,
    schedulerCoordinator
  } = createScreenplayAnalysisExecutionController({
    workspace,
    activeExtractions,
    trackAdmittedWork,
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    promptedEpisodeSession,
    runMergeBlock,
    partitionMaybeFault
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
    afterSeal: ({ project, document }) => publishSeriesSeal({ workspace, project, document })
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
      const project = await workspace.getProject(projectId);
      if ((await readNarrativeCatalog(project.projectRoot))?.engineRunId) {
        throw retiredScreenplayActionError();
      }
      return admittedStageController.runAdmittedWork({ projectId, operationId, kind: 'importance', key: 'narrative-retry' },
        async (controls) => retryAssetImportance({ project: await workspace.getProject(projectId), document: controls.document,
          sharedAssetsRoot: workspace.sharedAssetsRoot,
          runTurn: (input) => runMergeTurn(input, { projectId, operationId,
            assertCanStart: controls.authorizeNewWork, recordInvocationIdentity: controls.recordInvocationIdentity }),
          assertActive: controls.authorizeCompletion, commit: controls.commit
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
        const blocks = await readMergeBlocks(project.projectRoot, document);
        const runOverride = await pauseScreenplayRun(
          project.projectRoot, document, blocks, operationId
        );
        return Object.freeze({ run: runOverride });
      });
    },

    async continue({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        const runOverride = await continueScreenplayRun(
          project.projectRoot, document, blocks, operationId
        );
        return Object.freeze({ run: runOverride });
      });
    },

    retryBlockedMerge: createBlockedMergeRetry({ withFrozenProjectSource }),

    async cancel({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        const previous = screenplayCancellation(await readScreenplayRun(project.projectRoot, document, blocks));
        if (previous) operationId = previous.operationId;
        const episodeSessions = (await readEpisodeExtractionStates(project.projectRoot, document))
          .filter(state => state.protocolVersion === 4 && state.status !== 'succeeded').map(state => state.session);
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
        return Object.freeze({
          run: cancellation.run,
          cancellationPending: cancellationIsPending({ ...cancellation, episodeSessions }),
          interruptions: structuredClone(cancellation.interruptions)
        });
      });
    },

    async recover({ projectId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document, status }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        await recoverDeadScreenplayCalls(project.projectRoot, document, blocks);
        const recoveredStatus = await readPublicStatus({ project, document, status });
        return Object.freeze({
          status: recoveredStatus,
          dag: rebuildScreenplayPersistentDag(recoveredStatus)
        });
      });
    },

    async extractEpisode({ projectId, episodeIndex, operationId } = {}) {
      await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
      await applyProcessingSpeed(projectId, operationId);
      const authorizeWait = await prepareCapacityWaitAuthorization(projectId);
      return withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'episode', projectId, operationId, authorizeWait
      }, async () => {
        const result = await executeEpisode({ projectId, episodeIndex, operationId });
        await schedulerCoordinator.syncMergeReadiness(projectId);
        return result;
      });
    },

    async recoverEpisode({ projectId, episodeIndex, operationId } = {}) {
      await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
      await applyProcessingSpeed(projectId, operationId);
      const authorizeWait = await prepareCapacityWaitAuthorization(projectId);
      return withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'episode', projectId, operationId, authorizeWait
      }, async () => {
        const result = await executeEpisode({
          projectId, episodeIndex, operationId, recoverOnly: true
        });
        await schedulerCoordinator.syncMergeReadiness(projectId);
        return result;
      });
    },

    async resolveEpisodeFailure({ projectId, episodeIndex, operationId, disposition } = {}) {
      if (!episodeOperationIdIsValid(operationId)) {
        fail('INVALID_OPERATION_ID', 'operationId 格式无效');
      }
      if (!['cancel', 'retry'].includes(disposition)) {
        fail('INVALID_EPISODE_DISPOSITION', '剧集失败处置必须明确为继续重试或取消');
      }
      const result = await withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        await assertScreenplayRunWritable(project.projectRoot, document, blocks);
        return applyEpisodeDisposition({ projectRoot: project.projectRoot, document, episodeIndex, operationId, disposition });
      });
      await schedulerCoordinator.syncMergeReadiness(projectId);
      return result;
    },

    async retryExtraction({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => requestEpisodeRetry({
        projectId, projectRoot: project.projectRoot, document, operationId
      }));
    },

    async mergeFirstBlock({
      projectId, operationId, expectedPredecessor, expectedRunFence
    } = {}) {
      return merge({
        projectId,
        blockId: 'block-001',
        operationId,
        expectedPredecessor,
        expectedRunFence
      });
    },

    merge,

    async getPartition({ projectId, partitionRevision } = {}) {
      const project = await workspace.getProject(projectId);
      const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
      const blocks = await readMergeBlocks(project.projectRoot, persisted.document);
      if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
      const store = new MergePartitionStore(project.projectRoot);
      await store.readRevision(partitionRevision);
      const chain = await store.readCommittedChain();
      assertPartitionChainForPlan(chain, blocks, persisted.document);
      const partition = chain.find(({ revisionId }) => revisionId === partitionRevision);
      if (!partition) fail('MERGE_PARTITION_NOT_FOUND', 'partition revision 不存在于当前提交链');
      return partition;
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
