import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './screenplay-resolution.mjs';

const [softwareRoot, engineRoot, projectId, operationId, serializedRunFence] = process.argv.slice(2);
const runFence = JSON.parse(serializedRunFence);
const released = new Promise((resolve) => {
  const onMessage = message => {
    if (message?.type !== 'release') return;
    process.off('message', onMessage); resolve();
  };
  process.on('message', onMessage);
});

const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
const supervisor = createScreenplayPipelineSupervisor({
  workspace,
  runMergeTurn: async (invocation) => {
    if (invocation.forms) return { assessments: invocation.forms.map(form => ({ formId: form.formId,
      status: 'assessed', level: 'general', reason: '在本集出场。', tags: [], focus: '', evidenceIds: form.evidenceIds })),
      links: [], requestedSceneIds: [] };
    if (invocation.phase === 'association_coverage') return coverageAnswerFixture(invocation);
    process.send?.({ type: 'agent_entered' });
    await released;
    return resolutionAnswerFixture(invocation, item => ({ operations: item.candidates.map(candidate => ({
      type: 'group', category: candidate.category, candidateIds: [candidate.candidateId],
      referenceCandidateId: candidate.candidateId, identityCandidateId: candidate.candidateId,
      decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: []
    })) }));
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
} finally {
  if (process.connected) process.disconnect();
}
