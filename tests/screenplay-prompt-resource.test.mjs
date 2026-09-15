import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';

const PROMPT_DIRECTORY = join('剧本资产分析', '候选提取');

test('prompt loading rejects a linked parent directory outside the editable resource root', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-prompt-parent-link-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sharedAssetsRoot = join(root, 'shared-assets');
  const analysisRoot = join(sharedAssetsRoot, '剧本资产分析');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(analysisRoot, { recursive: true }), mkdir(outside, { recursive: true })]);
  await writeFile(join(outside, 'people.md'), 'outside prompt\n', 'utf8');
  await symlink(outside, join(analysisRoot, '候选提取'), process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'candidate',
    category: 'people'
  }), { code: 'SCREENPLAY_AGENT_PROMPT_UNSAFE' });
});

test('prompt loading binds the opened handle to the validated path across an open race', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-prompt-open-race-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sharedAssetsRoot = join(root, 'shared-assets');
  const promptRoot = join(sharedAssetsRoot, PROMPT_DIRECTORY);
  const outside = join(root, 'outside.md');
  await mkdir(promptRoot, { recursive: true });
  await Promise.all([
    writeFile(join(promptRoot, 'people.md'), 'safe prompt\n', 'utf8'),
    writeFile(outside, 'raced outside prompt\n', 'utf8')
  ]);

  await assert.rejects(readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'candidate',
    category: 'people',
    fileSystem: {
      lstat,
      realpath,
      open: (_target, flags) => open(outside, flags)
    }
  }), { code: 'SCREENPLAY_AGENT_PROMPT_UNSAFE' });
});
