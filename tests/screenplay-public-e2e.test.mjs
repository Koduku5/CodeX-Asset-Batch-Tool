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

test('public screenplay route completes the real short-script seam at Excel and leaves no active work', async (context) => {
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
    runEpisodeSession: null,
    runCategoryTurn: (invocation) => withTrackedTurn('candidate', invocation, async (identity) => {
      await invocation.recordAttemptIdentity(identity);
      extractionTasks.push([invocation.episodeIndex, invocation.category]);
      if (invocation.category === 'narrative') {
        assert.equal(Object.hasOwn(invocation.outputSchema.properties, 'entities'), false);
        assert.doesNotMatch(invocation.prompt, /同时返回 narrativeEvents|entityIndex 引用本次 entities|本次仅提取资产/u);
        assert.match(invocation.prompt, /剧情事件/u);
      } else {
        assert.equal(Object.hasOwn(invocation.outputSchema.properties, 'narrativeEvents'), false);
        assert.match(invocation.prompt, /本次仅提取资产|occurrenceFacts/u);
        assert.doesNotMatch(invocation.prompt, /同时返回 narrativeEvents/u);
      }
      const candidates = invocation.category === 'characters' ? [{
        proposedName: '林默',
        scriptSetting: '',
        occurrenceFacts: [byteSpanFor(invocation.episode, '林默')]
      }] : [];
      return {
        ...identity,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          ...(invocation.category === 'narrative' ? { narrativeEvents: [] } : { entities: candidates.map((candidate) => ({ name: candidate.proposedName, aliases: [],
            evidence: candidate.occurrenceFacts, visualForms: [{ proposedName: candidate.proposedName,
              scriptSetting: candidate.scriptSetting, evidence: candidate.occurrenceFacts, occurrenceFacts: candidate.occurrenceFacts }] })) })
        },
        toolCalls: []
      };
    }),
    runMergeTurn: (invocation, control) => withTrackedTurn('merge', invocation, async (identity) => {
      await control.recordInvocationIdentity(identity);
      const candidates = invocation.candidates;
      return {
        operations: candidates.length === 0 ? [] : [{
          type: 'group',
          category: 'characters',
          candidateIds: candidates.map(({ candidateId }) => candidateId),
          referenceCandidateId: candidates[0].candidateId,
          identityCandidateId: candidates[0].candidateId,
          entityId: '', visualId: '', visualVersion: 0, decision: 'new',
          reviewReasons: [],
          inputFingerprint: invocation.inputFingerprint,
          rulesFingerprint: invocation.rulesFingerprint
        }]
      };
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
  assert.equal(review.draft.assets.length, 1);
  await postJson(baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline/review/seal`, {
    operationId: 'public-e2e-review-seal',
    sourceRevision: review.draft.reference
  });
  const finished = await postJson(
    baseUrl,
    `/api/projects/${project.projectId}/screenplay-pipeline/finish`,
    { operationId: 'public-e2e-finish' }
  );
  assert.equal(finished.completed, true);
  assert.equal(finished.excel.assetCount, 1);

  const projectRoot = join(softwareRoot, 'workspace', 'projects', project.projectId);
  const screenplayRoot = projectOwnerPath(projectRoot, 'screenplay');
  const storage = currentScreenplayStoragePaths(screenplayRoot);
  const formal = JSON.parse(await readFile(storage.formalAssets, 'utf8'));
  assert.equal(formal.assets.length, 1);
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

  const status = await jsonRequest(
    baseUrl, `/api/projects/${project.projectId}/screenplay-pipeline`
  );
  assert.equal(status.run.lifecycle, 'completed');
  assert.equal(status.run.completion.assetCount, 1);
  assert.equal(status.run.completion.workbookSha256, finished.excel.workbookSha256);
  assert.deepEqual(status.run.activeCalls, []);
  const replayedExcel = await postJson(
    baseUrl,
    `/api/projects/${project.projectId}/screenplay-pipeline/excel`,
    { operationId: 'public-e2e-finish:excel' }
  );
  assert.deepEqual(replayedExcel, finished.excel);
  const rejectedPause = await fetch(
    `${baseUrl}/api/projects/${project.projectId}/screenplay-pipeline/pause`,
    {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ operationId: 'public-e2e-pause-after-complete' })
    }
  );
  const rejectedPauseBody = await rejectedPause.json();
  assert.equal(rejectedPause.status, 409);
  assert.equal(rejectedPauseBody.error.code, 'SCREENPLAY_RUN_OPERATION_CONFLICT');
  assert.equal(activeTurns.size, 0);
  assert.equal(extractionTasks.length, 18, 'three episodes each execute six extraction tasks exactly once');
  assert.deepEqual(extractionTasks.filter(([, category]) => category === 'narrative')
    .map(([episode]) => episode).sort(), [1, 2, 3]);
  assert.equal(turnEvents.filter(([event]) => event === 'started').length,
    turnEvents.filter(([event]) => event === 'settled').length);
  assert.deepEqual(await allFilesBelow(join(screenplayRoot, '.runtime', 'locks')), []);
  assert.deepEqual(await allFilesBelow(join(screenplayRoot, '.runtime', 'transactions')), []);
  assert.equal((await allFilesBelow(join(screenplayRoot, '出图'))).some((file) => (
    /队列\.json$/u.test(file)
  )), false, 'Excel 交付不得自动建立或执行出图队列');
});
