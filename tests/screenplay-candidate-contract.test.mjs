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

const CATEGORIES = ['characters', 'extras', 'scenes', 'props', 'creatures'];
const PROMPT_DIRECTORY = join('剧本资产分析', '候选提取');

const createFixture = async (context, runCategoryTurn) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-candidate-contract-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const promptRoot = join(engineRoot, 'assets', PROMPT_DIRECTORY);
  await mkdir(promptRoot, { recursive: true });
  await Promise.all(CATEGORIES.map((category) => (
    writeFile(join(promptRoot, `${category}.md`), `${category} prompt v1\n`, 'utf8')
  )));
  const workspace = createSoftwareWorkspace({
    softwareRoot: join(root, 'software'),
    engineRoot
  });
  const controlledTurn = async (invocation) => {
    const identity = {
      threadId: `${invocation.category}-${invocation.attempt}-thread`,
      turnId: `${invocation.category}-${invocation.attempt}-turn`
    };
    await invocation.recordAttemptIdentity(identity);
    try {
      return { ...identity, ...await runCategoryTurn(invocation, workspace) };
    } catch (error) {
      Object.assign(error, identity);
      throw error;
    }
  };
  return {
    root,
    workspace,
    supervisor: createScreenplayPipelineSupervisor({
      workspace,
      runCategoryTurn: controlledTurn
    })
  };
};

const evidenceFor = (invocation, text) => {
  const relativeCharacter = invocation.episode.text.indexOf(text);
  assert.notEqual(relativeCharacter, -1);
  const startByte = invocation.episode.sourceSpan.startByte
    + Buffer.byteLength(invocation.episode.text.slice(0, relativeCharacter));
  return {
    sceneIndex: invocation.episode.scenes[0].sceneIndex,
    startByte,
    endByte: startByte + Buffer.byteLength(text),
    text
  };
};

test('episode candidate keeps locatable appearances while allowing an empty appearance setting', async (context) => {
  const episodeInputs = [];
  const fixture = await createFixture(context, async (invocation) => {
    episodeInputs.push(structuredClone(invocation.episode));
    return {
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.category === 'characters' ? [{
          proposedName: '林默',
          appearanceSetting: '',
          evidence: [evidenceFor(invocation, '林默推门走进客厅。')]
        }] : []
      },
      toolCalls: []
    };
  });
  const created = await fixture.supervisor.createProject({
    displayName: '候选外观设定合同',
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

  assert.equal(episodeInputs.length, 5);
  assert.ok(episodeInputs.every((episode) => (
    JSON.stringify(episode) === JSON.stringify(episodeInputs[0])
  )));
  assert.deepEqual(Object.keys(episodeInputs[0]).sort(), [
    'episodeIndex', 'labelSpan', 'originalLabel', 'scenes', 'sourceSpan', 'text'
  ]);
  assert.deepEqual(result.episode, episodeInputs[0]);
  assert.deepEqual(result.candidates[0], {
    candidateId: 'CAND-EP0001-CHAR-0001',
    episodeIndex: 1,
    category: 'characters',
    proposedName: '林默',
    appearanceSetting: '',
    sourceFingerprint: result.sourceFingerprint,
    sourceOrder: 1,
    evidence: [{
      sceneIndex: 1,
      sourceSpan: result.candidates[0].evidence[0].sourceSpan,
      text: '林默推门走进客厅。'
    }]
  });
  assert.equal(Object.hasOwn(result.candidates[0], 'visualForm'), false);
});

test('episode candidate derives canonical UTF-8 evidence spans from an exact scene quote', async (context) => {
  const fixture = await createFixture(context, async (invocation) => ({
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      candidates: invocation.category === 'characters' ? [{
        proposedName: '林默',
        appearanceSetting: '',
        evidence: [{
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

  assert.deepEqual(result.candidates[0].evidence[0], {
    sceneIndex: 1,
    sourceSpan: {
      startByte: Buffer.byteLength('第一集 初见\n第1场 客厅\n'),
      endByte: Buffer.byteLength('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    },
    text: '林默推门走进客厅。'
  });
});

test('appearance setting length uses the JSON Schema Unicode code-point definition', async (context) => {
  const appearanceSetting = '🧥'.repeat(3000);
  const fixture = await createFixture(context, async (invocation) => ({
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      candidates: invocation.category === 'characters' ? [{
        proposedName: '林默',
        appearanceSetting,
        evidence: [evidenceFor(invocation, '林默推门走进客厅。')]
      }] : []
    },
    toolCalls: []
  }));
  const created = await fixture.supervisor.createProject({
    displayName: '候选外观 Unicode 长度',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const result = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-unicode-appearance'
  });

  assert.equal([...result.candidates[0].appearanceSetting].length, 3000);
});

test('every category attempt rereads the editable prompt without persisting a prompt version', async (context) => {
  const seenCharacterPrompts = [];
  const fixture = await createFixture(context, async (invocation, workspace) => {
    if (invocation.category === 'characters') {
      seenCharacterPrompts.push(invocation.prompt);
      if (invocation.attempt === 1) {
        await writeFile(
          join(workspace.sharedAssetsRoot, PROMPT_DIRECTORY, 'characters.md'),
          'characters prompt v2\n',
          'utf8'
        );
        const failure = new Error('retry with edited prompt');
        failure.code = 'CONTROLLED_RETRY';
        throw failure;
      }
    }
    return {
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    };
  });
  const created = await fixture.supervisor.createProject({
    displayName: '候选提示实时读取',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 初见\n第1场 客厅\n林默推门走进客厅。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const result = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-live-prompt'
  });

  assert.deepEqual(seenCharacterPrompts, ['characters prompt v1\n', 'characters prompt v2\n']);
  assert.ok(result.checkpoints.every((checkpoint) => (
    !Object.keys(checkpoint).some((key) => /prompt|templateRevision/iu.test(key))
  )));
  const projectRoot = join(fixture.workspace.projectsRoot, created.projectId);
  const stored = JSON.parse(await readFile(join(
    currentScreenplayStoragePaths(projectOwnerPath(projectRoot, 'screenplay')).coreferenceCandidates,
    '第0001集.json'
  ), 'utf8'));
  assert.ok(!JSON.stringify(stored).includes('prompt v'));
});

test('prompt loading rejects a linked parent directory outside the editable resource root', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-prompt-parent-link-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const sharedAssetsRoot = join(root, 'shared-assets');
  const analysisRoot = join(sharedAssetsRoot, '剧本资产分析');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(analysisRoot, { recursive: true }), mkdir(outside, { recursive: true })]);
  await writeFile(join(outside, 'characters.md'), 'outside prompt\n', 'utf8');
  await symlink(outside, join(analysisRoot, '候选提取'), process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'candidate',
    category: 'characters'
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
    writeFile(join(promptRoot, 'characters.md'), 'safe prompt\n', 'utf8'),
    writeFile(outside, 'raced outside prompt\n', 'utf8')
  ]);

  await assert.rejects(readScreenplayAgentPrompt({
    sharedAssetsRoot,
    task: 'candidate',
    category: 'characters',
    fileSystem: {
      lstat,
      realpath,
      open: (_target, flags) => open(outside, flags)
    }
  }), { code: 'SCREENPLAY_AGENT_PROMPT_UNSAFE' });
});
