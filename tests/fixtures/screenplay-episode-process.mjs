import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';

const [softwareRoot, engineRoot, projectId, operationId] = process.argv.slice(2);
let started = 0;
process.on('message', (message) => {
  if (message?.type === 'crash') process.exit(86);
});
const supervisor = createScreenplayPipelineSupervisor({
  workspace: createSoftwareWorkspace({ softwareRoot, engineRoot }),
  runCategoryTurn: async (invocation) => {
    const identity = {
      threadId: `crashed-${invocation.category}-thread`,
      turnId: `crashed-${invocation.category}-turn`
    };
    await invocation.recordAttemptIdentity(identity);
    started += 1;
    if (started === 5) process.send?.({ type: 'turns_started' });
    await new Promise(() => {});
  }
});

await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId });
