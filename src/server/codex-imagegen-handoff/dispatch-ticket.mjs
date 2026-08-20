import { isAbsolute } from 'node:path';

import {
  IMAGEGEN_DISPATCH_TICKET_VERSION,
  IMAGEGEN_EXECUTION_ID_PATTERN,
  IMAGEGEN_ORCHESTRATOR_SKILL_ID,
  imagegenOrchestratorTicketPath,
  removeImagegenOrchestratorTicket,
  writeImagegenOrchestratorTicket
} from '../imagegen-orchestrator-ticket.mjs';

export { IMAGEGEN_DISPATCH_TICKET_VERSION, IMAGEGEN_ORCHESTRATOR_SKILL_ID };

const cleanText = (value) => typeof value === 'string' ? value.trim() : '';

export const imagegenDispatchTicketPath = (storage, executionId) => {
  if (!storage || !isAbsolute(storage.builtinGeneration)
    || !IMAGEGEN_EXECUTION_ID_PATTERN.test(executionId)) {
    throw new TypeError('invalid ImageGen dispatch ticket location');
  }
  return imagegenOrchestratorTicketPath({
    ticketRoot: storage.builtinGeneration,
    executionId
  });
};

export const createImagegenDispatchTicket = async ({
  storage,
  projectId,
  projectName,
  projectRoot,
  softwareScriptsRoot,
  executionId,
  concurrency
}) => {
  const id = cleanText(projectId);
  const name = cleanText(projectName);
  if (!id || id.length > 128 || /[\u0000\r\n]/u.test(id)
    || !name || name.length > 160 || /[\u0000\r\n]/u.test(name)
    || !isAbsolute(projectRoot) || !isAbsolute(softwareScriptsRoot)
    || !IMAGEGEN_EXECUTION_ID_PATTERN.test(executionId)
    || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new TypeError('invalid ImageGen dispatch ticket');
  }
  const ticket = Object.freeze({
    version: IMAGEGEN_DISPATCH_TICKET_VERSION,
    kind: IMAGEGEN_ORCHESTRATOR_SKILL_ID,
    projectId: id,
    projectName: name,
    dispatcherTitle: `${name}项目调度会话`,
    projectRoot,
    softwareScriptsRoot,
    executionId,
    concurrency
  });
  const ticketPath = await writeImagegenOrchestratorTicket({
    ticketRoot: storage.builtinGeneration,
    executionId,
    ticket
  });
  return Object.freeze({ ticketPath, ticket });
};

export const removeImagegenDispatchTicket = async ({ storage, executionId }) => {
  if (!storage || !isAbsolute(storage.builtinGeneration)) {
    throw new TypeError('invalid ImageGen dispatch ticket location');
  }
  await removeImagegenOrchestratorTicket({
    ticketRoot: storage.builtinGeneration,
    executionId
  });
};
