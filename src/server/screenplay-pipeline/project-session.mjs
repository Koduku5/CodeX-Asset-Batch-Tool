import { readDirectoryImportance } from './directory-importance-service.mjs';
import { categoryPipelineProjection } from './category-pipeline.mjs';
import { readDirectorySeriesSnapshot } from './directory-series-context.mjs';
import { cancellationIsPending, screenplayCancellation } from './cancellation-status.mjs';
import { lstat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { freezeSeriesRun } from './series-run.mjs';
import { join } from 'node:path';

import { fail } from './contracts.mjs';
import { readEpisodeCandidateResults, readEpisodeCandidateStatus } from './episode-candidate-store.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';
import { materializeEpisodeJsonDocuments } from './episode-json-service.mjs';
import {
  assertScreenplayRunWritable,
  ensureScreenplayRun,
  publicScreenplayRun,
  recoverDeadScreenplayCalls,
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

  });
};

export const createScreenplayProjectSession = ({
  workspace,
  clock,
  extractDocxText,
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
      const buffer = await readFile(sourcePath);
      if (persisted.document.phase === 'frozen' && (buffer.byteLength !== manifestEntry.size
        || createHash('sha256').update(buffer).digest('hex') !== manifestEntry.sha256)) {
        fail('SCREENPLAY_SOURCE_CHANGED', '检测到剧本来源换稿；请新建项目，不能继续写入旧项目');
      }
      sources.push({ filename: manifestEntry.name, buffer });
    }
    const prepared = await prepareScreenplaySource({
      projectId: project.projectId,
      sources,
      extractDocxText,
      createdAt: persisted.document.createdAt
    });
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
    await freezeSeriesRun(workspace, project, document.sourceFingerprint);
    const mergeBlocks = [];
    const run = await ensureScreenplayRun(project.projectRoot, document, mergeBlocks);
    return {
      project,
      run,
      document,
      status: Object.freeze({
        ...status,
        mergeBlocks
      })
    };
  })).then(operation);

  const prepareCapacityWaitAuthorization = (projectId) => withFrozenProjectSource(
    projectId,
    async ({ project, document }) => {
      return () => assertScreenplayRunWritable(project.projectRoot, document, []);
    }
  );

  const readPublicStatus = async ({ project, document, status }) => {
    const [episodeExtractions, seriesSnapshot] = await Promise.all([
      readEpisodeExtractionStates(project.projectRoot, document),
      readDirectorySeriesSnapshot(project.projectRoot, document.sourceFingerprint)
    ]);
    const categoryProgress = categoryPipelineProjection(episodeExtractions, document, seriesSnapshot);
    const candidateStatus = categoryProgress
      ? await readEpisodeCandidateStatus(project.projectRoot, document)
      : (() => readEpisodeCandidateResults(project.projectRoot, document).then(extractions => ({
          extractions, directory: extractions.at(-1)?.directory ?? null
        })))();
    const { extractions, directory } = await candidateStatus;
    let run = document.phase === 'frozen'
      ? await readScreenplayRun(project.projectRoot, document, []) : null;
    if (run?.lifecycle === 'pausing') run = await recoverDeadScreenplayCalls(project.projectRoot, document, []);
    const directoryImportance = await readDirectoryImportance(project.projectRoot);
    return Object.freeze({ ...status, mergeBlocks: [], extractions, episodeExtractions,
      ...(categoryProgress ? { categoryProgress } : {}),
      assetDirectory: directory, directoryImportance,
      analysisReady: Boolean(directory?.committedEpisodes === document.episodes.length && directoryImportance?.selection
        && directoryImportance.directoryRevision === directory.revision && !directoryImportance.pendingLinks?.length),
      ...(run ? { run: { ...publicScreenplayRun(run), ...(run.lifecycle === 'cancelled' ? {
        cancellationPending: cancellationIsPending({ ...screenplayCancellation(run)?.result,
          episodeSessions: episodeExtractions.filter(state => state.status !== 'succeeded').map(state => ({ ...state.session, episodeIndex: state.episodeIndex })) })
      } : {}) } } : {}) });
  };

  return Object.freeze({
    withFrozenProjectSource,
    prepareCapacityWaitAuthorization,
    readPublicStatus
  });
};
