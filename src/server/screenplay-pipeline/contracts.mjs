import { join } from 'node:path';

export const SCREENPLAY_PIPELINE_STATE_VERSION = 1;
export const SCREENPLAY_PIPELINE_STATE_FILENAME = 'normalized-screenplay.v1.json';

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

export const screenplayPipelineStatePath = (projectRoot) => join(
  projectRoot,
  'cache',
  'screenplay',
  '元数据',
  SCREENPLAY_PIPELINE_STATE_FILENAME
);
