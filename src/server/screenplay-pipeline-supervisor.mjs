import { ACTOR_CANDIDATE_PROMPT } from './screenplay-pipeline/actor-classification.mjs';
import { readProductionPublicationStatus } from './production-publication-status.mjs';
import { assertLegacyProductionEntryAllowed } from './screenplay-pipeline/legacy-production-entry-guard.mjs';
import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { retryAssetImportance } from './asset-importance-service.mjs';
import { retryEngineImportance } from './engine-importance-retry.mjs';
import { readNarrativeCatalog } from './screenplay-pipeline/narrative-project.mjs';
import { join } from 'node:path';
import { executeParallelMerge, publishSeriesSeal, preflightSeriesSeal, refreshSeriesReviewSnapshot, withSeriesSeal } from './screenplay-pipeline/series-run.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import { readMergeBlocks } from './screenplay-pipeline/first-merge-block-state.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import {
  assertPartitionChainForPlan,
  createMergeBlockRunner
} from './screenplay-pipeline/merge-block-runner.mjs';
import {
  readEpisodeExtractionState,
  transitionEpisodeDisposition,
  withEpisodeExtractionClaim,
  writeEpisodeExtractionState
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
  requestScreenplayCancel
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
  mergeProtocolVersion = 2,
  clock = () => new Date(),
  extractDocxText = extractScreenplayDocxText,
  runEpisodeSession = null,
  runCategoryTurn = null,
  reconcileCategoryTurn = null,
  reconcileExcelCompletion = null,
  interruptProjectTurns = async () => [],
  runMergeTurn = null,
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
    }) + (resource.task === 'candidate' && invocation.outputSchema?.properties?.entities
      && invocation.outputSchema?.properties?.narrativeEvents
      ? '\n同时返回 narrativeEvents：记录改变行动、目标、信息或关系的剧情事件，包括铺垫、揭露、转折、结果和情感关键点。summary 简述事件，participants 的 entityIndex 引用本次 entities 的 1-based 位置并说明作用，evidence 逐字引用原文并标 sceneIndex。没有新增资产的后果事件仍记录，participants 可以为空。保留有明确剧情作用的普通对象供剧情重要性评估。每条事件必须有准确原文；事件依据不限于外观信息。' : '')
      + (resource.task === 'candidate' && invocation.outputSchema?.properties?.entities
        && invocation.schemaId?.endsWith('/v8')
        ? '\n本次仅提取资产，不承担剧情事件提取或全季重要性评估。visualForms.occurrenceFacts 逐次记录该视觉在本集实际出场的连续原文及场次，重复出场也必须保留；evidence 另存少量身份与视觉关键证据。普通对象不能仅因本集尚未显示重要性就排除，保留明确可见且有独立指称或实际行动作用的候选，制作资格在后续判断。' : '')
      + (resource.task === 'candidate' && invocation.outputSchema?.properties?.entities
        && ['characters', 'extras'].includes(invocation.category)
        ? `\n${ACTOR_CANDIDATE_PROMPT}` : '')
  });
  const promptedCategoryTurn = runCategoryTurn === null ? null : async (invocation) => (
    runCategoryTurn(await withAgentPrompt(invocation, {
      task: 'candidate',
      category: invocation.category
    }))
  );
  const promptedEpisodeSession = runEpisodeSession === null ? null : async (invocation) => (
    runEpisodeSession(Object.freeze({
      ...invocation,
      runCategoryTurns: (sessionRunCategoryTurn) => invocation.runCategoryTurns(
        async (categoryInvocation) => sessionRunCategoryTurn(await withAgentPrompt(
          categoryInvocation,
          { task: 'candidate', category: categoryInvocation.category }
        ))
      )
    }))
  );
  const promptedMergeTurn = runMergeTurn === null ? null : async (invocation, control) => {
    if (invocation.rules.version === 'screenplay-parallel-entity-visual-v2') {
      return executeParallelMerge({ workspace, project: await workspace.getProject(control.projectId),
        invocation: await withAgentPrompt(invocation, { task: 'entity_visual_merge' }), control, runTurn: runMergeTurn });
    }
    return runMergeTurn(await withAgentPrompt(invocation, { task: 'merge' }), control);
  };
  const readWorldPrompt = () => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'world'
  });
  const activeExtractions = activeExtractionsFor(workspace);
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
    mergeProtocolVersion,
    clock,
    extractDocxText,
    partitionMaybeFault
  });
  const runMergeBlock = createMergeBlockRunner({
    runMergeTurn: promptedMergeTurn,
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
    promptedCategoryTurn,
    reconcileCategoryTurn,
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
        return trackAdmittedWork(projectId, workspace.startScreenplayRun(projectId, () => retryEngineImportance({
          project, softwareScriptsRoot: join(workspace.engineRoot, 'scripts'),
          runTurn: (input) => runMergeTurn(input, { projectId, operationId })
        })));
      }
      return admittedStageController.runAdmittedWork({ projectId, operationId, kind: 'importance', key: 'narrative-retry' },
        async (controls) => retryAssetImportance({ project: await workspace.getProject(projectId), document: controls.document,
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
      return Object.freeze({ ...status, schedulerActive: scheduler.active, productionPublication });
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

    async cancel({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        let cancellation = await requestScreenplayCancel(
          project.projectRoot,
          document,
          blocks,
          operationId,
          { releaseRetiredLeases: false }
        );
        const interruptionFinal = cancellation.interruptions.length > 0
          && cancellation.interruptions.every(({ status }) => (
            ['terminal_reconciled', 'interrupt_requested_before_identity'].includes(status)
          ));
        const interruptions = interruptionFinal
          ? cancellation.interruptions
          : await interruptProjectTurns(Object.freeze({
              projectId,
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
      if (!['cancel', 'continue_with_successful_episodes'].includes(disposition)) {
        fail('INVALID_EPISODE_DISPOSITION', '剧集失败处置必须明确为取消或只使用成功剧集继续');
      }
      const result = await withFrozenProjectSource(projectId, async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        await assertScreenplayRunWritable(project.projectRoot, document, blocks);
        return withEpisodeExtractionClaim(
          project.projectRoot,
          episodeIndex,
          operationId,
          async () => {
            const state = await readEpisodeExtractionState(project.projectRoot, episodeIndex, document);
            if (!state) fail('EPISODE_FAILURE_NOT_FOUND', '该剧集没有可处置的失败状态');
            const resolved = transitionEpisodeDisposition(state, { operationId, disposition });
            return writeEpisodeExtractionState(project.projectRoot, resolved, document);
          }
        );
      });
      await schedulerCoordinator.syncMergeReadiness(projectId);
      return result;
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
      }, ({
        projectRoot, document, authorizeNewWork, authorizeCompletion, commit,
        recordInvocationIdentity
      }) => (
        generateWorldOverview({
            projectRoot,
            document,
            operationId,
            generationTarget,
            readWorldPrompt,
            worldTargetModel,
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
