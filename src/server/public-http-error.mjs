import { AssetTableQueueServiceError } from './asset-table-queue-service.mjs';
import { BuiltinBatchServiceError } from './builtin-batch-service.mjs';
import { BuiltinGenerationSupervisorError } from './builtin-generation-supervisor.mjs';
import { CodexAppServerStatusError } from './codex-app-server-status.mjs';
import { CodexImagegenHandoffError } from './codex-imagegen-handoff.mjs';
import { CodexRuntimeConfigError } from './codex-runtime-config.mjs';
import { ExternalAssetRegistrationServiceError } from './external-asset-registration-service.mjs';
import { GalleryApiExecutionError } from './gallery-api-client.mjs';
import { GalleryImagegenPoolConfigStoreError } from './gallery-imagegen-pool-config-store.mjs';
import { GalleryRevisionReferenceStoreError } from './gallery-revision-reference-store.mjs';
import { GalleryRevisionServiceError } from './gallery-revision-service.mjs';
import { GalleryRevisionSupervisorError } from './gallery-revision-supervisor.mjs';
import { GalleryServiceError } from './gallery-service.mjs';
import { HttpError } from './http-error.mjs';
import { IntinifyCanvasServiceError } from './intinify-canvas-service.mjs';
import { PipelineTaskRunnerError } from './pipeline-task-runner.mjs';
import { ProjectRootIndexError } from './project-root-index.mjs';
import { PromptPresetStateStoreError } from './prompt-preset-state-store.mjs';
import { PromptRegistryServiceError } from './prompt-registry-service.mjs';
import { ReferenceImageStoreError } from './reference-image-store.mjs';
import { SeasonMigrationError } from './season-migration-preflight.mjs';
import { SoftwareWorkspaceError } from './software-workspace.mjs';
import { StageTimingServiceError } from './stage-timing-service.mjs';
import { CurrentFormalAssetsError } from './screenplay-pipeline/current-formal-assets.mjs';
import { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

const PUBLIC_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,127}$/u;
const MAX_PUBLIC_MESSAGE_LENGTH = 4096;
const MAX_VALIDATION_ERRORS = 500;
const MAX_VALIDATION_TEXT_LENGTH = 1000;
const PROJECT_DELETE_OS_CODES = new Set(['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM']);
const PROJECT_DELETE_STAGE_BY_SYSCALL = new Map([
  ['rename', Object.freeze({ stage: 'staging', label: '目录暂存阶段' })],
  ['lstat', Object.freeze({ stage: 'validation', label: '暂存目录校验阶段' })],
  ['realpath', Object.freeze({ stage: 'validation', label: '暂存目录校验阶段' })],
  ['readdir', Object.freeze({ stage: 'cleanup', label: '暂存目录清理阶段' })],
  ['rmdir', Object.freeze({ stage: 'cleanup', label: '暂存目录清理阶段' })],
  ['scandir', Object.freeze({ stage: 'cleanup', label: '暂存目录清理阶段' })],
  ['unlink', Object.freeze({ stage: 'cleanup', label: '暂存目录清理阶段' })]
]);
const UNKNOWN_PROJECT_DELETE_STAGE = Object.freeze({
  stage: 'filesystem',
  label: '文件系统处理阶段'
});

const DIRECT_PUBLIC_ERRORS = [
  AssetTableQueueServiceError,
  BuiltinBatchServiceError,
  BuiltinGenerationSupervisorError,
  CodexAppServerStatusError,
  CodexImagegenHandoffError,
  CodexRuntimeConfigError,
  GalleryApiExecutionError,
  GalleryImagegenPoolConfigStoreError,
  GalleryRevisionReferenceStoreError,
  GalleryRevisionServiceError,
  GalleryRevisionSupervisorError,
  GalleryServiceError,
  PipelineTaskRunnerError,
  ProjectRootIndexError,
  PromptPresetStateStoreError,
  PromptRegistryServiceError,
  ReferenceImageStoreError,
  SeasonMigrationError,
  StageTimingServiceError
];

const validPublicFields = (error) => Number.isInteger(error?.status)
  && error.status >= 400
  && error.status <= 599
  && typeof error.code === 'string'
  && PUBLIC_ERROR_CODE.test(error.code)
  && typeof error.message === 'string'
  && error.message.length > 0
  && error.message.length <= MAX_PUBLIC_MESSAGE_LENGTH;

const directPublicHttpError = (error, details = null) => (
  validPublicFields(error)
    ? new HttpError(error.status, error.code, error.message, { details })
    : null
);

const validationText = (value) => typeof value === 'string'
  && value.length <= MAX_VALIDATION_TEXT_LENGTH ? value : null;

const externalValidationDetails = (value) => {
  if (!Array.isArray(value)) return null;
  const details = value.slice(0, MAX_VALIDATION_ERRORS).flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const sheetName = validationText(entry.sheetName);
    const field = validationText(entry.field);
    const reason = validationText(entry.reason);
    const rowNumber = Number.isSafeInteger(entry.rowNumber) && entry.rowNumber >= 0
      ? entry.rowNumber
      : null;
    if (sheetName === null || field === null || reason === null || rowNumber === null) return [];
    return [{ sheetName, rowNumber, field, reason }];
  });
  return details.length ? details : null;
};

const screenplayHttpError = (error) => {
  const code = String(error.code || 'SCREENPLAY_PIPELINE_FAILED');
  const status = /(?:TOO_LARGE|LIMIT_EXCEEDED)$/u.test(code) ? 413
    : /(?:NOT_FOUND|MISSING)$/u.test(code) ? 404
      : /(?:UNAVAILABLE|RECONCILIATION_REQUIRED|CAPABILITY_MISSING)$/u.test(code) ? 503
        : /(?:^INVALID_|_INVALID$|UNSUPPORTED|MALFORMED|UNRECOGNIZED)/u.test(code) ? 400
          : 409;
  return directPublicHttpError({ status, code, message: error.message });
};

const canvasHttpError = (error) => {
  const status = ['INVALID_BASE_URL', 'INSECURE_BASE_URL', 'INVALID_USERNAME', 'INVALID_PASSWORD']
    .includes(error.code) ? 400 : 502;
  return directPublicHttpError({ status, code: error.code, message: error.message });
};

const workspaceHttpError = (error) => {
  const status = error.code === 'SCREENPLAY_TOO_LARGE' ? 413
    : error.code === 'PROJECT_NOT_FOUND' ? 404
      : ['PROJECT_EXISTS', 'SCREENPLAY_EXISTS', 'PROJECT_MUTATION_BUSY', 'PROJECT_TASK_BUSY',
        'PROJECT_ALREADY_SEASON', 'SEASON_NUMBER_CONFLICT', 'SEASON_SEALED', 'SEASON_DETACH_UNSUPPORTED',
        'SERIES_DELETING', 'SERIES_MEMBERS_CHANGED', 'OPERATION_CONFLICT', 'SERIES_DELETE_INCOMPLETE'].includes(error.code) ? 409
        : ['UNSAFE_REPARSE_POINT', 'PATH_OUTSIDE_SOFTWARE_ROOT'].includes(error.code) ? 403
          : [
            'INVALID_DISPLAY_NAME', 'INVALID_PROJECT_ID', 'INVALID_FILENAME', 'UNSAFE_FILENAME',
            'UNSUPPORTED_SCREENPLAY_TYPE', 'INVALID_UPLOAD_BODY', 'INVALID_OVERWRITE_OPTION',
            'EMPTY_SCREENPLAY', 'INVALID_OPERATION_ID', 'INVALID_SEASON_MODE'
          ].includes(error.code) ? 400
            : 503;
  if (error.code !== 'PROJECT_DELETE_FAILED') {
    return directPublicHttpError({ status, code: error.code, message: error.message });
  }
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  const stage = PROJECT_DELETE_STAGE_BY_SYSCALL.get(cause?.syscall) ?? UNKNOWN_PROJECT_DELETE_STAGE;
  const osCode = PROJECT_DELETE_OS_CODES.has(cause?.code) ? cause.code : null;
  const details = Object.freeze({ stage: stage.stage, ...(osCode ? { osCode } : {}) });
  const codeLabel = osCode ? `，系统错误 ${osCode}` : '';
  return directPublicHttpError({
    status,
    code: error.code,
    message: `${error.message}（${stage.label}${codeLabel}）。请关闭可能占用项目文件的程序后重试。`
  }, details);
};

export const toPublicHttpError = (error) => {
  if (error instanceof HttpError) return validPublicFields(error) ? error : null;
  if (error instanceof ExternalAssetRegistrationServiceError) {
    return directPublicHttpError(error, externalValidationDetails(error.details));
  }
  if (DIRECT_PUBLIC_ERRORS.some((ErrorType) => error instanceof ErrorType)) {
    return directPublicHttpError(error);
  }
  if (error instanceof ScreenplayPipelineError || error instanceof CurrentFormalAssetsError) {
    return screenplayHttpError(error);
  }
  if (error instanceof IntinifyCanvasServiceError) return canvasHttpError(error);
  if (error instanceof SoftwareWorkspaceError) return workspaceHttpError(error);
  return null;
};
