import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PendingAssetAdapter,
  PendingAssetAdapterError
} from '../src/ui/services/pending-asset-adapter.mjs';

const asset = {
  assetId: 'CHAR-001-EP1',
  assetName: '赵媛',
  aliases: ['赵总'],
  faction: '启明集团｜管理层',
  scriptSetting: '第 1 集出场。',
  firstRequiredEpisode: 1,
  firstRequiredOrder: 1
};
const item = {
  pendingId: 'PENDING-CHAR-0123456789abcdef',
  status: 'pending',
  candidate: '《那时的我们》项目赵总',
  proposedCategory: 'characters',
  firstRequiredEpisode: 30,
  firstRequiredOrder: 4,
  issue: '称呼冲突',
  conflicts: [{ assetId: asset.assetId, assetName: asset.assetName, sharedValue: '赵总' }],
  comparisons: [{
    candidateId: 'EP0001-CHAR-C0001', category: 'characters', candidate: '赵媛',
    episode: 1, firstRequiredOrder: 1, assetId: asset.assetId, draftAsset: asset,
    caseIds: [`CASE-${'d'.repeat(16)}`, `RCASE-${'e'.repeat(16)}`], sharedValues: ['赵总'],
    retrievalChannels: [{ channel: 'name_alias', score: 100, matches: [['赵总']] }],
    currentEvidence: [{ blockId: 'EP0030-B00001', text: '项目赵总来到现场。' }],
    peerEvidence: [{ blockId: 'EP0001-B00001', text: '赵媛被称为赵总。' }]
  }],
  draftAsset: { ...asset, assetName: '《那时的我们》项目赵总', firstRequiredEpisode: 30, firstRequiredOrder: 4 }
};
const futureItem = {
  pendingId: 'PENDING-CHAR-fedcba9876543210',
  status: 'resolved',
  decision: 'independent',
  candidate: '年轻韩烈',
  proposedCategory: 'characters',
  firstRequiredEpisode: 18,
  firstRequiredOrder: 2,
  conflicts: [],
  draftAsset: {
    assetName: '年轻韩烈', aliases: ['疤脸男人'], faction: '求生者｜玩家',
    scriptSetting: '脸上有疤。', firstRequiredEpisode: 18, firstRequiredOrder: 2
  },
  finalAsset: {
    assetName: '年轻韩烈', aliases: ['疤脸男人'], faction: '求生者｜玩家',
    scriptSetting: '脸上有疤。', firstRequiredEpisode: 18, firstRequiredOrder: 2
  }
};
const state = {
  version: 1,
  projectId: 'project-a',
  ready: true,
  analysisComplete: true,
  overviewComplete: true,
  sourceManifest: [{ name: '测试剧本.txt', size: 12, sha256: 'a'.repeat(64) }],
  worldOverviewFingerprint: 'b'.repeat(64),
  decisionRevision: 'c'.repeat(64),
  pendingCount: 1,
  decidedCount: 0,
  items: [item, futureItem],
  targets: [
    { targetKind: 'asset', category: 'characters', assetId: asset.assetId, assetName: asset.assetName, record: asset },
    {
      targetKind: 'pending', category: 'characters', pendingId: futureItem.pendingId,
      assetName: futureItem.finalAsset.assetName, record: futureItem.finalAsset
    }
  ]
};
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' }
});

test('pending asset adapter binds reads and decisions to the selected project', async () => {
  const calls = [];
  const adapter = new PendingAssetAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'POST') {
        return response({ ok: true, data: { projectId: 'project-a', ok: true, finalized: false, remaining: 1 } });
      }
      return response({ ok: true, data: state });
    }
  });
  const loaded = await adapter.getState({ projectId: 'project-a' });
  assert.equal(loaded.items[0].candidate, item.candidate);
  assert.deepEqual(loaded.items[0].comparisons[0].caseIds, item.comparisons[0].caseIds);
  assert.equal(loaded.items[0].comparisons[0].peerEvidence[0].text, '赵媛被称为赵总。');
  assert.equal(loaded.targets[0].targetKind, 'asset');
  assert.equal(loaded.targets[1].targetKind, 'pending');
  assert.equal(Object.hasOwn(loaded.targets[1], 'assetId'), false);
  const receipt = await adapter.resolve({
    projectId: 'project-a',
    operation: 'save',
    pendingId: item.pendingId,
    decision: 'exclude',
    resolution: '人工排除',
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  });
  assert.equal(receipt.finalized, false);
  assert.equal(calls[0].url, '/api/projects/project-a/pending-assets');
  assert.equal(calls[1].url, '/api/projects/project-a/pending-assets/resolve');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    operation: 'save',
    pendingId: item.pendingId,
    decision: 'exclude',
    resolution: '人工排除',
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  });
});

test('pending asset adapter rejects malformed identity comparison evidence', async () => {
  const malformed = structuredClone(state);
  malformed.items[0].comparisons[0].peerEvidence[0].blockId = '伪造证据';
  const adapter = new PendingAssetAdapter({
    fetchImpl: async () => response({ ok: true, data: malformed })
  });
  await assert.rejects(
    adapter.getState({ projectId: 'project-a' }),
    (error) => error instanceof PendingAssetAdapterError && error.code === 'INVALID_RESPONSE'
  );
});

test('pending asset adapter rejects script-owned IDs in a future pending target', async () => {
  const malformed = structuredClone(state);
  malformed.targets[1].record.entityId = 'ENTITY-999999';
  const adapter = new PendingAssetAdapter({
    fetchImpl: async () => response({ ok: true, data: malformed })
  });
  await assert.rejects(
    adapter.getState({ projectId: 'project-a' }),
    (error) => error instanceof PendingAssetAdapterError && error.code === 'INVALID_RESPONSE'
  );
});

test('pending asset adapter rejects unsafe projects and crossed receipts', async () => {
  const expectCode = async (promise, code) => assert.rejects(promise, (error) => {
    assert.equal(error instanceof PendingAssetAdapterError, true);
    assert.equal(error.code, code);
    return true;
  });
  const adapter = new PendingAssetAdapter({
    fetchImpl: async () => response({ ok: true, data: { projectId: 'project-b', ok: true, finalized: true } })
  });
  await expectCode(adapter.getState({ projectId: '../project' }), 'INVALID_PROJECT_ID');
  await expectCode(adapter.resolve({ projectId: 'project-a', operation: 'finalize' }), 'PROJECT_MISMATCH');
});

test('pending asset adapter keeps formal and pending target IDs mutually exclusive', async () => {
  const calls = [];
  const adapter = new PendingAssetAdapter({
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return response({ ok: true, data: { projectId: 'project-a', ok: true, finalized: false } });
    }
  });
  const expected = {
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  };
  await adapter.resolve({
    projectId: 'project-a', operation: 'save', pendingId: item.pendingId,
    decision: 'merge', resolution: '复用未来资产', targetPendingId: futureItem.pendingId,
    ...expected
  });
  await adapter.resolve({
    projectId: 'project-a', operation: 'save', pendingId: item.pendingId,
    decision: 'new_form', resolution: '同实体新形态', targetAssetId: asset.assetId,
    finalAsset: futureItem.finalAsset, ...expected
  });
  assert.equal(Object.hasOwn(calls[0], 'finalAsset'), false);
  assert.equal(calls[1].decision, 'new_form');
  await assert.rejects(
    adapter.resolve({
      projectId: 'project-a', operation: 'save', pendingId: item.pendingId,
      decision: 'merge', resolution: '混用目标', targetAssetId: asset.assetId,
      targetPendingId: futureItem.pendingId, ...expected
    }),
    (error) => error instanceof PendingAssetAdapterError && error.code === 'INVALID_DECISION'
  );
  await assert.rejects(
    adapter.resolve({
      projectId: 'project-a', operation: 'save', pendingId: item.pendingId,
      decision: 'new_form', resolution: '伪造实体编号', targetAssetId: asset.assetId,
      finalAsset: { ...futureItem.finalAsset, entityId: 'ENTITY-999999' }, ...expected
    }),
    (error) => error instanceof PendingAssetAdapterError && error.code === 'INVALID_RESPONSE'
  );
});

test('pending asset adapter accepts a controlled reviewCase and submits only saved option ids', async () => {
  const controlled = structuredClone(state);
  controlled.items = [{
    pendingId: 'PENDING-CASE-0123456789abcdef', status: 'pending', candidate: '老周、周炎',
    proposedCategory: 'characters', firstRequiredEpisode: 1, firstRequiredOrder: 1,
    conflicts: [], draftAsset: {
      assetName: '老周', aliases: ['周炎'], faction: '未明确｜未明确',
      scriptSetting: '两处称呼可能指向同一人。', firstRequiredEpisode: 1, firstRequiredOrder: 1
    },
    reviewCase: {
      reviewCaseId: 'review:identity:RC-0001', kind: 'identity', status: 'pending',
      question: '这些出现和称呼，是同一个人吗？', currentResult: '系统当前分为两个实体。',
      proposedCategory: 'characters',
      participants: [{
        objectId: 'SUB-1', name: '老周', domain: 'character', aliases: ['周炎'], episodes: [1, 30],
        presenceModes: ['direct'], visualFacts: [], evidenceBlockIds: ['EP0001-S001-B00001']
      }],
      timeline: [], nameChain: ['老周', '周炎'], conflictFacts: [], visualDifferences: [],
      evidence: [{
        blockId: 'EP0001-S001-B00001', episode: 1, sceneId: 'EP0001-S001', order: 1,
        blockType: 'action', speaker: null, text: '老周走进灯塔。'
      }],
      options: [
        { caseOptionId: 'same', label: '是同一个对象', resultPreview: '合并为一个实体。' },
        { caseOptionId: 'different', label: '不是同一个对象', resultPreview: '保留两个实体。' },
        { caseOptionId: 'defer', label: '暂不定稿', resultPreview: '继续阻断下游。' }
      ],
      unresolved: []
    }
  }];
  controlled.targets = [];
  const calls = [];
  const adapter = new PendingAssetAdapter({
    fetchImpl: async (_url, init) => {
      if (init.method === 'POST') calls.push(JSON.parse(init.body));
      return init.method === 'POST'
        ? response({ ok: true, data: { projectId: 'project-a', ok: true, finalized: false } })
        : response({ ok: true, data: controlled });
    }
  });
  const loaded = await adapter.getState({ projectId: 'project-a' });
  assert.equal(loaded.items[0].reviewCase.options[0].caseOptionId, 'same');
  await adapter.resolve({
    projectId: 'project-a', operation: 'save',
    reviewCaseId: 'review:identity:RC-0001', caseOptionId: 'same',
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  });
  assert.deepEqual(calls[0], {
    operation: 'save', reviewCaseId: 'review:identity:RC-0001', caseOptionId: 'same',
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  });
  await assert.rejects(adapter.resolve({
    projectId: 'project-a', operation: 'save',
    reviewCaseId: 'review:identity:RC-0001', caseOptionId: 'same', decision: 'merge',
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  }), (error) => error instanceof PendingAssetAdapterError && error.code === 'INVALID_DECISION');
});
