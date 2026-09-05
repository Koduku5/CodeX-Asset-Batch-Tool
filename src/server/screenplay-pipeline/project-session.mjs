import { lstat, readFile } from 'node:fs/promises';
import { freezeSeriesRun } from './series-run.mjs';
import { join } from 'node:path';

import { fail } from './contracts.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';
import { materializeEpisodeJsonDocuments } from './episode-json-service.mjs';
import {
  ensureMergeBlocks,
  mergeBlockStatus,
  readMergeBlocks
} from './first-merge-block-state.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { readMergeAttemptStates } from './merge-block-attempt-state.mjs';
import { readMergeExecutionSnapshot } from './merge-execution-state.mjs';
import { assertPartitionChainForPlan } from './merge-block-runner.mjs';
import {
  assertScreenplayRunWritable,
  ensureScreenplayRun,
  publicScreenplayRun,
  readScreenplayRun
} from './run-control.mjs';
import { prepareScreenplaySource } from './source-document.mjs';
import {
  readScreenplayPipelineState,
  writeScreenplayPipelineState
} from './state-store.mjs';

export const rebuildScreenplayPersistentDag = (status) => {
  const extractionByEpisode = new Map(
    (status.episodeExtractions ?? []).map((episode) => [episode.episodeIndex, episode])
  );
  return Object.freeze({
    readyEpisodeTickets: status.episodes
      .map(({ episodeIndex }) => episodeIndex)
      .filter((episodeIndex) => !extractionByEpisode.has(episodeIndex)),
    recoverableEpisodeAttempts: (status.episodeExtractions ?? [])
      .filter(({ status: episodeStatus }) => (
        episodeStatus === 'running' || episodeStatus === 'reconciling_outcome'
      ))
      .map(({ episodeIndex, operationId }) => ({ episodeIndex, operationId })),
    readyMergeClaims: (status.mergeBlocks ?? [])
      .filter(({ status: blockStatus }) => (
        blockStatus === 'ready' || blockStatus === 'waiting_noop_checkpoint'
      ))
      .map(({ blockId }) => blockId),
    recoverableMergeAttempts: (status.mergeBlocks ?? [])
      .filter(({ mergeExecution }) => mergeExecution !== undefined)
      .map(({ blockId, mergeExecution }) => ({
        blockId,
        operationId: mergeExecution.operationId,
        stage: mergeExecution.stage,
        runFence: structuredClone(mergeExecution.runFence)
      })),
    waitingPredecessor: (status.mergeBlocks ?? [])
      .filter(({ status: blockStatus }) => blockStatus === 'waiting_predecessor')
      .map(({ blockId }) => blockId),
    committedBlocks: (status.mergeBlocks ?? [])
      .filter(({ status: blockStatus }) => blockStatus === 'committed')
      .map(({ blockId }) => blockId)
  });
};

export const createScreenplayProjectSession = ({
  workspace,
  clock,
  extractDocxText,
  partitionMaybeFault,
  mergeProtocolVersion = 2
}) => {
  const projectPreparationTails = new Map();
  const serializeProjectPreparation = (projectId, operation) => {
    const previous = projectPreparationTails.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const tail = current.then(() => undefined, () => undefined);
    projectPreparationTails.set(projectId, tail);
    tail.then(() => {
      if (projectPreparationTails.get(projectId) === tail) {
        projectPreparationTails.delete(projectId);
      }
    });
    return current;
  };

  const withFrozenProjectSource = (
    projectId,
    operation = ({ status }) => status
  ) => serializeProjectPreparation(projectId, () => workspace.startScreenplayRun(projectId, async (project) => {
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
        projectId: project.projectId,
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
    await materializeEpisodeJsonDocuments({ projectRoot: project.projectRoot, document });
    const mergeBlocks = await ensureMergeBlocks(project.projectRoot, document, { protocolVersion: mergeProtocolVersion });
    if (mergeBlocks[0]?.protocolVersion === 2) await freezeSeriesRun(workspace, project, document.sourceFingerprint);
    const run = await ensureScreenplayRun(project.projectRoot, document, mergeBlocks);
    return {
      project,
      run,
      document,
      status: Object.freeze({
        ...status,
        mergeBlocks: mergeBlocks.map((block) => mergeBlockStatus(block))
      })
    };
  })).then(operation);

  const prepareCapacityWaitAuthorization = (projectId) => withFrozenProjectSource(
    projectId,
    async ({ project, document }) => {
      const blocks = await readMergeBlocks(project.projectRoot, document);
      return () => assertScreenplayRunWritable(project.projectRoot, document, blocks);
    }
  );

  const readPublicStatus = async ({ project, document, status }) => {
    const [extractions, episodeExtractions, mergeBlocks] = await Promise.all([
      readEpisodeCandidateResults(project.projectRoot, document),
      readEpisodeExtractionStates(project.projectRoot, document),
      document.phase === 'frozen' ? readMergeBlocks(project.projectRoot, document) : null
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
    const mergeExecutionStates = mergeBlocks === null
      ? []
      : await Promise.all(mergeBlocks.map(({ blockId }) => (
          readMergeExecutionSnapshot(project.projectRoot, blockId)
        )));
    const run = mergeBlocks === null
      ? null
      : await readScreenplayRun(project.projectRoot, document, mergeBlocks);
    return Object.freeze({
      ...status,
      ...(run === null ? {} : { run: publicScreenplayRun(run) }),
      ...(extractions.length > 0 ? { extractions } : {}),
      ...(episodeExtractions.length > 0 ? { episodeExtractions } : {}),
      ...(mergeBlocks === null ? {} : {
        mergeBlocks: mergeBlocks.map((mergeBlock, index) => mergeBlockStatus({
          ...mergeBlock,
          runFence: partitionByBlock.has(mergeBlock.blockId)
            ? mergeBlock.runFence
            : run.runFence
        }, {
          episodeStates: episodeExtractions,
          candidateResults: extractions,
          partition: partitionByBlock.get(mergeBlock.blockId) ?? null,
          predecessorBlockId: index === 0 ? null : mergeBlocks[index - 1].blockId,
          predecessorPartition: index > 0
            ? partitionByBlock.get(mergeBlocks[index - 1].blockId) ?? null
            : null,
          attemptState: mergeAttemptStates[index],
          executionState: mergeExecutionStates[index]
        }))
      })
    });
  };

  return Object.freeze({
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    readPublicStatus
  });
};
