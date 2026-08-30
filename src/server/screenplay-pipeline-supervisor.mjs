import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { extractEpisodeCandidates } from './screenplay-pipeline/episode-candidate-extraction.mjs';
import {
  readEpisodeCandidateResult,
  readEpisodeCandidateResults
} from './screenplay-pipeline/episode-candidate-store.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import {
  ensureMergeBlocks,
  mergeBlockStatus,
  readMergeBlocks
} from './screenplay-pipeline/first-merge-block-state.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import {
  readMergeAttemptState,
  readMergeAttemptStates
} from './screenplay-pipeline/merge-block-attempt-state.mjs';
import {
  assertPartitionChainForPlan,
  createMergeBlockRunner
} from './screenplay-pipeline/merge-block-runner.mjs';
import {
  readEpisodeExtractionState,
  readEpisodeExtractionStates,
  transitionEpisodeDisposition,
  withEpisodeExtractionClaim,
  writeEpisodeExtractionState
} from './screenplay-pipeline/episode-extraction-state.mjs';
import { prepareScreenplaySource } from './screenplay-pipeline/source-document.mjs';
import {
  readScreenplayPipelineState,
  writeScreenplayPipelineState
} from './screenplay-pipeline/state-store.mjs';
import {
  applyIdentityReviewCommand,
  sealIdentityReview,
  startIdentityReview,
  undoIdentityReview
} from './screenplay-pipeline/identity-review-service.mjs';
import {
  admitScreenplaySchedulerProject,
  beginScreenplaySchedulerOperation,
  clearMergeBlockReady,
  completeScreenplaySchedulerOperation,
  configureEpisodeTicketLimit,
  GLOBAL_EPISODE_TICKET_LIMIT,
  GLOBAL_MERGE_TICKET_LIMIT,
  markMergeBlockReady,
  recordEpisodeTicketGrant,
  readScreenplaySchedulerState,
  readScreenplaySchedulerStatus,
  withScreenplaySchedulerOwner
} from './screenplay-pipeline/scheduler-state.mjs';

export { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

const ACTIVE_EXTRACTIONS_BY_WORKSPACE = new WeakMap();
const activeExtractionsFor = (workspace) => {
  let active = ACTIVE_EXTRACTIONS_BY_WORKSPACE.get(workspace);
  if (!active) {
    active = new Map();
    ACTIVE_EXTRACTIONS_BY_WORKSPACE.set(workspace, active);
  }
  return active;
};

export const createScreenplayPipelineSupervisor = ({
  workspace,
  clock = () => new Date(),
  extractDocxText = extractScreenplayDocxText,
  runCategoryTurn = null,
  reconcileCategoryTurn = null,
  runMergeTurn = null,
  partitionMaybeFault = null,
  reviewMaybeFault = null,
  sealMaybeFault = null
} = {}) => {
  if (!workspace || typeof workspace.createProjectFromScreenplay !== 'function'
    || typeof workspace.getProject !== 'function'
    || typeof workspace.startScreenplayRun !== 'function') {
    throw new TypeError('workspace must provide project creation, lookup, and run start');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (typeof extractDocxText !== 'function') throw new TypeError('extractDocxText must be a function');
  const activeExtractions = activeExtractionsFor(workspace);
  const runMergeBlock = createMergeBlockRunner({ runMergeTurn, partitionMaybeFault });
  const withFrozenProjectSource = (
    projectId,
    operation = ({ status }) => status
  ) => workspace.startScreenplayRun(projectId, async (project) => {
    const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
    const sources = [];
    for (const manifestEntry of persisted.document.sourceManifest) {
      const sourcePath = join(project.screenplayRoot, manifestEntry.name);
      const info = await lstat(sourcePath).catch((error) => {
        fail('SCREENPLAY_SOURCE_CHANGED', '剧本来源已缺失；请新建项目导入换稿', error);
      });
      if (!info.isFile() || info.isSymbolicLink()) {
        fail('SCREENPLAY_SOURCE_CHANGED', '剧本来源不再是安全普通文件；请新建项目导入换稿');
      }
      sources.push({ filename: manifestEntry.name, buffer: await readFile(sourcePath) });
    }
    let prepared;
    try {
      prepared = await prepareScreenplaySource({
        projectId,
        sources,
        extractDocxText,
        createdAt: persisted.document.createdAt
      });
    } catch (error) {
      if (persisted.document.phase === 'frozen') {
        fail('SCREENPLAY_SOURCE_CHANGED', '检测到剧本来源换稿；请新建项目，不能继续写入旧项目', error);
      }
      throw error;
    }
    let document;
    let status;
    if (persisted.document.phase === 'frozen') {
      if (prepared.document.sourceFingerprint !== persisted.document.sourceFingerprint) {
        fail('SCREENPLAY_SOURCE_CHANGED', '检测到剧本内容换稿；请新建项目，不能继续写入旧项目');
      }
      document = persisted.document;
      status = persisted.status;
    } else {
      const frozenAt = clock().toISOString();
      document = Object.freeze({
        ...prepared.document,
        phase: 'frozen',
        sourceFrozenAt: frozenAt,
        createdAt: persisted.document.createdAt,
        updatedAt: frozenAt
      });
      status = await writeScreenplayPipelineState(project.projectRoot, document);
    }
    const mergeBlocks = await ensureMergeBlocks(project.projectRoot, document);
    return {
      project,
      document,
      status: Object.freeze({
        ...status,
        mergeBlocks: mergeBlocks.map((block) => mergeBlockStatus(block))
      })
    };
  }).then(operation);
  const executeEpisode = async ({ projectId, episodeIndex, operationId, recoverOnly = false }) => {
    const claimKey = `${projectId}\0${episodeIndex}`;
    const active = activeExtractions.get(claimKey);
    if (active) {
      if (active.operationId === operationId) return active.promise;
      fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同 operation 的候选提取');
    }
    const promise = withFrozenProjectSource(
      projectId,
      ({ project, document }) => withEpisodeExtractionClaim(
        project.projectRoot,
        episodeIndex,
        operationId,
        () => extractEpisodeCandidates({
          projectRoot: project.projectRoot,
          document,
          episodeIndex,
          operationId,
          runCategoryTurn,
          reconcileCategoryTurn,
          recoverOnly
        })
      )
    );
    activeExtractions.set(claimKey, { operationId, promise });
    try {
      return await promise;
    } finally {
      if (activeExtractions.get(claimKey)?.promise === promise) activeExtractions.delete(claimKey);
    }
  };
  const readPublicStatus = async ({ project, document, status }) => {
    const [extractions, episodeExtractions, mergeBlocks] = await Promise.all([
      readEpisodeCandidateResults(project.projectRoot, document),
      readEpisodeExtractionStates(project.projectRoot, document),
      document.phase === 'frozen'
        ? readMergeBlocks(project.projectRoot, document)
        : null
    ]);
    const partitions = mergeBlocks === null
      ? []
      : await new MergePartitionStore(project.projectRoot, {
          maybeFault: partitionMaybeFault ?? undefined
        }).readCommittedChain();
    if (mergeBlocks !== null) assertPartitionChainForPlan(partitions, mergeBlocks, document);
    const partitionByBlock = new Map(partitions.map((partition) => [partition.blockId, partition]));
    const mergeAttemptStates = mergeBlocks === null
      ? []
      : await readMergeAttemptStates(project.projectRoot, mergeBlocks);
    return Object.freeze({
      ...status,
      ...(extractions.length > 0 ? { extractions } : {}),
      ...(episodeExtractions.length > 0 ? { episodeExtractions } : {}),
      ...(mergeBlocks === null ? {} : {
        mergeBlocks: mergeBlocks.map((mergeBlock, index) => mergeBlockStatus(mergeBlock, {
          episodeStates: episodeExtractions,
          candidateResults: extractions,
          partition: partitionByBlock.get(mergeBlock.blockId) ?? null,
          predecessorBlockId: index === 0 ? null : mergeBlocks[index - 1].blockId,
          predecessorPartition: index > 0
            ? partitionByBlock.get(mergeBlocks[index - 1].blockId) ?? null
            : null,
          attemptState: mergeAttemptStates[index]
        }))
      })
    });
  };
  const openScheduledProject = async (projectId) => {
    let releaseSession;
    let resolveContext;
    let rejectContext;
    const holdSession = new Promise((resolve) => { releaseSession = resolve; });
    const contextPromise = new Promise((resolve, reject) => {
      resolveContext = resolve;
      rejectContext = reject;
    });
    const execution = withFrozenProjectSource(projectId, async (context) => {
      resolveContext(context);
      await holdSession;
    });
    execution.catch(rejectContext);
    const context = await contextPromise;
    return Object.freeze({
      context,
      activeEpisodes: new Set(),
      async close() {
        releaseSession();
        await execution;
      }
    });
  };
  const scheduledEpisodeOperationId = (document, episodeIndex) => (
    `scheduler-${document.sourceFingerprint.slice(0, 16)}-episode-${episodeIndex}`
  );
  const readMergeSchedulingSnapshot = async (session) => {
    const { project, document } = session.context;
    const blocks = await readMergeBlocks(project.projectRoot, document);
    if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
    const store = new MergePartitionStore(project.projectRoot, {
      maybeFault: partitionMaybeFault ?? undefined
    });
    const chain = await store.readCommittedChain();
    assertPartitionChainForPlan(chain, blocks, document);
    if (chain.length === blocks.length) return null;
    const blockIndex = chain.length;
    const block = blocks[blockIndex];
    if (block.members.some((episodeIndex) => session.activeEpisodes.has(episodeIndex))) {
      return Object.freeze({ deferred: true });
    }
    const episodeStates = [];
    const candidateResults = [];
    for (const episodeIndex of block.members) {
      const state = await readEpisodeExtractionState(project.projectRoot, episodeIndex, document);
      if (state !== null) episodeStates.push(state);
      const candidates = await readEpisodeCandidateResult(
        project.projectRoot,
        episodeIndex,
        document
      );
      if (candidates !== null) candidateResults.push(candidates);
    }
    return mergeBlockStatus(block, {
      episodeStates,
      candidateResults,
      predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId,
      predecessorPartition: blockIndex === 0 ? null : chain[blockIndex - 1],
      attemptState: await readMergeAttemptState(project.projectRoot, block.blockId)
    });
  };
  const runEpisodeSchedule = async (schedulerState, sessions, onTicketSettled = () => {}) => {
    const projects = [];
    for (const schedulerProject of schedulerState.projects) {
      const session = sessions.get(schedulerProject.projectId);
      const states = await readEpisodeExtractionStates(
        session.context.project.projectRoot,
        session.context.document
      );
      const stateByEpisode = new Map(states.map((state) => [state.episodeIndex, state]));
      const pending = session.context.document.episodes.flatMap(({ episodeIndex }) => {
        const state = stateByEpisode.get(episodeIndex) ?? null;
        return state === null || ['running', 'reconciling_outcome'].includes(state.status)
          ? [{ episodeIndex, state }]
          : [];
      });
      projects.push({ ...schedulerProject, session, pending, active: 0 });
    }
    const active = new Set();
    let maximumActiveEpisodes = 0;
    const launch = (project, ticket) => {
      project.active += 1;
      project.session.activeEpisodes.add(ticket.episodeIndex);
      const operationId = ticket.state?.operationId
        ?? scheduledEpisodeOperationId(project.session.context.document, ticket.episodeIndex);
      const promise = withEpisodeExtractionClaim(
        project.session.context.project.projectRoot,
        ticket.episodeIndex,
        operationId,
        () => extractEpisodeCandidates({
          projectRoot: project.session.context.project.projectRoot,
          document: project.session.context.document,
          episodeIndex: ticket.episodeIndex,
          operationId,
          runCategoryTurn,
          reconcileCategoryTurn,
          recoverOnly: ticket.state !== null
        })
      ).finally(() => {
        project.active -= 1;
        project.session.activeEpisodes.delete(ticket.episodeIndex);
        active.delete(promise);
        onTicketSettled();
      });
      active.add(promise);
      maximumActiveEpisodes = Math.max(maximumActiveEpisodes, active.size);
    };
    while (projects.some(({ pending }) => pending.length > 0) || active.size > 0) {
      while (active.size < GLOBAL_EPISODE_TICKET_LIMIT) {
        const eligible = projects.filter((project) => (
          project.pending.length > 0 && project.active < project.episodeTicketLimit
        )).sort((left, right) => (
          left.episodeLastGrantedSequence - right.episodeLastGrantedSequence
          || left.admissionSequence - right.admissionSequence
          || left.projectId.localeCompare(right.projectId)
        ));
        const project = eligible[0];
        if (!project) break;
        const grant = await recordEpisodeTicketGrant(workspace.workspaceRoot, project.projectId);
        project.episodeLastGrantedSequence = grant.sequence;
        launch(project, project.pending.shift());
      }
      if (active.size > 0) await Promise.race(active);
    }
    return Object.freeze({ maximumActiveEpisodes });
  };
  const runMergeSchedule = async (
    schedulerState,
    sessions,
    { episodeChanges, episodesFinished, initialStatuses }
  ) => {
    const projects = schedulerState.projects.map((schedulerProject) => ({
      ...schedulerProject,
      session: sessions.get(schedulerProject.projectId),
      ready: null,
      active: false
    }));
    const refresh = async (project, suppliedStatus = null) => {
      const snapshot = suppliedStatus ?? await readMergeSchedulingSnapshot(project.session);
      if (snapshot?.deferred === true) {
        project.ready = null;
        return;
      }
      const ready = snapshot !== null
        && ['ready', 'waiting_noop_checkpoint'].includes(snapshot.status)
        ? snapshot
        : null;
      if (ready === null) {
        if (project.mergeReady !== null) {
          await clearMergeBlockReady(
            workspace.workspaceRoot,
            project.projectId,
            project.mergeReady.blockId
          );
          project.mergeReady = null;
        }
        project.ready = null;
        return;
      }
      if (project.mergeReady !== null && project.mergeReady.blockId !== ready.blockId) {
        await clearMergeBlockReady(
          workspace.workspaceRoot,
          project.projectId,
          project.mergeReady.blockId
        );
        project.mergeReady = null;
      }
      project.mergeReady ??= await markMergeBlockReady(
        workspace.workspaceRoot,
        project.projectId,
        ready.blockId
      );
      project.ready = ready;
    };
    let observedEpisodeVersion = episodeChanges.version();
    for (const project of projects) await refresh(
      project,
      initialStatuses.get(project.projectId)
    );
    const active = new Set();
    let maximumActiveMerges = 0;
    const launch = (project) => {
      const ready = project.ready;
      project.active = true;
      project.ready = null;
      const promise = runMergeBlock({
        projectRoot: project.session.context.project.projectRoot,
        document: project.session.context.document,
        blockId: ready.blockId,
        operationId: `scheduler-${ready.runFence.runId}-${ready.blockId}`,
        expectedPredecessor: ready.predecessor,
        expectedRunFence: ready.runFence
      }).then(async () => {
        await clearMergeBlockReady(workspace.workspaceRoot, project.projectId, ready.blockId);
        project.mergeReady = null;
      }).finally(() => {
        project.active = false;
        active.delete(promise);
      });
      active.add(promise);
      maximumActiveMerges = Math.max(maximumActiveMerges, active.size);
    };
    while (true) {
      while (active.size < GLOBAL_MERGE_TICKET_LIMIT) {
        const project = projects.filter((entry) => entry.ready !== null && !entry.active)
          .sort((left, right) => (
            left.mergeReady.readySequence - right.mergeReady.readySequence
            || left.admissionSequence - right.admissionSequence
            || left.projectId.localeCompare(right.projectId)
          ))[0];
        if (!project) break;
        launch(project);
      }
      if (active.size === 0 && episodesFinished()) {
        for (const project of projects) await refresh(project);
        if (projects.every(({ ready }) => ready === null)) break;
        continue;
      }
      if (active.size === 0) {
        await episodeChanges.wait(observedEpisodeVersion);
      } else {
        await Promise.race([...active, episodeChanges.wait(observedEpisodeVersion)]);
      }
      const changedEpisodeVersion = episodeChanges.version();
      if (changedEpisodeVersion > observedEpisodeVersion || episodesFinished()) {
        observedEpisodeVersion = changedEpisodeVersion;
        for (const project of projects.filter(({ active: isActive }) => !isActive)) {
          await refresh(project);
        }
      }
    }
    return Object.freeze({ maximumActiveMerges });
  };
  const merge = async ({
    projectId, blockId = 'block-001', operationId, expectedPredecessor, expectedRunFence
  } = {}) => withFrozenProjectSource(projectId, async ({ project, document }) => {
    return runMergeBlock({
      projectRoot: project.projectRoot,
      document,
      blockId,
      operationId,
      expectedPredecessor,
      expectedRunFence
    });
  });
  return Object.freeze({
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
      return readPublicStatus({
        project,
        document: persisted.document,
        status: persisted.status
      });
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

    async runScheduler({ operationId } = {}) {
      return withScreenplaySchedulerOwner(workspace.workspaceRoot, operationId, async () => {
        const schedulerOperation = await beginScreenplaySchedulerOperation(
          workspace.workspaceRoot,
          operationId
        );
        if (schedulerOperation.replayed) return schedulerOperation.result;
        const schedulerState = await readScreenplaySchedulerState(workspace.workspaceRoot);
        const sessions = new Map();
        try {
          for (const project of schedulerState.projects) {
            sessions.set(project.projectId, await openScheduledProject(project.projectId));
          }
          let episodeVersion = 0;
          const episodeWaiters = new Set();
          const episodeChanges = Object.freeze({
            version: () => episodeVersion,
            signal() {
              episodeVersion += 1;
              for (const resolve of episodeWaiters) resolve();
              episodeWaiters.clear();
            },
            wait(afterVersion) {
              if (episodeVersion > afterVersion) return Promise.resolve();
              return new Promise((resolve) => { episodeWaiters.add(resolve); });
            }
          });
          const initialStatuses = new Map();
          for (const [projectId, session] of sessions) {
            initialStatuses.set(projectId, await readMergeSchedulingSnapshot(session));
          }
          let episodeFinished = false;
          const episodePromise = runEpisodeSchedule(
            schedulerState,
            sessions,
            () => episodeChanges.signal()
          ).finally(() => {
            episodeFinished = true;
            episodeChanges.signal();
          });
          const mergePromise = runMergeSchedule(schedulerState, sessions, {
            episodeChanges,
            episodesFinished: () => episodeFinished,
            initialStatuses
          });
          const [episode, mergeResult] = await Promise.all([episodePromise, mergePromise]);
          const result = Object.freeze({
            operationId,
            maximumActiveEpisodes: episode.maximumActiveEpisodes,
            maximumActiveMerges: mergeResult.maximumActiveMerges
          });
          return completeScreenplaySchedulerOperation(
            workspace.workspaceRoot,
            operationId,
            result
          );
        } finally {
          await Promise.all([...sessions.values()].map((session) => session.close()));
        }
      });
    },

    async extractEpisode({ projectId, episodeIndex, operationId } = {}) {
      return executeEpisode({ projectId, episodeIndex, operationId });
    },

    async recoverEpisode({ projectId, episodeIndex, operationId } = {}) {
      return executeEpisode({ projectId, episodeIndex, operationId, recoverOnly: true });
    },

    async resolveEpisodeFailure({ projectId, episodeIndex, operationId, disposition } = {}) {
      if (!episodeOperationIdIsValid(operationId)) {
        fail('INVALID_OPERATION_ID', 'operationId 格式无效');
      }
      if (!['cancel', 'continue_with_successful_episodes'].includes(disposition)) {
        fail('INVALID_EPISODE_DISPOSITION', '剧集失败处置必须明确为取消或只使用成功剧集继续');
      }
      return withFrozenProjectSource(projectId, async ({ project, document }) => withEpisodeExtractionClaim(
        project.projectRoot,
        episodeIndex,
        operationId,
        async () => {
          const state = await readEpisodeExtractionState(project.projectRoot, episodeIndex, document);
          if (!state) fail('EPISODE_FAILURE_NOT_FOUND', '该剧集没有可处置的失败状态');
          const resolved = transitionEpisodeDisposition(state, { operationId, disposition });
          return writeEpisodeExtractionState(project.projectRoot, resolved, document);
        }
      ));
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

    async startReview({ projectId } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => startIdentityReview({
        projectRoot: project.projectRoot,
        document,
        maybeFault: reviewMaybeFault ?? undefined
      }));
    },

    async applyReviewCommand({ projectId, sourceRevision, operationId, command } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => applyIdentityReviewCommand({
        projectRoot: project.projectRoot,
        document,
        sourceRevision,
        operationId,
        command,
        maybeFault: reviewMaybeFault ?? undefined
      }));
    },

    async undoReview({ projectId, sourceRevision, operationId } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => undoIdentityReview({
        projectRoot: project.projectRoot,
        document,
        sourceRevision,
        operationId,
        maybeFault: reviewMaybeFault ?? undefined
      }));
    },

    async sealReview(request = {}) {
      const allowed = ['operationId', 'projectId', 'sourceRevision'];
      if (!request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).sort().join('\0') !== allowed.sort().join('\0')) {
        fail('IDENTITY_SEAL_ID_AUTHORITY_VIOLATION', '正式 ID 只能由宿主在 seal commit 边界分配');
      }
      const { projectId, sourceRevision, operationId } = request;
      return withFrozenProjectSource(projectId, ({ project, document }) => sealIdentityReview({
        projectRoot: project.projectRoot,
        document,
        sourceRevision,
        operationId,
        reviewMaybeFault: reviewMaybeFault ?? undefined,
        sealMaybeFault: sealMaybeFault ?? undefined
      }));
    },

    async start({ projectId } = {}) {
      return withFrozenProjectSource(projectId, async (context) => {
        await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
        return readPublicStatus(context);
      });
    }
  });
};
