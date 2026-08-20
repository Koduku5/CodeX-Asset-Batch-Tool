import { rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { writeJsonAtomic } from '../../../engine/scripts/lib/pipeline_runtime.mjs';

export const IMAGEGEN_DISPATCH_TICKET_VERSION = 1;
export const IMAGEGEN_ORCHESTRATOR_SKILL_ID = 'ka-imagegen-orchestrator';

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';

export const imagegenDispatchTicketPath = (storage, executionId) => {
  if (!storage || !isAbsolute(storage.builtinGeneration) || !EXECUTION_ID.test(executionId)) {
    throw new TypeError('invalid ImageGen dispatch ticket location');
  }
  return join(storage.builtinGeneration, '调度票据', `${executionId}.json`);
};

export const createImagegenDispatchTicket = async ({
  storage,
  projectId,
  projectName,
  projectRoot,
  softwareScriptsRoot,
  executionId,
  concurrency,
  now = () => new Date()
}) => {
  const id = cleanText(projectId);
  const name = cleanText(projectName);
  if (!id || id.length > 128 || /[\u0000\r\n]/u.test(id)
    || !name || name.length > 160 || /[\u0000\r\n]/u.test(name)
    || !isAbsolute(projectRoot) || !isAbsolute(softwareScriptsRoot)
    || !EXECUTION_ID.test(executionId)
    || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new TypeError('invalid ImageGen dispatch ticket');
  }
  const createdAt = now().toISOString();
  const ticket = Object.freeze({
    version: IMAGEGEN_DISPATCH_TICKET_VERSION,
    kind: IMAGEGEN_ORCHESTRATOR_SKILL_ID,
    projectId: id,
    projectName: name,
    dispatcherTitle: `${name}项目调度会话`,
    projectRoot,
    softwareScriptsRoot,
    executionId,
    concurrency,
    createdAt
  });
  const ticketPath = imagegenDispatchTicketPath(storage, executionId);
  await writeJsonAtomic(ticketPath, ticket);
  return Object.freeze({ ticketPath, ticket });
};

export const removeImagegenDispatchTicket = async ({ storage, executionId }) => {
  await rm(imagegenDispatchTicketPath(storage, executionId), { force: true });
};
