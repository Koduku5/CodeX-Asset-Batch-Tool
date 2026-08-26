import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCodexProjectWorkspaceMaterializer } from '../src/server/codex-project-workspace.mjs';

test('ImageGen sessions share one project-named Codex workspace with an isolated Skill copy', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-codex-project-workspace-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project-a');
  await mkdir(path.join(projectRoot, '.ka'), { recursive: true });
  const materialize = createCodexProjectWorkspaceMaterializer({
    softwareSkillsRoot: path.resolve('skills')
  });

  const workspace = await materialize({
    projectId: 'project-a',
    projectName: '雾都档案',
    projectRoot
  });
  assert.equal(path.basename(workspace), '雾都档案');
  const skillRoot = path.join(workspace, '.agents', 'skills', 'ka-imagegen-orchestrator');
  assert.match(await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8'), /name: ka-imagegen-orchestrator/u);
  assert.deepEqual((await readdir(path.join(skillRoot, 'references'))).sort(), [
    'gallery-worker.md', 'supervisor.md', 'ticket-contract.md', 'worker.md'
  ]);
  assert.deepEqual((await readdir(path.join(skillRoot, 'scripts'))).sort(), [
    'invoke-managed-session.ps1', 'invoke-worker.ps1', 'managed-session-gateway.mjs',
    'ticket-contract.psm1', 'validate-ticket.ps1'
  ]);
  const marker = JSON.parse(await readFile(path.join(workspace, '.ka-imagegen-project.json'), 'utf8'));
  assert.equal(marker.projectId, 'project-a');
  assert.equal(marker.projectName, '雾都档案');

  await writeFile(path.join(skillRoot, 'obsolete.md'), 'stale', 'utf8');
  const refreshed = await materialize({
    projectId: 'project-a',
    projectName: '雾都档案',
    projectRoot
  });
  assert.equal(refreshed, workspace);
  assert.deepEqual((await readdir(skillRoot)).sort(), ['SKILL.md', 'agents', 'references', 'scripts']);
});
