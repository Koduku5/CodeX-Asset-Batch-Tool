import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../../../engine/scripts/lib/project-storage-layout.mjs';

export const SCREENPLAY_PIPELINE_PROTOCOL_VERSION = 1;
export const SCREENPLAY_PIPELINE_OWNER = 'screenplay-pipeline';

export class ScreenplayPipelineError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ScreenplayPipelineError';
    this.code = code;
  }
}

export const fail = (code, message, cause = null) => {
  throw new ScreenplayPipelineError(code, message, cause);
};

export const screenplayPipelinePaths = (projectRoot) => currentScreenplayStoragePaths(
  projectOwnerPath(projectRoot, 'screenplay')
);
