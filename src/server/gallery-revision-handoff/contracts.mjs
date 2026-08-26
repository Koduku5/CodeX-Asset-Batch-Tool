import path from 'node:path';

import { getImageRevisionPaths } from '../../../engine/scripts/lib/image-revision/paths.mjs';
import {
  IMAGEGEN_DISPATCH_TICKET_VERSION,
  IMAGEGEN_MANAGED_POOL_GENERATION,
  IMAGEGEN_ORCHESTRATOR_SKILL_ID,
  createImagegenDispatchAttemptId,
  imagegenControllerKey,
  makeImagegenOrchestratorHandoffText,
  writeImagegenOrchestratorTicket
} from '../imagegen-orchestrator-ticket.mjs';

export const GALLERY_REVISION_HANDOFF_VERSION = 4;
export const GALLERY_REVISION_BATCH_ID_PATTERN = /^rev-batch-[a-f0-9]{32}$/u;
export const GALLERY_DERIVATION_CONCURRENCY = 4;

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryRevisionHandoffError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionHandoffError';
    this.code = code;
    this.status = status;
  }
}

export const failGalleryRevisionHandoff = (code, message, options) => {
  throw new GalleryRevisionHandoffError(code, message, options);
};

const requireSafeProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    failGalleryRevisionHandoff('INVALID_PROJECT_ID', '项目编号无效', { status: 400 });
  }
  return value;
};

const requireBatchId = (value) => {
  if (typeof value !== 'string' || !GALLERY_REVISION_BATCH_ID_PATTERN.test(value)) {
    failGalleryRevisionHandoff('INVALID_REVISION_BATCH_ID', '返修批次编号无效', { status: 400 });
  }
  return value;
};

const requireAbsolutePath = (value, label) => {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    failGalleryRevisionHandoff('REVISION_HANDOFF_CONTEXT_INVALID', `${label}无效`, { status: 500 });
  }
  return path.resolve(value);
};

export const createGalleryRevisionDispatchTicket = async ({
  projectId,
  projectName,
  batchId,
  projectRoot,
  softwareScriptsRoot,
  resume,
  batchKind,
  concurrency,
  workerCount = concurrency,
  poolGeneration = IMAGEGEN_MANAGED_POOL_GENERATION,
  dispatchAttemptId = createImagegenDispatchAttemptId()
}) => {
  const id = requireSafeProjectId(projectId);
  const batch = requireBatchId(batchId);
  const root = requireAbsolutePath(projectRoot, '项目根');
  const scriptsRoot = requireAbsolutePath(softwareScriptsRoot, '软件脚本根');
  const name = typeof projectName === 'string' && projectName.trim()
    ? projectName.trim()
    : id;
  if (name.length > 160 || /[\u0000\r\n]/u.test(name)) {
    failGalleryRevisionHandoff('REVISION_HANDOFF_CONTEXT_INVALID', '项目名称无效', { status: 500 });
  }
  const configuredConcurrency = batchKind === 'derivation'
    ? GALLERY_DERIVATION_CONCURRENCY
    : Number.isInteger(concurrency)
    && concurrency >= 1 && concurrency <= 4
    ? concurrency
    : 3;
  const workKind = batchKind === 'derivation'
    ? 'gallery-derivation'
    : 'gallery-revision';
  const businessType = workKind === 'gallery-derivation' ? '衍生' : '返修';
  const normalizedWorkerCount = Number.isInteger(workerCount)
    ? Math.max(1, Math.min(configuredConcurrency, workerCount))
    : configuredConcurrency;
  const executionId = `execution-${batch.slice('rev-batch-'.length)}`;
  const ticket = Object.freeze({
    version: IMAGEGEN_DISPATCH_TICKET_VERSION,
    kind: IMAGEGEN_ORCHESTRATOR_SKILL_ID,
    workKind,
    lane: workKind,
    projectId: id,
    projectName: name,
    dispatcherTitle: `${businessType}调度｜${name}｜运行中`,
    projectRoot: root,
    softwareScriptsRoot: scriptsRoot,
    executionId,
    batchId: batch,
    concurrency: configuredConcurrency,
    poolGeneration,
    controllerKey: imagegenControllerKey({
      projectId: id,
      projectRoot: root,
      lane: workKind,
      poolGeneration
    }),
    dispatchAttemptId,
    poolCapacity: 4,
    workerCount: normalizedWorkerCount,
    resume: resume === true
  });
  const ticketRoot = getImageRevisionPaths(root).revisionCacheDir;
  const ticketPath = await writeImagegenOrchestratorTicket({
    ticketRoot,
    executionId,
    ticket
  });
  return Object.freeze({
    ticketPath,
    ticket,
    handoffText: makeImagegenOrchestratorHandoffText({ ticketPath })
  });
};
