import { rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { writeJsonAtomic } from '../../engine/scripts/lib/pipeline_runtime.mjs';

export const IMAGEGEN_DISPATCH_TICKET_VERSION = 3;
export const IMAGEGEN_MANAGED_POOL_GENERATION = 2;
export const IMAGEGEN_ORCHESTRATOR_SKILL_ID = 'ka-imagegen-orchestrator';
export const IMAGEGEN_EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;
export const IMAGEGEN_LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

export const createImagegenDispatchAttemptId = () => randomBytes(16).toString('hex');

export const imagegenControllerKey = ({
  projectId,
  projectRoot,
  lane,
  poolGeneration = IMAGEGEN_MANAGED_POOL_GENERATION
}) => (
  createHash('sha256')
    .update(`${projectId}\0${projectRoot}\0${lane}\0${poolGeneration}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
);

const requireTicketRoot = (value) => {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError('ImageGen dispatch ticket root must be an absolute path');
  }
  return value;
};

export const imagegenOrchestratorTicketPath = ({ ticketRoot, executionId }) => {
  const root = requireTicketRoot(ticketRoot);
  if (!IMAGEGEN_EXECUTION_ID_PATTERN.test(executionId)) {
    throw new TypeError('invalid ImageGen execution id');
  }
  return join(root, '调度票据', `${executionId}.json`);
};

export const writeImagegenOrchestratorTicket = async ({
  ticketRoot,
  executionId,
  ticket
}) => {
  if (!ticket || ![2, IMAGEGEN_DISPATCH_TICKET_VERSION].includes(ticket.version)
    || ticket.kind !== IMAGEGEN_ORCHESTRATOR_SKILL_ID
    || ticket.executionId !== executionId) {
    throw new TypeError('invalid ImageGen orchestrator ticket');
  }
  const ticketPath = imagegenOrchestratorTicketPath({ ticketRoot, executionId });
  await writeJsonAtomic(ticketPath, ticket);
  return ticketPath;
};

export const removeImagegenOrchestratorTicket = async ({ ticketRoot, executionId }) => {
  await rm(imagegenOrchestratorTicketPath({ ticketRoot, executionId }), { force: true });
};

export const makeImagegenOrchestratorHandoffText = ({ ticketPath }) => {
  if (typeof ticketPath !== 'string' || !isAbsolute(ticketPath)
    || /[\u0000\r\n]/u.test(ticketPath)) {
    throw new TypeError('ticketPath must be a safe absolute path');
  }
  // Codex deep links normalize escaped Windows backslashes once while loading
  // the composer.  A slash-normalized absolute path preserves exact prompt
  // equality across the deep-link boundary and remains valid on Windows.
  const portableTicketPath = ticketPath.replaceAll('\\', '/');
  return `$ka-imagegen-orchestrator supervisor --ticket ${JSON.stringify(portableTicketPath)}`;
};
