import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';

const [softwareRoot, engineRoot, projectId, operationId, serializedRunFence] = process.argv.slice(2);
const runFence = JSON.parse(serializedRunFence);
const released = new Promise((resolve) => {
  process.on('message', (message) => {
    if (message?.type === 'release') resolve();
  });
});
const operationsFor = (invocation) => [{
  type: 'group',
  category: 'characters',
  candidateIds: ['CAND-EP0001-CHAR-0001'],
  referenceCandidateId: 'CAND-EP0001-CHAR-0001',
  reviewReasons: [],
  inputFingerprint: invocation.inputFingerprint,
  rulesFingerprint: invocation.rules.fingerprint
}, {
  type: 'group',
  category: 'props',
  candidateIds: ['CAND-EP0001-PROP-0001'],
  referenceCandidateId: 'CAND-EP0001-PROP-0001',
  reviewReasons: [],
  inputFingerprint: invocation.inputFingerprint,
  rulesFingerprint: invocation.rules.fingerprint
}];

const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
const supervisor = createScreenplayPipelineSupervisor({
  workspace,
  runMergeTurn: async (invocation) => {
    process.send?.({ type: 'agent_entered' });
    await released;
    return { operations: operationsFor(invocation) };
  }
});

try {
  const result = await supervisor.mergeFirstBlock({
    projectId,
    operationId,
    expectedPredecessor: null,
    expectedRunFence: runFence
  });
  process.send?.({ type: 'fulfilled', result });
} catch (error) {
  process.send?.({ type: 'rejected', code: error?.code, message: error?.message });
}
