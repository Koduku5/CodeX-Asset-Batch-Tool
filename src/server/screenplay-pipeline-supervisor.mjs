import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { extractEpisodeCandidates } from './screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResults } from './screenplay-pipeline/episode-candidate-store.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import {
  ensureFirstMergeBlock,
  firstMergeBlockStatus,
  readFirstMergeBlock
} from './screenplay-pipeline/first-merge-block-state.mjs';
import { prepareFirstMergeInvocation } from './screenplay-pipeline/first-merge-invocation.mjs';
import { reduceFirstMergeOperations } from './screenplay-pipeline/first-merge-reducer.mjs';
import {
  assertAgentMergeInvocationIntact,
  createAgentMergeInvocation,
  sameJson
} from './screenplay-pipeline/first-merge-contracts.mjs';
import { FirstMergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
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
  partitionMaybeFault = null
} = {}) => {
  if (!workspace || typeof workspace.createProjectFromScreenplay !== 'function'
    || typeof workspace.getProject !== 'function'
    || typeof workspace.startScreenplayRun !== 'function') {
    throw new TypeError('workspace must provide project creation, lookup, and run start');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (typeof extractDocxText !== 'function') throw new TypeError('extractDocxText must be a function');
  const activeExtractions = activeExtractionsFor(workspace);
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
    const mergeBlock = await ensureFirstMergeBlock(project.projectRoot, document);
    return operation({
      project,
      document,
      status: Object.freeze({ ...status, mergeBlocks: [firstMergeBlockStatus(mergeBlock)] })
    });
  });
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
    const [extractions, episodeExtractions, mergeBlock] = await Promise.all([
      readEpisodeCandidateResults(project.projectRoot, document),
      readEpisodeExtractionStates(project.projectRoot, document),
      document.phase === 'frozen'
        ? readFirstMergeBlock(project.projectRoot, document)
        : null
    ]);
    const partition = mergeBlock === null
      ? null
      : await new FirstMergePartitionStore(project.projectRoot, {
          maybeFault: partitionMaybeFault ?? undefined
        }).readCurrent();
    return Object.freeze({
      ...status,
      ...(extractions.length > 0 ? { extractions } : {}),
      ...(episodeExtractions.length > 0 ? { episodeExtractions } : {}),
      ...(mergeBlock === null ? {} : {
        mergeBlocks: [firstMergeBlockStatus(mergeBlock, {
          episodeStates: episodeExtractions,
          candidateResults: extractions,
          partition
        })]
      })
    });
  };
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
      return withFrozenProjectSource(projectId, async ({ project, document }) => {
        const [block, episodeStates, candidateResults] = await Promise.all([
          readFirstMergeBlock(project.projectRoot, document),
          readEpisodeExtractionStates(project.projectRoot, document),
          readEpisodeCandidateResults(project.projectRoot, document)
        ]);
        if (block === null) fail('MERGE_BLOCK_NOT_FROZEN', '首个归并块尚未冻结');
        const prepared = prepareFirstMergeInvocation({
          block,
          document,
          episodeStates,
          candidateResults,
          operationId,
          expectedPredecessor,
          expectedRunFence
        });
        const store = new FirstMergePartitionStore(project.projectRoot, {
          maybeFault: partitionMaybeFault ?? undefined
        });
        const replayed = await store.findOperation(operationId, prepared.invocation);
        if (replayed !== null) return firstMergeBlockStatus(block, { partition: replayed });
        if (typeof runMergeTurn !== 'function') {
          throw new TypeError('runMergeTurn must be configured before first-block merge');
        }
        const agentInvocation = createAgentMergeInvocation(
          prepared.invocation,
          prepared.candidates
        );
        const response = await runMergeTurn(agentInvocation);
        assertAgentMergeInvocationIntact(
          agentInvocation,
          prepared.invocation,
          prepared.candidates
        );
        const reduced = reduceFirstMergeOperations({
          response,
          invocation: prepared.invocation,
          candidates: prepared.candidates
        });
        const partition = await store.publish({
          invocation: prepared.invocation,
          operationId,
          operationHash: reduced.operationHash,
          groups: reduced.groups
        });
        return firstMergeBlockStatus(block, { partition });
      });
    },

    async getPartition({ projectId, partitionRevision } = {}) {
      const project = await workspace.getProject(projectId);
      const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
      const [block, partition] = await Promise.all([
        readFirstMergeBlock(project.projectRoot, persisted.document),
        new FirstMergePartitionStore(project.projectRoot).readRevision(partitionRevision)
      ]);
      if (block === null
        || partition.blockId !== block.blockId
        || partition.sourceFingerprint !== persisted.document.sourceFingerprint
        || !sameJson(partition.members, block.members)
        || !sameJson(partition.predecessor, block.predecessor)
        || !sameJson(partition.runFence, block.runFence)
        || !sameJson(partition.rules, block.rules)) {
        fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 不属于当前冻结归并块');
      }
      return partition;
    },

    async start({ projectId } = {}) {
      return withFrozenProjectSource(projectId, readPublicStatus);
    }
  });
};
