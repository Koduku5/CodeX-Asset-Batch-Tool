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
import { prepareScreenplaySource } from './screenplay-pipeline/source-document.mjs';
import {
  readScreenplayPipelineState,
  writeScreenplayPipelineState
} from './screenplay-pipeline/state-store.mjs';

export { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

export const createScreenplayPipelineSupervisor = ({
  workspace,
  clock = () => new Date(),
  extractDocxText = extractScreenplayDocxText,
  runCategoryTurn = null
} = {}) => {
  if (!workspace || typeof workspace.createProjectFromScreenplay !== 'function'
    || typeof workspace.getProject !== 'function'
    || typeof workspace.startScreenplayRun !== 'function') {
    throw new TypeError('workspace must provide project creation, lookup, and run start');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (typeof extractDocxText !== 'function') throw new TypeError('extractDocxText must be a function');
  const activeExtractions = new Map();
  const freezeProjectSource = (projectId) => workspace.startScreenplayRun(projectId, async (project) => {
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
    if (persisted.document.phase === 'frozen') {
      if (prepared.document.sourceFingerprint !== persisted.document.sourceFingerprint) {
        fail('SCREENPLAY_SOURCE_CHANGED', '检测到剧本内容换稿；请新建项目，不能继续写入旧项目');
      }
      return persisted.status;
    }
    const frozenAt = clock().toISOString();
    return writeScreenplayPipelineState(project.projectRoot, {
      ...prepared.document,
      phase: 'frozen',
      sourceFrozenAt: frozenAt,
      createdAt: persisted.document.createdAt,
      updatedAt: frozenAt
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
      const extractions = await readEpisodeCandidateResults(project.projectRoot);
      return Object.freeze({
        ...persisted.status,
        ...(extractions.length > 0 ? { extractions } : {})
      });
    },

    async extractEpisode({ projectId, episodeIndex, operationId } = {}) {
      const claimKey = `${projectId}\0${episodeIndex}`;
      const active = activeExtractions.get(claimKey);
      if (active) {
        if (active.operationId === operationId) return active.promise;
        fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同 operation 的候选提取');
      }
      const promise = (async () => {
        await freezeProjectSource(projectId);
        const project = await workspace.getProject(projectId);
        const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
        return extractEpisodeCandidates({
          projectRoot: project.projectRoot,
          document: persisted.document,
          episodeIndex,
          operationId,
          runCategoryTurn
        });
      })();
      activeExtractions.set(claimKey, { operationId, promise });
      try {
        return await promise;
      } finally {
        if (activeExtractions.get(claimKey)?.promise === promise) activeExtractions.delete(claimKey);
      }
    },

    async start({ projectId } = {}) {
      return freezeProjectSource(projectId);
    }
  });
};
