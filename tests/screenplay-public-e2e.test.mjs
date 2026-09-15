import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { nativeEntitiesFixture } from './fixtures/screenplay-native-entities.mjs';
import { resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createPrototypeServer } from '../src/server/server.mjs';
import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { readCurrentFormalAssetRecords } from '../engine/scripts/lib/image_queue_asset_source.mjs';
import { EXTERNAL_ASSET_SHEET_ORDER } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';

const engineRoot = resolve(process.cwd(), 'engine');
const SCREENPLAY = [
  '第一集 初见',
  '第1场 客厅',
  '林默走进客厅。',
  '第二集 雨夜',
  '第1场 门廊',
  '林默站在门廊听雨。',
  '第三集 清晨',
  '第1场 天台',
  '林默在天台迎接清晨。'
].join('\n');

const jsonRequest = async (baseUrl, pathname, init = {}) => {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: { accept: 'application/json', ...(init.headers ?? {}) }
  });
  const body = await response.json();
  assert.equal(response.status >= 200 && response.status < 300, true, JSON.stringify(body));
  assert.equal(body.ok, true, JSON.stringify(body));
  return body.data;
};

const postJson = (baseUrl, pathname, body = null) => jsonRequest(baseUrl, pathname, {
  method: 'POST',
  ...(body === null ? {} : {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
});

const byteSpanFor = (episode, text) => {
  const characterOffset = episode.text.indexOf(text);
  assert.notEqual(characterOffset, -1);
  const startByte = episode.sourceSpan.startByte
    + Buffer.byteLength(episode.text.slice(0, characterOffset), 'utf8');
  const endByte = startByte + Buffer.byteLength(text, 'utf8');
  const scene = episode.scenes.find(({ sourceSpan }) => (
    startByte >= sourceSpan.startByte && endByte <= sourceSpan.endByte
  ));
  assert.ok(scene);
  return { sceneIndex: scene.sceneIndex, text };
};

const worldCapability = (model) => {
  const contract = {
    model,
    contractRevision: 'app-server-model-capability-v1',
    tokenizerFingerprint: 'e'.repeat(64),
    contextWindowTokens: 32_768,
    outputReservationTokens: 4_096
  };
  return {
    ...contract,
    capabilityFingerprint: createHash('sha256')
      .update('ka-world-model-capability-v1\0', 'utf8')
      .update(JSON.stringify(contract), 'utf8')
      .digest('hex')
  };
};

const allFilesBelow = async (root) => {
  const files = [];
  const visit = async (directory) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) files.push(target);
    }
  };
  await visit(root);
  return files.sort();
};

test('public screenplay and production workbench routes publish a real short script to Excel', async (context) => {
  const softwareRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-public-e2e-'));
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const activeTurns = new Set();
  const turnEvents = [];
  const extractionTasks = [];
  let sequence = 0;
  const withTrackedTurn = async (kind, invocation, operation) => {
    sequence += 1;
    const threadId = `${kind}-thread-${sequence}`;
    const turnId = `${kind}-turn-${sequence}`;
    const key = `${threadId}\0${turnId}`;
    activeTurns.add(key);
    turnEvents.push(['started', kind, threadId, turnId]);
    try {
      return await operation({ threadId, turnId });
    } finally {
      activeTurns.delete(key);
      turnEvents.push(['settled', kind, threadId, turnId]);
    }
  };
  const screenplayCodexTurnPorts = {
    runEpisodeSession: nativeSessionFixture((task, input) => withTrackedTurn('candidate', input, async () => {
      extractionTasks.push([input.episodeIndex, task.category]);
      const rows = task.category === 'people' && input.episodeIndex === 1 ? [{ proposedName: '林默',
        scriptSetting: '', occurrenceFacts: [byteSpanFor(input.episode, '林默')] }]
        : task.category === 'scenes' ? input.episode.structure.scenes.map(scene => {
          const source = input.episode.scenes.find(item => item.sceneIndex === scene.sceneIndex);
          const text = Buffer.from(input.episode.text).subarray(
            source.sourceSpan.startByte - input.episode.sourceSpan.startByte,
            source.sourceSpan.endByte - input.episode.sourceSpan.startByte
          ).toString('utf8');
          return { proposedName: scene.location, scriptSetting: scene.location,
            occurrenceFacts: [{ sceneIndex: scene.sceneIndex, text }] };
        }) : [];
      return { entities: nativeEntitiesFixture(rows, task, input) };
    })),
    runMergeTurn: (invocation, control) => withTrackedTurn('merge', invocation, async identity => {
      if (invocation.forms) return { assessments: invocation.forms.map(form => ({ formId: form.formId,
        status: 'assessed', level: 'general', reason: '人物在三集连续出现。', tags: [], focus: '',
        evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
      await control.recordInvocationIdentity(identity);
      return resolutionAnswerFixture(invocation, input => ({ operations: input.candidates.length ? [{
        type: 'group', category: 'characters', candidateIds: input.candidates.map(c => c.candidateId),
        referenceCandidateId: input.candidates[0].candidateId, identityCandidateId: input.candidates[0].candidateId,
        entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [],
        inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint
      }] : [] }));
    }),
    interruptProjectTurns: async () => [],
    resolveWorldModelCapability: async ({ model }) => worldCapability(model),
    measureWorldInvocation: async ({ model, capabilityFingerprint }) => ({
      model,
      capabilityFingerprint,
      certainty: 'upper_bound',
      inputTokensUpperBound: 2_048
    }),
    runWorldTurn: (invocation) => withTrackedTurn('world', invocation, async (identity) => {
      await invocation.recordInvocationIdentity({
        ...identity,
        threadMode: 'new_thread'
      });
      return {
        status: 'completed',
        ...identity,
        threadMode: 'new_thread',
        output: { genre: '现代悬疑', content: '三集故事发生在同一座临海城市。' },
        toolCalls: []
      };
    }),
    runProductionNoteTurn: (invocation) => withTrackedTurn(
      'production-note', invocation, async (identity) => {
        await invocation.recordInvocationIdentity(identity);
        return {
          ...identity,
          output: { productionNotes: `${invocation.input.assetName}：统一黑发、深色风衣造型。` },
          toolCalls: []
        };
      }
    )
  };
  const server = createPrototypeServer({
    softwareMode: true,
    softwareRoot,
    engineRoot,
    imagegenProductionEnabled: false,
    screenplayCodexTurnPorts
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    await server.shutdownTasks?.();
    server.closeIdleConnections?.();
    if (server.listening) {
      await new Promise((resolveClose, rejectClose) => server.close((error) => (
        error ? rejectClose(error) : resolveClose()
      )));
    }
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const screenplayBytes = Buffer.from(SCREENPLAY, 'utf8');
  const project = await jsonRequest(baseUrl, '/api/projects/from-screenplay', {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(screenplayBytes.length),
      'x-ka-display-name': encodeURIComponent('三集公共接缝验收'),
      'x-ka-filename': encodeURIComponent('三集剧本测试.txt')
    },
    body: screenplayBytes
  });

  const started = await postJson(
    baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline/start`
  );
  assert.equal(started.episodes.length, 3);
  await postJson(baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline/schedule`, {
    operationId: 'public-e2e-schedule'
  });
  const review = await postJson(
    baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline/review`
  );
  assert.deepEqual(review.unresolvedCases, []);
  assert.equal(review.draft.assets.length, 4);
  await postJson(baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline/review/seal`, {
    operationId: 'public-e2e-review-seal',
    sourceRevision: review.draft.reference
  });
  await jsonRequest(baseUrl, `/api/projects/${project.projectId}/production-workbench/index`);
  let production = await jsonRequest(
    baseUrl, `/api/projects/${project.projectId}/production-workbench/status`
  );
  await postJson(
    baseUrl,
    `/api/projects/${project.projectId}/production-workbench/production/generate`,
    { expectedRevision: production.production.revision, operationId: 'public-e2e-generate' }
  );
  for (let attempt = 0; attempt < 600; attempt += 1) {
    production = await jsonRequest(
      baseUrl, `/api/projects/${project.projectId}/production-workbench/status`
    );
    if (!production.active && production.production.phase === 'editing'
      && production.production.progress.completed === production.production.progress.total) break;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  assert.equal(production.active, false);
  assert.equal(production.production.phase, 'editing');
  assert.equal(production.production.progress.completed, production.production.progress.total);
  const locked = await postJson(
    baseUrl,
    `/api/projects/${project.projectId}/production-workbench/production/lock`,
    { expectedRevision: production.production.revision, operationId: 'public-e2e-lock' }
  );
  assert.equal(locked.lock.state, 'published');
  assert.equal(locked.lock.result.assetCount, 4);

  const projectRoot = join(softwareRoot, 'workspace', 'projects', project.projectId);
  const screenplayRoot = projectOwnerPath(projectRoot, 'screenplay');
  const storage = currentScreenplayStoragePaths(screenplayRoot);
  const formal = JSON.parse(await readFile(storage.formalAssets, 'utf8'));
  assert.equal(formal.assets.length, 4);
  assert.match(formal.assets[0].productionNotes, /统一黑发/u);
  const downstream = await readCurrentFormalAssetRecords(
    screenplayRoot,
    EXTERNAL_ASSET_SHEET_ORDER
  );
  assert.equal(
    [...downstream.recordsBySheet.values()].flat().length,
    formal.assets.length
  );
  assert.equal((await stat(join(projectRoot, '输出', '剧本资产制表.xlsx'))).isFile(), true);

  const published = await jsonRequest(
    baseUrl, `/api/projects/${project.projectId}/production-workbench/status`
  );
  assert.equal(published.production.lock.state, 'published');
  assert.equal(published.production.lock.result.assetCount, locked.lock.result.assetCount);
  assert.equal(published.production.lock.result.formalAssetsSha256, locked.lock.result.formalAssetsSha256);
  assert.equal(published.production.lock.result.workbookSha256, locked.lock.result.workbookSha256);
  assert.equal(activeTurns.size, 0);
  assert.equal(extractionTasks.length, 12, 'three episodes each execute four native extraction tasks exactly once');
  assert.equal(turnEvents.filter(([event]) => event === 'started').length,
    turnEvents.filter(([event]) => event === 'settled').length);
  assert.deepEqual(await allFilesBelow(join(screenplayRoot, '.runtime', 'locks')), []);
  assert.deepEqual(await allFilesBelow(join(screenplayRoot, '.runtime', 'transactions')), []);
  assert.equal((await allFilesBelow(join(screenplayRoot, '出图'))).some((file) => (
    /队列\.json$/u.test(file)
  )), false, 'Excel 交付不得自动建立或执行出图队列');
});
