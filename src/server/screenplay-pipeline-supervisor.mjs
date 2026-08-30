import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail, screenplayPipelinePaths } from './screenplay-pipeline/contracts.mjs';
import { extractScreenplayDocxText } from './screenplay-pipeline/docx-text-extractor.mjs';
import { extractEpisodeCandidates } from './screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResults } from './screenplay-pipeline/episode-candidate-store.mjs';
import { jsonSha256 } from './screenplay-pipeline/episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './screenplay-pipeline/episode-extraction-contracts.mjs';
import {
  ensureMergeBlocks,
  firstMergeBlockStatus,
  readMergeBlocks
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
  clearMergeAttemptState,
  readMergeAttemptState,
  readMergeAttemptStates,
  recordMergeAttemptFailure
} from './screenplay-pipeline/merge-block-attempt-state.mjs';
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

const partitionReference = (partition) => partition === null ? null : ({
  revisionId: partition.revisionId,
  partitionHash: partition.partitionHash
});

const assertPartitionChainForPlan = (chain, blocks, document) => {
  if (chain.length > blocks.length) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition 链超出冻结归并计划');
  }
  for (const [index, partition] of chain.entries()) {
    const block = blocks[index];
    const predecessor = index === 0 ? null : partitionReference(chain[index - 1]);
    if (partition.blockId !== block.blockId
      || partition.sourceFingerprint !== document.sourceFingerprint
      || !sameJson(partition.members, block.members)
      || !sameJson(partition.predecessor, predecessor)
      || !sameJson(partition.runFence, block.runFence)
      || !sameJson(partition.rules, block.rules)) {
      fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 链不属于当前冻结归并计划');
    }
  }
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const withProjectMergeOwner = async (projectRoot, { blockId, operationId, runFence }, operation) => {
  const lockPath = screenplayPipelinePaths(projectRoot).mergeBlockClaimLock;
  let lock = null;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    try {
      lock = await acquirePipelineLock(lockPath, {
        kind: 'screenplay_merge',
        key: blockId,
        operationId,
        executionId: runFence.executionId,
        fenceEpoch: runFence.fenceEpoch,
        runId: runFence.runId,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
      break;
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
      await wait(10);
    }
  }
  if (lock === null) fail('MERGE_BUSY', '项目已有活动 merge owner');
  try {
    return await operation();
  } finally {
    await releasePipelineLock(lockPath, { token: lock.token });
  }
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
    const mergeBlocks = await ensureMergeBlocks(project.projectRoot, document);
    return {
      project,
      document,
      status: Object.freeze({
        ...status,
        mergeBlocks: mergeBlocks.map((block) => firstMergeBlockStatus(block))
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
      : await new FirstMergePartitionStore(project.projectRoot, {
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
        mergeBlocks: mergeBlocks.map((mergeBlock, index) => firstMergeBlockStatus(mergeBlock, {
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
  const mergeBlock = async ({
    projectId, blockId = 'block-001', operationId, expectedPredecessor, expectedRunFence
  } = {}) => withFrozenProjectSource(projectId, async ({ project, document }) => {
    const [blocks, episodeStates, candidateResults] = await Promise.all([
      readMergeBlocks(project.projectRoot, document),
      readEpisodeExtractionStates(project.projectRoot, document),
      readEpisodeCandidateResults(project.projectRoot, document)
    ]);
    if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
    const blockIndex = blocks.findIndex((item) => item.blockId === blockId);
    if (blockIndex < 0) fail('MERGE_BLOCK_NOT_FOUND', '归并块不属于当前冻结计划');
    return withProjectMergeOwner(project.projectRoot, {
      blockId,
      operationId,
      runFence: blocks[blockIndex].runFence
    }, async () => {
      const store = new FirstMergePartitionStore(project.projectRoot, {
        maybeFault: partitionMaybeFault ?? undefined
      });
      const chain = await store.readCommittedChain();
      assertPartitionChainForPlan(chain, blocks, document);
      if (blockIndex > chain.length) {
        fail('MERGE_PREDECESSOR_NOT_COMMITTED', '归并块 predecessor 尚未持久提交');
      }
      const predecessor = blockIndex === 0 ? null : partitionReference(chain[blockIndex - 1]);
      const prepared = prepareFirstMergeInvocation({
        block: { ...blocks[blockIndex], predecessor },
        document,
        episodeStates,
        candidateResults,
        operationId,
        expectedPredecessor,
        expectedRunFence
      });
      const replayed = await store.findOperation(operationId, prepared.invocation);
      if (replayed !== null) {
        await clearMergeAttemptState(project.projectRoot, blockId);
        return firstMergeBlockStatus(blocks[blockIndex], {
          partition: replayed,
          predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId
        });
      }
      const noOp = prepared.invocation.failedMembers.length === prepared.invocation.members.length;
      if (noOp) {
        const partition = await store.publish({
          invocation: prepared.invocation,
          operationId,
          operationHash: jsonSha256({
            type: 'noop_checkpoint',
            inputFingerprint: prepared.invocation.inputFingerprint
          }),
          groups: [],
          checkpointType: 'noop'
        });
        await clearMergeAttemptState(project.projectRoot, blockId);
        return firstMergeBlockStatus(blocks[blockIndex], {
          partition,
          predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId
        });
      }
      if (typeof runMergeTurn !== 'function') {
        throw new TypeError('runMergeTurn must be configured before block merge');
      }
      const existingAttempt = await readMergeAttemptState(project.projectRoot, blockId);
      if (existingAttempt !== null
        && (existingAttempt.operationId !== operationId
          || existingAttempt.inputFingerprint !== prepared.invocation.inputFingerprint)) {
        fail('MERGE_OPERATION_CONFLICT', '归并块 retry 状态已绑定其他 operation');
      }
      if (existingAttempt?.status === 'blocked') {
        fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，必须保持 blocked');
      }
      let attempts = existingAttempt?.attempts ?? 0;
      let reduced;
      while (attempts < 3) {
        const agentInvocation = createAgentMergeInvocation(
          prepared.invocation,
          prepared.candidates
        );
        try {
          const attempt = attempts + 1;
          const response = await runMergeTurn(agentInvocation, Object.freeze({
            attempt,
            threadMode: attempt === 1 ? 'initial' : 'new_thread'
          }));
          assertAgentMergeInvocationIntact(
            agentInvocation,
            prepared.invocation,
            prepared.candidates
          );
          reduced = reduceFirstMergeOperations({
            response,
            invocation: prepared.invocation,
            candidates: prepared.candidates
          });
          break;
        } catch (error) {
          if (error?.code === 'MERGE_INVOCATION_TAMPERED') throw error;
          const attemptState = await recordMergeAttemptFailure(project.projectRoot, {
            blockId,
            operationId,
            inputFingerprint: prepared.invocation.inputFingerprint,
            errorCode: error?.code ?? 'MERGE_AGENT_FAILURE'
          });
          attempts = attemptState.attempts;
          if (attemptState.status === 'blocked') {
            fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，后续 merge 不得跨越该缺口', error);
          }
        }
      }
      const partition = await store.publish({
        invocation: prepared.invocation,
        operationId,
        operationHash: reduced.operationHash,
        groups: reduced.groups
      });
      await clearMergeAttemptState(project.projectRoot, blockId);
      return firstMergeBlockStatus(blocks[blockIndex], {
        partition,
        predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId
      });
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
      return mergeBlock({
        projectId,
        blockId: 'block-001',
        operationId,
        expectedPredecessor,
        expectedRunFence
      });
    },

    merge: mergeBlock,

    mergeBlock,

    async getPartition({ projectId, partitionRevision } = {}) {
      const project = await workspace.getProject(projectId);
      const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
      const blocks = await readMergeBlocks(project.projectRoot, persisted.document);
      if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
      const store = new FirstMergePartitionStore(project.projectRoot);
      await store.readRevision(partitionRevision);
      const chain = await store.readCommittedChain();
      assertPartitionChainForPlan(chain, blocks, persisted.document);
      const partition = chain.find(({ revisionId }) => revisionId === partitionRevision);
      if (!partition) fail('MERGE_PARTITION_NOT_FOUND', 'partition revision 不存在于当前提交链');
      return partition;
    },

    async start({ projectId } = {}) {
      return withFrozenProjectSource(projectId, readPublicStatus);
    }
  });
};
