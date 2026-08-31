import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { extractEpisodeCandidates } from './screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResults } from './screenplay-pipeline/episode-candidate-store.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import {
  ensureMergeBlocks,
  mergeBlockStatus,
  readMergeBlocks
} from './screenplay-pipeline/first-merge-block-state.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import { readMergeAttemptStates } from './screenplay-pipeline/merge-block-attempt-state.mjs';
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
import { generateWorldOverview } from './screenplay-pipeline/world-overview-service.mjs';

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
  const withAgentPrompt = async (invocation, resource) => Object.freeze({
    ...invocation,
    prompt: await readScreenplayAgentPrompt({
      sharedAssetsRoot: workspace.sharedAssetsRoot,
      ...resource
    })
  });
  const promptedCategoryTurn = runCategoryTurn === null ? null : async (invocation) => (
    runCategoryTurn(await withAgentPrompt(invocation, {
      task: 'candidate',
      category: invocation.category
    }))
  );
  const promptedMergeTurn = runMergeTurn === null ? null : async (invocation, control) => (
    runMergeTurn(await withAgentPrompt(invocation, { task: 'merge' }), control)
  );
  const readWorldPrompt = () => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'world'
  });
  const activeExtractions = activeExtractionsFor(workspace);
  const runMergeBlock = createMergeBlockRunner({
    runMergeTurn: promptedMergeTurn,
    partitionMaybeFault
  });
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
      if (prepared.document.sourceFingerprint !== persisted.document.sourceFingerprint
        || prepared.document.normalizedByteLength !== persisted.document.normalizedByteLength
        || prepared.document.normalizedText !== persisted.document.normalizedText) {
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
          runCategoryTurn: promptedCategoryTurn,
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

    async generateWorldOverview({ projectId, operationId } = {}) {
      return withFrozenProjectSource(projectId, ({ project, document }) => generateWorldOverview({
        projectRoot: project.projectRoot,
        document,
        operationId,
        readWorldPrompt,
        worldTargetModel,
        resolveWorldModelCapability,
        measureWorldInvocation,
        runWorldTurn,
        reconcileWorldOperation,
        reconcileWorldTurn,
        worldMaybeFault: worldMaybeFault ?? undefined
      }));
    },

    async start({ projectId } = {}) {
      return withFrozenProjectSource(projectId, readPublicStatus);
    }
  });
};
