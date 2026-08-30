import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from './software-workspace/contracts.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { prepareScreenplaySource } from './screenplay-pipeline/source-document.mjs';
import {
  readScreenplayPipelineState,
  writeScreenplayPipelineState
} from './screenplay-pipeline/state-store.mjs';

export { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

export const createScreenplayPipelineSupervisor = ({
  workspace,
  clock = () => new Date()
} = {}) => {
  if (!workspace || typeof workspace.createProjectFromScreenplay !== 'function'
    || typeof workspace.getProject !== 'function'
    || typeof workspace.startScreenplayRun !== 'function') {
    throw new TypeError('workspace must provide project creation, lookup, and run start');
  }
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  return Object.freeze({
    async createProject({ displayName, screenplay } = {}) {
      const projectId = projectIdFromDisplayName(displayName);
      const filename = sanitizeScreenplayFilename(screenplay?.filename);
      const prepared = prepareScreenplaySource({
        projectId,
        filename,
        buffer: screenplay?.buffer,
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
      return (await readScreenplayPipelineState(project.projectRoot, projectId)).status;
    },

    async start({ projectId } = {}) {
      return workspace.startScreenplayRun(projectId, async (project) => {
        const persisted = await readScreenplayPipelineState(project.projectRoot, projectId);
        const sourcePath = join(project.screenplayRoot, persisted.document.sourceFilename);
        const info = await lstat(sourcePath).catch((error) => {
          fail('SCREENPLAY_SOURCE_CHANGED', '剧本来源已缺失；请新建项目导入换稿', error);
        });
        if (!info.isFile() || info.isSymbolicLink()) {
          fail('SCREENPLAY_SOURCE_CHANGED', '剧本来源不再是安全普通文件；请新建项目导入换稿');
        }
        let prepared;
        try {
          prepared = prepareScreenplaySource({
            projectId,
            filename: persisted.document.sourceFilename,
            buffer: await readFile(sourcePath),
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
    }
  });
};
