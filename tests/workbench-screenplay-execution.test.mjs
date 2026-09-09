import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createWorkbenchSnapshotReader } from '../src/server/workbench-snapshot.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { validateWorkbenchSnapshot } from '../src/ui/services/project-workspace.mjs';
import { callLeasePath } from '../src/server/screenplay-pipeline/run-control-admission.mjs';

for (const ending of ['cancel', 'pause', 'missing-lease', 'replaced-lease']) {
test(`screenplay admission drives the shared monitor through running and ${ending}`, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-monitor-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await mkdir(join(engineRoot, 'assets'), { recursive: true });
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n');
  const workspace = createSoftwareWorkspace({ engineRoot, softwareRoot: join(root, 'software') });
  let entered;
  let release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  context.after(() => release());
  const nativeSession = nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] });
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: async (invocation) => {
      entered();
      await gate;
      return nativeSession(invocation);
    }
  });
  const { projectId } = await supervisor.createProject({ displayName: '运行状态验收',
    screenplay: { filename: 'monitor.txt', buffer: Buffer.from('第一集\n第1场 校园\n林舟走进校园。') }
  });
  await supervisor.start({ projectId });
  const project = await workspace.getProject(projectId);
  const reader = createWorkbenchSnapshotReader(project.projectRoot);
  const extracting = supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'monitor-extract' });
  const settled = extracting.then(value => ({ value }), error => ({ error }));
  await started;
  try {
    const running = await reader.getSnapshot();
    validateWorkbenchSnapshot(running);
    assert.equal(running.pipeline.execution.liveness, 'live');
    assert.equal(running.pipeline.phase, 'analysis');
    assert.equal(running.pipeline.stages.find(stage => stage.id === 'analysis').state, 'active');
    assert.ok(Number.isFinite(Date.parse(running.pipeline.execution.startedAt)));
    assert.doesNotMatch(JSON.stringify(running), /leaseToken|runFence|admissionId/);
    await supervisor.pause({ projectId, operationId: 'monitor-pause' });
    assert.equal((await reader.getSnapshot()).pipeline.execution.liveness, 'live');
    if (ending === 'cancel') {
      await supervisor.cancel({ projectId, operationId: 'monitor-cancel' });
    } else if (ending === 'pause') {
      release();
      await settled;
    } else {
      const status = await supervisor.getStatus({ projectId });
      const leasePath = callLeasePath(project.projectRoot, status.run.activeCalls[0].admissionId);
      if (ending === 'missing-lease') await rm(leasePath);
      else {
        const lease = JSON.parse(await readFile(leasePath, 'utf8'));
        await writeFile(leasePath, JSON.stringify({ ...lease, token: 'replacement-owner' }));
      }
    }
    const ended = await reader.getSnapshot();
    validateWorkbenchSnapshot(ended);
    assert.equal(ended.pipeline.execution.liveness, ending === 'replaced-lease' ? 'unknown' : 'stopped');
    assert.equal(ended.pipeline.execution.resumable, ['pause', 'missing-lease'].includes(ending));
  } finally {
    release();
    await settled;
  }
});
}
