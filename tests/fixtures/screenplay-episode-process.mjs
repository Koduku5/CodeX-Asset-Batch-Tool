import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';

const [softwareRoot, engineRoot, projectId, operationId] = process.argv.slice(2);
process.on('message', (message) => {
  if (message?.type === 'crash') process.exit(86);
});
const supervisor = createScreenplayPipelineSupervisor({
  workspace: createSoftwareWorkspace({ softwareRoot, engineRoot }),
  runEpisodeSession: async (invocation) => {
    const parentThreadId = 'crashed-parent-thread';
    const session = { ...structuredClone(invocation.session), parentThreadId,
      turns: [{ threadId: parentThreadId, turnId: 'crashed-parent-turn', status: 'inProgress' }],
      children: invocation.tasks.map(task => ({ threadId: `crashed-${task.category}-thread`,
        parentThreadId, agentPath: `/root/${task.category}`,
        turns: [{ threadId: `crashed-${task.category}-thread`, turnId: `crashed-${task.category}-turn`, status: 'inProgress' }] })) };
    await invocation.recordSession(session);
    for (const turn of [...session.turns, ...session.children.flatMap(child => child.turns)]) {
      await invocation.recordInvocationIdentity({ threadId: turn.threadId, turnId: turn.turnId });
    }
    process.send?.({ type: 'turns_started' });
    await new Promise(() => {});
  }
});

await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId });
