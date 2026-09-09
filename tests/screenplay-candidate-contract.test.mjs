import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';

import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { nativeEntitiesFixture } from './fixtures/screenplay-native-entities.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
const PROMPT_DIRECTORY = join('剧本资产分析', '候选提取');

const createFixture = async (context, runCategoryTurn) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-candidate-contract-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const promptRoot = join(engineRoot, 'assets', PROMPT_DIRECTORY);
  await mkdir(promptRoot, { recursive: true });
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({
    softwareRoot: join(root, 'software'),
    engineRoot
  });
  const controlledTurn = nativeSessionFixture(async (task, input) => {
    if (task.category === 'narrative') return { narrativeEvents: [] };
    const answer = await runCategoryTurn({ ...input, category: task.category }, workspace);
    return { entities: nativeEntitiesFixture(answer.output.candidates, task, input) };
  });
  return {
    root,
    workspace,
    supervisor: createScreenplayPipelineSupervisor({
      workspace,
      runEpisodeSession: controlledTurn
    })
  };
};

const occurrenceFactFor = (invocation, text) => {
  const relativeCharacter = invocation.episode.text.indexOf(text);
  assert.notEqual(relativeCharacter, -1);
  return {
    sceneIndex: invocation.episode.scenes[0].sceneIndex,
    text
  };
};

test('episode candidate keeps locatable occurrence facts while allowing an empty script setting', async (context) => {
  const episodeInputs = [];
  const fixture = await createFixture(context, async (invocation) => {
    episodeInputs.push(structuredClone(invocation.episode));
    return {
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.category === 'people' ? [{
          proposedName: '林默',
          scriptSetting: '',
          occurrenceFacts: [occurrenceFactFor(invocation, '林默推门走进客厅。')]
        }] : []
      },
      toolCalls: []
    };
  });
  const created = await fixture.supervisor.createProject({
    displayName: '候选剧本设定合同',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const result = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-candidate-context'
  });

  assert.equal(episodeInputs.length, 3);
  assert.ok(episodeInputs.every((episode) => (
    JSON.stringify(episode) === JSON.stringify(episodeInputs[0])
  )));
  assert.deepEqual(Object.keys(episodeInputs[0]).sort(), [
    'episodeIndex', 'labelSpan', 'originalLabel', 'scenes', 'sourceSpan', 'text'
  ]);
  const { text: episodeText, ...episodeMetadata } = episodeInputs[0];
  assert.equal(episodeText, '第一集 初见\n第1场 客厅\n林默推门走进客厅。');
  assert.deepEqual(result.episode, episodeMetadata);
  assert.deepEqual(Object.fromEntries(['candidateId', 'episodeIndex', 'category', 'proposedName', 'scriptSetting',
    'sourceFingerprint', 'sourceOrder', 'occurrenceFacts'].map(key => [key, result.candidates[0][key]])), {
    candidateId: 'CAND-EP0001-CHAR-0001',
    episodeIndex: 1,
    category: 'characters',
    proposedName: '林默',
    scriptSetting: '',
    sourceFingerprint: result.sourceFingerprint,
    sourceOrder: 1,
    occurrenceFacts: [{
      sceneIndex: 1,
      sourceSpan: result.candidates[0].occurrenceFacts[0].sourceSpan,
      text: '林默推门走进客厅。'
    }]
  });
  assert.equal(Object.hasOwn(result.candidates[0], 'visualForm'), false);
});

test('episode candidate derives canonical UTF-8 occurrence-fact spans from an exact scene quote', async (context) => {
  const fixture = await createFixture(context, async (invocation) => ({
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      candidates: invocation.category === 'people' ? [{
        proposedName: '林默',
        scriptSetting: '',
        occurrenceFacts: [{
          sceneIndex: invocation.episode.scenes[0].sceneIndex,
          text: '林默推门走进客厅。'
        }]
      }] : []
    },
    toolCalls: []
  }));
  const created = await fixture.supervisor.createProject({
    displayName: '候选证据由服务端定位',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const result = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'derive-evidence-span'
  });

  assert.deepEqual(result.candidates[0].occurrenceFacts[0], {
    sceneIndex: 1,
    sourceSpan: {
      startByte: Buffer.byteLength('第一集 初见\n第1场 客厅\n'),
      endByte: Buffer.byteLength('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    },
    text: '林默推门走进客厅。'
  });
});

test('script setting length uses the JSON Schema Unicode code-point definition', async (context) => {
  const scriptSetting = '🧥'.repeat(3000);
  const fixture = await createFixture(context, async (invocation) => ({
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      candidates: invocation.category === 'people' ? [{
        proposedName: '林默',
        scriptSetting,
        occurrenceFacts: [occurrenceFactFor(invocation, '林默推门走进客厅。')]
      }] : []
    },
    toolCalls: []
  }));
  const created = await fixture.supervisor.createProject({
    displayName: '候选剧本设定 Unicode 长度',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from(`第一集 初见\n第1场 客厅\n${scriptSetting}\n林默推门走进客厅。`)
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const result = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-unicode-appearance'
  });

  assert.equal([...result.candidates[0].scriptSetting].length, 3000);
});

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
