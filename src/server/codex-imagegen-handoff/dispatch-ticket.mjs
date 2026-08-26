import { isAbsolute } from 'node:path';

import {
  IMAGEGEN_DISPATCH_TICKET_VERSION,
  IMAGEGEN_EXECUTION_ID_PATTERN,
  IMAGEGEN_MANAGED_POOL_GENERATION,
  IMAGEGEN_ORCHESTRATOR_SKILL_ID,
  createImagegenDispatchAttemptId,
  imagegenControllerKey,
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
  concurrency,
  workerCount = concurrency,
  poolGeneration = IMAGEGEN_MANAGED_POOL_GENERATION,
  dispatchAttemptId = createImagegenDispatchAttemptId()
}) => {
  const id = cleanText(projectId);
  const name = cleanText(projectName);
  if (!id || id.length > 128 || /[\u0000\r\n]/u.test(id)
    || !name || name.length > 160 || /[\u0000\r\n]/u.test(name)
    || !isAbsolute(projectRoot) || !isAbsolute(softwareScriptsRoot)
    || !IMAGEGEN_EXECUTION_ID_PATTERN.test(executionId)
    || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4
    || !Number.isInteger(workerCount) || workerCount < 1 || workerCount > concurrency
    || !Number.isSafeInteger(poolGeneration) || poolGeneration < 1
    || !/^[a-f0-9]{32}$/u.test(dispatchAttemptId)) {
    throw new TypeError('invalid ImageGen dispatch ticket');
  }
  const ticket = Object.freeze({
    version: IMAGEGEN_DISPATCH_TICKET_VERSION,
    kind: IMAGEGEN_ORCHESTRATOR_SKILL_ID,
    lane: 'generation',
    projectId: id,
    projectName: name,
    dispatcherTitle: `出图调度｜${name}｜运行中`,
    projectRoot,
    softwareScriptsRoot,
    executionId,
    concurrency,
    poolGeneration,
    controllerKey: imagegenControllerKey({
      projectId: id,
      projectRoot,
      lane: 'generation',
      poolGeneration
    }),
    dispatchAttemptId,
    poolCapacity: 4,
    workerCount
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
