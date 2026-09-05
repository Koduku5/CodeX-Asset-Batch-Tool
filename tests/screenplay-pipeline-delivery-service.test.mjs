import assert from 'node:assert/strict';
import test from 'node:test';

import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';
import { generateProductionNoteForAsset } from '../src/server/screenplay-pipeline/production-note-service.mjs';

const admissionSupervisor = ({ events = null, generateWorldOverview = async () => ({
  genre: '悬疑', content: '现代都市。'
}) } = {}) => ({
  generateWorldOverview,
  async getStatus() { return { run: { lifecycle: 'running', completion: null } }; },
  async reconcileExcelCompletion() {
    return { outcome: 'none', run: { lifecycle: 'running', completion: null } };
  },
  async reconcileExcelRepair() {
    return { outcome: 'none', run: { lifecycle: 'running', completion: null } };
  },
  async repairExcelCompletion({ completion, commitOperation }) {
    await commitOperation();
    return { lifecycle: 'completed', completion: structuredClone(completion) };
  },
  async runAdmittedWork(identity, operation) {
    events?.push(['admit', identity.kind, identity.key]);
    return operation({
      authorizeNewWork: async () => { events?.push(['authorize-new', identity.key]); },
      authorizeCompletion: async () => { events?.push(['authorize-complete', identity.key]); },
      commit: async (commitOperation) => commitOperation(),
      complete: async ({ commitOperation = null } = {}) => {
        if (commitOperation !== null) await commitOperation();
        return { lifecycle: 'completed' };
      }
    });
  }
});

const inMemoryProductionNoteDraftStore = ({ onClearSettled = null } = {}) => {
  let current = null;
  const cloneCurrent = () => current === null ? null : structuredClone(current);
  return {
    async initialize({ sourceSeal, assetIds }) {
      if (current === null || current.document.sourceSeal.sealId !== sourceSeal.sealId
        || current.document.sourceSeal.sealHash !== sourceSeal.sealHash) {
        current = {
          document: {
            version: 1,
            kind: 'production-notes-draft',
            sourceSeal: structuredClone(sourceSeal),
            entries: assetIds.map((assetId) => ({
              assetId, productionNotes: '', completed: false, attemptCount: 0
            }))
          },
          sha256: 'd'.repeat(64)
        };
      }
      return cloneCurrent();
    },
    async readCurrent() { return cloneCurrent(); },
    async recordAttempt({ assetId }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      if (current.document.entries[index].uncertainDispatch) {
        throw Object.assign(new Error('unknown production-note dispatch'), {
          code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
        });
      }
      current.document.entries[index].attemptCount += 1;
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async armDispatch({ assetId, operationId }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      if (current.document.entries[index].uncertainDispatch) {
        throw Object.assign(new Error('unknown production-note dispatch'), {
          code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
        });
      }
      current.document.entries[index].uncertainDispatch = {
        operationId, status: 'dispatch_armed', threadId: null, turnId: null
      };
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async recordDispatchIdentity({ assetId, operationId, threadId, turnId }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      assert.deepEqual(current.document.entries[index].uncertainDispatch, {
        operationId, status: 'dispatch_armed', threadId: null, turnId: null
      });
      current.document.entries[index].uncertainDispatch = {
        operationId, status: 'outcome_unknown', threadId, turnId
      };
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async recordUnknownOutcome({ assetId, operationId, threadId = null, turnId = null }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const uncertainDispatch = {
        operationId, status: 'outcome_unknown', threadId, turnId
      };
      const existing = current.document.entries[index].uncertainDispatch;
      const armed = {
        operationId, status: 'dispatch_armed', threadId: null, turnId: null
      };
      if (JSON.stringify(existing) === JSON.stringify(armed)) {
        current.document.entries[index].uncertainDispatch = uncertainDispatch;
        return { entry: structuredClone(current.document.entries[index]) };
      }
      if (existing && JSON.stringify(existing) !== JSON.stringify(uncertainDispatch)) {
        throw Object.assign(new Error('unknown dispatch conflict'), {
          code: 'PRODUCTION_NOTE_DRAFT_CONFLICT'
        });
      }
      current.document.entries[index].uncertainDispatch = uncertainDispatch;
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async clearUnknownOutcome({
      assetId, operationId, threadId, turnId, turnStatus
    }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const existing = current.document.entries[index].uncertainDispatch;
      if (!['failed', 'interrupted'].includes(turnStatus)) {
        throw Object.assign(new Error('turn remains unknown'), {
          code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
        });
      }
      assert.deepEqual(existing, {
        operationId, status: 'outcome_unknown', threadId, turnId
      });
      delete current.document.entries[index].uncertainDispatch;
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async clearSettledDispatch({
      assetId, operationId, threadId = null, turnId = null, turnStatus
    }) {
      onClearSettled?.({ assetId, operationId, threadId, turnId, turnStatus });
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const existing = current.document.entries[index].uncertainDispatch;
      assert.ok(['completed_invalid', 'failed', 'interrupted', 'rejected'].includes(turnStatus));
      assert.equal(existing.operationId, operationId);
      if (threadId === null && turnId === null) {
        assert.equal(existing.status, 'dispatch_armed');
      } else {
        assert.deepEqual(existing, {
          operationId, status: 'outcome_unknown', threadId, turnId
        });
      }
      delete current.document.entries[index].uncertainDispatch;
      return { entry: structuredClone(current.document.entries[index]) };
    },
    async addProductionNotes({ assetId, productionNotes }) {
      const index = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      current.document.entries[index] = {
        ...current.document.entries[index], productionNotes, completed: true
      };
      delete current.document.entries[index].uncertainDispatch;
      return { entry: structuredClone(current.document.entries[index]) };
    },
    snapshot: cloneCurrent
  };
};

test('delivery durably arms an identityless production-note dispatch before invoking the SDK', async () => {
  const asset = {
    assetId: 'CHAR-001', category: 'characters', assetName: '林默',
    scriptSetting: '', appearanceCount: 1, sourceOrder: 1
  };
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000030',
    sealHash: '2'.repeat(64),
    assets: [asset],
    occurrenceFacts: []
  };
  const draftStore = inMemoryProductionNoteDraftStore();
  let markerAtDispatch = null;
  let turnCalls = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => ({
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑', content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => null,
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async () => {
      throw new Error('crashed dispatch must not publish formal assets');
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async () => {
      turnCalls += 1;
      markerAtDispatch = draftStore.snapshot().document.entries[0].uncertainDispatch ?? null;
      throw Object.assign(new Error('simulated process loss after SDK dispatch'), {
        code: 'CODEX_STREAM_ADMISSION_LOST', outcomeUnknown: true
      });
    },
    buildCurrentFormalWorkbook: async () => ({ assetCount: 1 })
  });

  await assert.rejects(
    service.generateProductionNotes({ projectId: 'project-a', operationId: 'notes-crash-window' }),
    (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
  );
  assert.deepEqual(markerAtDispatch, {
    operationId: 'notes-crash-window:note:1:CHAR-001',
    status: 'dispatch_armed',
    threadId: null,
    turnId: null
  });

  await assert.rejects(
    service.generateProductionNotes({ projectId: 'project-a', operationId: 'notes-after-restart' }),
    (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
      && error.failures[0].code === 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
  );
  assert.equal(turnCalls, 1);
});

test('production notes never retry an exact turn whose terminal outcome is unknown', async () => {
  const uncertain = Object.assign(new Error('remote turn may still be running'), {
    code: 'CODEX_TURN_OUTCOME_UNKNOWN',
    outcomeUnknown: true,
    threadId: 'production-thread-unknown',
    turnId: 'production-turn-unknown'
  });
  let turns = 0;
  let writes = 0;
  await assert.rejects(generateProductionNoteForAsset({
    assetId: 'CHAR-001',
    operationId: 'production-unknown-outcome',
    genre: '悬疑',
    content: '现代都市。',
    loadFormalAsset: async () => ({
      asset: {
        assetId: 'CHAR-001', category: 'characters', assetName: '林默',
        scriptSetting: '', appearanceCount: 1, sourceOrder: 1
      }
    }),
    addProductionNotes: async () => { writes += 1; },
    readPrompt: async () => '制作说明提示',
    runProductionNoteTurn: async () => {
      turns += 1;
      throw uncertain;
    }
  }), (error) => error === uncertain);
  assert.equal(turns, 1);
  assert.equal(writes, 0);
});

test('a completed production-note turn with invalid output is settled before a new turn', async () => {
  const asset = {
    assetId: 'CHAR-001', category: 'characters', assetName: '林默',
    scriptSetting: '', appearanceCount: 1, sourceOrder: 1
  };
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000034',
    sealHash: '6'.repeat(64),
    assets: [asset],
    occurrenceFacts: []
  };
  const settledDispatches = [];
  const draftStore = inMemoryProductionNoteDraftStore({
    onClearSettled: (settled) => settledDispatches.push(structuredClone(settled))
  });
  let formal = null;
  let turnCalls = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => ({
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑', content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => structuredClone(formal),
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      formal = {
        document: {
          assets: structuredClone(input.assets)
        },
        sha256: 'f'.repeat(64)
      };
      return structuredClone(formal);
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async (invocation) => {
      turnCalls += 1;
      const identity = { threadId: `thread-${turnCalls}`, turnId: `turn-${turnCalls}` };
      await invocation.recordInvocationIdentity(identity);
      if (turnCalls < 3) {
        throw Object.assign(new Error('Codex Agent 返回的内容不是有效 JSON'), {
          code: 'CODEX_AGENT_OUTPUT_INVALID',
          outcomeUnknown: false,
          ...identity,
          turnStatus: 'completed_invalid'
        });
      }
      return {
        ...identity,
        output: { productionNotes: '第三个独立 turn 的有效制作说明。' },
        toolCalls: []
      };
    },
    buildCurrentFormalWorkbook: async () => ({ assetCount: 1 })
  });

  const result = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-invalid-then-valid'
  });
  assert.equal(result.completed, true);
  assert.equal(turnCalls, 3);
  assert.deepEqual(settledDispatches, [1, 2].map((attempt) => ({
    assetId: 'CHAR-001',
    operationId: 'notes-invalid-then-valid:note:1:CHAR-001',
    threadId: `thread-${attempt}`,
    turnId: `turn-${attempt}`,
    turnStatus: 'completed_invalid'
  })));
  assert.equal(formal.document.assets[0].productionNotes, '第三个独立 turn 的有效制作说明。');
  assert.equal(
    Object.hasOwn(draftStore.snapshot().document.entries[0], 'uncertainDispatch'), false
  );
});

test('delivery persists an unknown exact production-note turn and only retries after failed-terminal reconciliation', async () => {
  const asset = {
    assetId: 'CHAR-001', category: 'characters', assetName: '林默',
    scriptSetting: '', appearanceCount: 1, sourceOrder: 1
  };
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000031',
    sealHash: '3'.repeat(64),
    assets: [asset],
    occurrenceFacts: []
  };
  const draftStore = inMemoryProductionNoteDraftStore();
  let formal = null;
  let turnCalls = 0;
  let recoveryStatus = 'completed';
  const recoveries = [];
  let failTurn = true;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => ({
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑', content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => structuredClone(formal),
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      formal = {
        document: {
          assets: structuredClone(input.assets)
        },
        sha256: 'f'.repeat(64)
      };
      return structuredClone(formal);
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async () => {
      turnCalls += 1;
      if (failTurn) {
        throw Object.assign(new Error('turn result transport was lost'), {
          code: 'CODEX_TURN_OUTCOME_UNKNOWN',
          outcomeUnknown: true,
          threadId: 'thread-note-unknown',
          turnId: 'turn-note-unknown'
        });
      }
      return { output: { productionNotes: '已核销后生成的制作说明。' }, toolCalls: [] };
    },
    reconcileProductionNoteTurn: async (identity) => {
      recoveries.push(structuredClone(identity));
      return {
        status: 'terminal_reconciled',
        ...identity,
        turnStatus: recoveryStatus
      };
    },
    buildCurrentFormalWorkbook: async () => ({ assetCount: 1 })
  });

  await assert.rejects(
    service.generateProductionNotes({ projectId: 'project-a', operationId: 'notes-unknown-1' }),
    (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
      && error.failures[0].code === 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
  );
  assert.deepEqual(draftStore.snapshot().document.entries[0].uncertainDispatch, {
    operationId: 'notes-unknown-1:note:1:CHAR-001',
    status: 'outcome_unknown',
    threadId: 'thread-note-unknown',
    turnId: 'turn-note-unknown'
  });

  failTurn = false;
  await assert.rejects(
    service.generateProductionNotes({ projectId: 'project-a', operationId: 'notes-unknown-2' }),
    (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
      && error.failures[0].code === 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
  );
  assert.equal(turnCalls, 1);
  assert.equal(formal, null);

  recoveryStatus = 'failed';
  const recovered = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-unknown-3'
  });
  assert.equal(recovered.completed, true);
  assert.equal(turnCalls, 2);
  assert.deepEqual(recoveries, [{
    threadId: 'thread-note-unknown', turnId: 'turn-note-unknown'
  }, {
    threadId: 'thread-note-unknown', turnId: 'turn-note-unknown'
  }]);
  assert.equal(formal.document.assets[0].productionNotes, '已核销后生成的制作说明。');
});

test('delivery persists an identityless unknown dispatch and never guesses a retry', async () => {
  const asset = {
    assetId: 'CHAR-001', category: 'characters', assetName: '林默',
    scriptSetting: '', appearanceCount: 1, sourceOrder: 1
  };
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000032',
    sealHash: '4'.repeat(64),
    assets: [asset],
    occurrenceFacts: []
  };
  const draftStore = inMemoryProductionNoteDraftStore();
  let turnCalls = 0;
  let recoveryCalls = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => ({
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑', content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => null,
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async () => {
      throw new Error('identityless unknown must not publish formal assets');
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async () => {
      turnCalls += 1;
      throw Object.assign(new Error('dispatch response was lost before identity'), {
        code: 'CODEX_STREAM_ADMISSION_LOST', outcomeUnknown: true
      });
    },
    reconcileProductionNoteTurn: async () => {
      recoveryCalls += 1;
      throw new Error('identityless unknown cannot be remotely reconciled');
    },
    buildCurrentFormalWorkbook: async () => ({ assetCount: 1 })
  });

  for (const operationId of ['notes-identityless-1', 'notes-identityless-2']) {
    await assert.rejects(
      service.generateProductionNotes({ projectId: 'project-a', operationId }),
      (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
        && error.failures[0].code === 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN'
    );
  }
  assert.equal(turnCalls, 1);
  assert.equal(recoveryCalls, 0);
  assert.deepEqual(draftStore.snapshot().document.entries[0].uncertainDispatch, {
    operationId: 'notes-identityless-1:note:1:CHAR-001',
    status: 'outcome_unknown',
    threadId: null,
    turnId: null
  });
});

test('delivery keeps production notes and Excel as two explicit independent stages', async () => {
  const events = [];
  let formal = null;
  let formalRevision = 0;
  const assets = [
    { assetId: 'CHAR-001', category: 'characters', assetName: '林默', scriptSetting: '', appearanceCount: 2, sourceOrder: 1 },
    { assetId: 'PROP-001', category: 'props', assetName: '钥匙', scriptSetting: '铜制', appearanceCount: 1, sourceOrder: 2 }
  ];
  const draftStore = inMemoryProductionNoteDraftStore();
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => ({
      sealId: 'seal-1', sealHash: 'a'.repeat(64), assets, occurrenceFacts: []
    }),
    readWorldOverview: async () => ({
      sourceSeal: { sealId: 'seal-1', sealHash: 'a'.repeat(64) },
      genre: '悬疑',
      content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => { events.push(['read-formal']); return formal; },
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      if (input.expectedSha256 !== (formal?.sha256 ?? null)) {
        throw Object.assign(new Error('CAS conflict'), { code: 'FORMAL_ASSETS_CURRENT_MISMATCH' });
      }
      events.push(['formal', input.assets.map((asset) => asset.productionNotes)]);
      formalRevision += 1;
      formal = {
        document: { assets: input.assets },
        sha256: String(formalRevision).padStart(64, '0')
      };
      return formal;
    },
    generateProductionNoteForAsset: async (input) => {
      events.push(['note', input.assetId, input.genre, input.content]);
      const loaded = await input.loadFormalAsset(input.assetId);
      return input.addProductionNotes({
        assetId: input.assetId,
        operationId: input.operationId,
        expectedAsset: loaded.asset,
        productionNotes: `${input.assetId} 制作说明`
      });
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    buildCurrentFormalWorkbook: async ({ projectRoot, commit }) => {
      events.push(['excel', projectRoot]);
      const result = {
        workbookPath: `${projectRoot}/输出/剧本资产制表.xlsx`,
        assetCount: 2,
        formalAssetsSha256: 'a'.repeat(64),
        worldOverviewSha256: 'b'.repeat(64),
        workbookSha256: 'c'.repeat(64)
      };
      await commit(async () => {}, {
        assetCount: result.assetCount,
        formalAssetsSha256: result.formalAssetsSha256,
        worldOverviewSha256: result.worldOverviewSha256,
        workbookSha256: result.workbookSha256
      });
      return result;
    }
  });

  const notes = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-1'
  });
  const excel = await service.generateExcel({ projectId: 'project-a', operationId: 'excel-1' });

  assert.equal(notes.completed, true);
  assert.equal(notes.assetCount, 2);
  assert.equal(excel.completed, true);
  assert.equal(excel.assetCount, 2);
  assert.deepEqual(events.filter(([kind]) => kind !== 'read-formal').map(([kind]) => kind), [
    'note', 'note', 'formal', 'excel'
  ]);
  assert.deepEqual(formal.document.assets.map((asset) => asset.productionNotes), [
    'CHAR-001 制作说明', 'PROP-001 制作说明'
  ]);
});

test('production-note and Excel stage commands stay independent', async () => {
  const events = [];
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000001',
    sealHash: 'a'.repeat(64),
    assets: [{
      assetId: 'CHAR-001', category: 'characters', assetName: '林默',
      scriptSetting: '', appearanceCount: 1, sourceOrder: 1
    }],
    occurrenceFacts: []
  };
  let formal = null;
  const draftStore = inMemoryProductionNoteDraftStore();
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor(),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => { events.push(['approved']); return approved; },
    readWorldOverview: async () => {
      events.push(['read-world']);
      return {
        sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
        genre: '悬疑', content: '现代都市。'
      };
    },
    readCurrentFormalAssets: async () => { events.push(['read-formal']); return formal; },
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      events.push(['publish-formal']);
      formal = {
        document: { assets: input.assets },
        sha256: 'b'.repeat(64)
      };
      return formal;
    },
    generateProductionNoteForAsset: async (input) => {
      events.push(['note', input.assetId]);
      const loaded = await input.loadFormalAsset(input.assetId);
      return input.addProductionNotes({
        assetId: input.assetId,
        operationId: input.operationId,
        expectedAsset: loaded.asset,
        productionNotes: '制作说明'
      });
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    buildCurrentFormalWorkbook: async ({ commit }) => {
      events.push(['excel']);
      const result = {
        assetCount: 1,
        formalAssetsSha256: 'a'.repeat(64),
        worldOverviewSha256: 'b'.repeat(64),
        workbookSha256: 'c'.repeat(64)
      };
      await commit(async () => {}, result);
      return result;
    }
  });

  const notes = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-1'
  });
  assert.deepEqual(events.filter(([kind]) => kind !== 'read-formal').map(([kind]) => kind), [
    'approved', 'read-world', 'note', 'publish-formal'
  ]);
  assert.deepEqual(notes, {
    completed: true,
    projectId: 'project-a',
    assetCount: 1,
    formalAssetsSha256: 'b'.repeat(64)
  });

  events.length = 0;
  const excel = await service.generateExcel({ projectId: 'project-a', operationId: 'excel-1' });
  assert.deepEqual(events.map(([kind]) => kind), ['read-formal', 'excel']);
  assert.deepEqual(excel, {
    completed: true,
    projectId: 'project-a',
    assetCount: 1,
    workbookSha256: 'c'.repeat(64)
  });
});

test('Excel replay finalizes a durably published completion without rebuilding or backing up', async () => {
  const completion = {
    assetCount: 2,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  let admitted = 0;
  let reconciliations = 0;
  let builds = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: {
      async generateWorldOverview() { return { genre: '悬疑', content: '现代都市。' }; },
      async getStatus() { return { run: { lifecycle: 'running', completion: null } }; },
      async reconcileExcelCompletion({ reconcileCompletion }) {
        const outcome = await reconcileCompletion(completion);
        return {
          outcome,
          run: { lifecycle: 'completed', completion: structuredClone(completion) }
        };
      },
      async reconcileExcelRepair() {
        return {
          outcome: 'none',
          run: { lifecycle: 'completed', completion: structuredClone(completion) }
        };
      },
      async repairExcelCompletion() {
        throw new Error('committed workbook must not enter terminal repair');
      },
      async runAdmittedWork() {
        admitted += 1;
        throw new Error('recovered Excel must not create another admission');
      }
    },
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    reconcileCurrentFormalWorkbookCompletion: async ({ projectRoot, completion: expected }) => {
      reconciliations += 1;
      assert.equal(projectRoot, process.cwd());
      assert.deepEqual(expected, completion);
      return 'committed';
    },
    buildCurrentFormalWorkbook: async () => {
      builds += 1;
      throw new Error('durably published workbook must not be rebuilt');
    }
  });

  const result = await service.generateExcel({ projectId: 'project-a', operationId: 'excel-replay' });

  assert.deepEqual(result, {
    completed: true,
    projectId: 'project-a',
    assetCount: 2,
    workbookSha256: 'c'.repeat(64)
  });
  assert.equal(reconciliations, 1);
  assert.equal(admitted, 0);
  assert.equal(builds, 0);
});

test('Excel admission that loses a race to completed delivery replays the committed workbook', async () => {
  const completion = {
    assetCount: 2,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  let run = { lifecycle: 'running', completion: null };
  let admissions = 0;
  let reconciliations = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: {
      async generateWorldOverview() { return { genre: '悬疑', content: '现代都市。' }; },
      async getStatus() { return { run: structuredClone(run) }; },
      async reconcileExcelCompletion() {
        return { outcome: 'none', run: structuredClone(run) };
      },
      async reconcileExcelRepair() {
        return { outcome: 'none', run: structuredClone(run) };
      },
      async repairExcelCompletion() {
        throw new Error('valid committed workbook must not be repaired');
      },
      async runAdmittedWork() {
        admissions += 1;
        run = { lifecycle: 'completed', completion: structuredClone(completion) };
        throw Object.assign(new Error('最终 Excel 已交付，禁止接收新工作'), {
          code: 'SCREENPLAY_RUN_COMPLETED'
        });
      }
    },
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    createProductionNoteDraftStore: () => inMemoryProductionNoteDraftStore(),
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    reconcileCurrentFormalWorkbookCompletion: async () => {
      reconciliations += 1;
      return 'committed';
    },
    buildCurrentFormalWorkbook: async () => {
      throw new Error('valid committed workbook must not be rebuilt');
    }
  });

  const result = await service.generateExcel({ projectId: 'project-a', operationId: 'excel-race' });

  assert.deepEqual(result, {
    completed: true,
    projectId: 'project-a',
    assetCount: completion.assetCount,
    workbookSha256: completion.workbookSha256
  });
  assert.equal(admissions, 1);
  assert.equal(reconciliations, 1);
});

test('a completed run persists a repaired workbook proof so the next call does not rebuild', async () => {
  const completion = {
    assetCount: 2,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  const repaired = { ...completion, workbookSha256: 'd'.repeat(64) };
  let admitted = 0;
  let repairAdmissions = 0;
  let builds = 0;
  let currentWorkbookSha256 = 'e'.repeat(64);
  let run = { lifecycle: 'completed', completion: structuredClone(completion) };
  let expectedCompletion = null;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: {
      async generateWorldOverview() { return {}; },
      async getStatus() {
        return { run: structuredClone(run) };
      },
      async reconcileExcelCompletion() {
        throw new Error('completed repair must not reopen completion intent');
      },
      async reconcileExcelRepair() {
        return { outcome: 'none', run: structuredClone(run) };
      },
      async repairExcelCompletion({
        expectedCompletion: expected,
        completion: nextCompletion,
        commitOperation
      }) {
        assert.deepEqual(expected, run.completion);
        await commitOperation();
        run = { lifecycle: 'completed', completion: structuredClone(nextCompletion) };
        return structuredClone(run);
      },
      async runAdmittedWork() {
        admitted += 1;
        throw new Error('completed repair must not create a run admission');
      }
    },
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    withWorkbookRepairAdmission: async (projectId, operation) => {
      assert.equal(projectId, 'project-a');
      repairAdmissions += 1;
      return operation();
    },
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    reconcileCurrentFormalWorkbookCompletion: async ({ completion: expected }) => (
      currentWorkbookSha256 === expected.workbookSha256 ? 'committed' : 'aborted'
    ),
    buildCurrentFormalWorkbook: async (input) => {
      builds += 1;
      expectedCompletion = structuredClone(input.expectedCompletion);
      await input.commit(async () => {
        currentWorkbookSha256 = repaired.workbookSha256;
      }, repaired);
      return structuredClone(repaired);
    }
  });

  const request = {
    projectId: 'project-a', operationId: 'excel-repair-completed'
  };
  assert.deepEqual(await service.generateExcel(request), {
    completed: true,
    projectId: 'project-a',
    assetCount: 2,
    workbookSha256: 'd'.repeat(64)
  });
  assert.deepEqual(await service.generateExcel(request), {
    completed: true,
    projectId: 'project-a',
    assetCount: 2,
    workbookSha256: 'd'.repeat(64)
  });
  assert.deepEqual(expectedCompletion, completion);
  assert.equal(admitted, 0);
  assert.equal(repairAdmissions, 2);
  assert.equal(builds, 1);
  assert.deepEqual(run.completion, repaired);
});

test('a completed repair response loss is reconciled without a second rebuild or backup', async () => {
  const original = {
    assetCount: 2,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  const repaired = { ...original, workbookSha256: 'd'.repeat(64) };
  let run = { lifecycle: 'completed', completion: structuredClone(original) };
  let pendingRepair = null;
  let currentWorkbookSha256 = 'e'.repeat(64);
  let builds = 0;
  let backups = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: {
      async generateWorldOverview() { return {}; },
      async getStatus() { return { run: structuredClone(run) }; },
      async reconcileExcelCompletion() {
        throw new Error('completed repair must not reopen completion intent');
      },
      async reconcileExcelRepair({ reconcileCompletion }) {
        if (pendingRepair === null) {
          return { outcome: 'none', run: structuredClone(run) };
        }
        const outcome = await reconcileCompletion(pendingRepair.completion);
        if (outcome === 'committed') {
          run = { lifecycle: 'completed', completion: structuredClone(pendingRepair.completion) };
        }
        pendingRepair = null;
        return { outcome, run: structuredClone(run) };
      },
      async repairExcelCompletion({ expectedCompletion, completion, commitOperation }) {
        assert.deepEqual(expectedCompletion, run.completion);
        pendingRepair = { completion: structuredClone(completion) };
        await commitOperation();
        run = { lifecycle: 'completed', completion: structuredClone(completion) };
        pendingRepair = null;
        return structuredClone(run);
      },
      async runAdmittedWork() {
        throw new Error('completed repair must not create a run admission');
      }
    },
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    reconcileCurrentFormalWorkbookCompletion: async ({ completion }) => (
      currentWorkbookSha256 === completion.workbookSha256 ? 'committed' : 'aborted'
    ),
    buildCurrentFormalWorkbook: async ({ commit }) => {
      builds += 1;
      backups += 1;
      await commit(async () => {
        currentWorkbookSha256 = repaired.workbookSha256;
        throw Object.assign(new Error('repair response lost after workbook publication'), {
          code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
        });
      }, repaired);
      return structuredClone(repaired);
    }
  });
  const request = { projectId: 'project-a', operationId: 'excel-repair-response-loss' };

  await assert.rejects(service.generateExcel(request), {
    code: 'SCREENPLAY_EXCEL_REPAIR_FAILED'
  });
  assert.deepEqual(await service.generateExcel(request), {
    completed: true,
    projectId: 'project-a',
    assetCount: 2,
    workbookSha256: repaired.workbookSha256
  });
  assert.equal(builds, 1);
  assert.equal(backups, 1);
  assert.deepEqual(run.completion, repaired);
});

test('plain workbook contract failures become stable screenplay errors', async () => {
  const supervisor = admissionSupervisor();
  const service = createScreenplayPipelineDeliveryService({
    supervisor,
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    buildCurrentFormalWorkbook: async () => {
      throw new Error('现有最终 Excel 的表头异常，已停止覆盖以保护人工数据');
    }
  });

  await assert.rejects(service.generateExcel({
    projectId: 'project-a', operationId: 'excel-workbook-contract-error'
  }), {
    name: 'ScreenplayPipelineError',
    code: 'SCREENPLAY_EXCEL_BUILD_FAILED',
    message: '现有最终 Excel 的表头异常，已停止覆盖以保护人工数据'
  });
});

test('production notes persist each completed asset and resume without redoing it after failure', async () => {
  const assets = [
    { assetId: 'CHAR-001', category: 'characters', assetName: '林默', scriptSetting: '', appearanceCount: 2, sourceOrder: 1 },
    { assetId: 'PROP-001', category: 'props', assetName: '钥匙', scriptSetting: '铜制', appearanceCount: 1, sourceOrder: 2 }
  ];
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000001',
    sealHash: 'a'.repeat(64),
    assets,
    occurrenceFacts: []
  };
  let formal = null;
  let revision = 0;
  let failSecondAsset = true;
  const turnCalls = [];
  const admissionEvents = [];
  const draftStore = inMemoryProductionNoteDraftStore();
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor({ events: admissionEvents }),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => ({
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑', content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => structuredClone(formal),
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      assert.equal(input.expectedSha256, formal?.sha256 ?? null);
      revision += 1;
      formal = {
        document: {
          assets: structuredClone(input.assets)
        },
        sha256: String(revision).padStart(64, '0')
      };
      return structuredClone(formal);
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async ({ input, recordInvocationIdentity }) => {
      turnCalls.push(input.assetId);
      if (input.assetId === 'PROP-001' && failSecondAsset) {
        const identity = {
          threadId: `thread-prop-${turnCalls.length}`,
          turnId: `turn-prop-${turnCalls.length}`
        };
        await recordInvocationIdentity(identity);
        throw Object.assign(new Error('second asset failed'), {
          ...identity, outcomeUnknown: false
        });
      }
      return { output: { productionNotes: `${input.assetId} 制作说明` }, toolCalls: [] };
    },
    buildCurrentFormalWorkbook: async () => ({ assetCount: 2 })
  });

  await assert.rejects(
    service.generateProductionNotes({ projectId: 'project-a', operationId: 'notes-crash-1' }),
    { code: 'PRODUCTION_NOTES_PARTIALLY_FAILED' }
  );
  assert.equal(formal, null);
  assert.deepEqual(draftStore.snapshot().document.entries, [
    {
      assetId: 'CHAR-001', productionNotes: 'CHAR-001 制作说明',
      completed: true, attemptCount: 1
    },
    {
      assetId: 'PROP-001', productionNotes: '',
      completed: false, attemptCount: 1
    }
  ]);

  failSecondAsset = false;
  const resumed = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-crash-2'
  });

  assert.equal(resumed.completed, true);
  assert.deepEqual(turnCalls, ['CHAR-001', 'PROP-001', 'PROP-001', 'PROP-001', 'PROP-001']);
  assert.deepEqual(formal.document.assets.map(({ productionNotes }) => productionNotes), [
    'CHAR-001 制作说明', 'PROP-001 制作说明'
  ]);
  assert.equal(admissionEvents.filter(([event]) => event === 'admit').length, 5);
  assert.equal(admissionEvents.filter(([event]) => event === 'authorize-new').length >= 3, true);
  assert.equal(admissionEvents.filter(([event]) => event === 'authorize-complete').length >= 2, true);
});

test('one-click delivery runs world, production notes, and Excel in order after review approval', async () => {
  const events = [];
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000001',
    sealHash: 'a'.repeat(64),
    assets: [{
      assetId: 'CHAR-001', category: 'characters', assetName: '林默',
      scriptSetting: '', appearanceCount: 1, sourceOrder: 1
    }],
    occurrenceFacts: []
  };
  let formal = null;
  let world = null;
  const draftStore = inMemoryProductionNoteDraftStore();
  const service = createScreenplayPipelineDeliveryService({
    supervisor: admissionSupervisor({
      events,
      generateWorldOverview: async (input) => {
        events.push(['world', input.operationId]);
        world = {
          sourceFingerprint: 'f'.repeat(64),
          sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
          genre: '悬疑',
          content: '现代都市。'
        };
        return { genre: '悬疑', content: '现代都市。' };
      }
    }),
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => approved,
    readWorldOverview: async () => structuredClone(world),
    readCurrentFormalAssets: async () => structuredClone(formal),
    createProductionNoteDraftStore: () => draftStore,
    writeCurrentFormalAssets: async (_projectRoot, input) => {
      formal = {
        document: {
          assets: structuredClone(input.assets)
        },
        sha256: 'b'.repeat(64)
      };
      return structuredClone(formal);
    },
    readPrompt: async () => '提示',
    runProductionNoteTurn: async ({ input }) => ({
      output: { productionNotes: `${input.assetId} 制作说明` }, toolCalls: []
    }),
    buildCurrentFormalWorkbook: async ({ commit }) => {
      events.push(['excel']);
      const result = {
        assetCount: 1,
        formalAssetsSha256: 'a'.repeat(64),
        worldOverviewSha256: 'b'.repeat(64),
        workbookSha256: 'c'.repeat(64)
      };
      await commit(async () => {}, result);
      return result;
    }
  });

  const result = await service.finish({ projectId: 'project-a', operationId: 'finish-1' });

  assert.equal(result.completed, true);
  assert.deepEqual(events.filter(([event]) => ['world', 'excel'].includes(event)), [
    ['world', 'finish-1:world-overview'], ['excel']
  ]);
  assert.deepEqual(events.filter(([event]) => event === 'admit'), [
    ['admit', 'production_notes_stage', 'production-notes'],
    ['admit', 'production_note', 'CHAR-001'],
    ['admit', 'excel', 'excel']
  ]);
  assert.equal(result.productionNotes.assetCount, 1);
  assert.equal(result.excel.assetCount, 1);
  assert.equal(formal.document.assets[0].productionNotes, 'CHAR-001 制作说明');
});

test('one-click delivery replay after final Excel returns the committed delivery without new work', async () => {
  const sourceFingerprint = 'f'.repeat(64);
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000041',
    sealHash: 'a'.repeat(64),
    assets: [{
      assetId: 'CHAR-001', category: 'characters', assetName: '林默',
      scriptSetting: '', appearanceCount: 1, sourceOrder: 1
    }],
    occurrenceFacts: []
  };
  const formal = {
    document: {
      assets: approved.assets.map((asset) => ({ ...asset, productionNotes: '已提交制作说明' }))
    },
    sha256: 'b'.repeat(64)
  };
  const completion = {
    assetCount: 1,
    formalAssetsSha256: formal.sha256,
    worldOverviewSha256: 'c'.repeat(64),
    workbookSha256: 'd'.repeat(64)
  };
  const run = { lifecycle: 'completed', sourceFingerprint, completion };
  let admissions = 0;
  const service = createScreenplayPipelineDeliveryService({
    supervisor: {
      async generateWorldOverview() { throw new Error('committed world must be reused'); },
      async getStatus() { return { run: structuredClone(run) }; },
      async reconcileExcelCompletion() {
        throw new Error('completed delivery must not reopen an Excel completion intent');
      },
      async reconcileExcelRepair() {
        return { outcome: 'none', run: structuredClone(run) };
      },
      async repairExcelCompletion() {
        throw new Error('valid committed workbook must not be repaired');
      },
      async runAdmittedWork() {
        admissions += 1;
        throw Object.assign(new Error('最终 Excel 已交付，禁止接收新工作'), {
          code: 'SCREENPLAY_RUN_COMPLETED'
        });
      }
    },
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => structuredClone(approved),
    readWorldOverview: async () => ({
      sourceFingerprint,
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑',
      content: '现代都市。'
    }),
    readCurrentFormalAssets: async () => structuredClone(formal),
    createProductionNoteDraftStore: () => inMemoryProductionNoteDraftStore(),
    writeCurrentFormalAssets: async () => {
      throw new Error('committed formal assets must not be rewritten');
    },
    runProductionNoteTurn: async () => {
      throw new Error('committed production notes must not create a turn');
    },
    reconcileCurrentFormalWorkbookCompletion: async (_input) => 'committed',
    buildCurrentFormalWorkbook: async () => {
      throw new Error('valid committed workbook must not be rebuilt');
    }
  });

  const result = await service.finish({ projectId: 'project-a', operationId: 'finish-replay' });

  assert.equal(result.completed, true);
  assert.equal(result.productionNotes.assetCount, 1);
  assert.deepEqual(result.excel, {
    completed: true,
    projectId: 'project-a',
    assetCount: 1,
    workbookSha256: completion.workbookSha256
  });
  assert.equal(admissions, 0);
});

test('one-click delivery reuses the world committed by its independently executed stage', async () => {
  const sourceFingerprint = 'f'.repeat(64);
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000001',
    sealHash: 'a'.repeat(64),
    assets: [{
      assetId: 'CHAR-001', category: 'characters', assetName: '林默',
      scriptSetting: '', appearanceCount: 1, sourceOrder: 1
    }],
    occurrenceFacts: []
  };
  const world = {
    sourceFingerprint,
    sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
    genre: '悬疑',
    content: '现代都市。'
  };
  let worldAgentCalls = 0;
  const supervisor = admissionSupervisor({
    generateWorldOverview: async () => {
      worldAgentCalls += 1;
      throw new Error('committed world must be reused');
    }
  });
  supervisor.getStatus = async () => ({
    run: { lifecycle: 'running', completion: null, sourceFingerprint }
  });
  const service = createScreenplayPipelineDeliveryService({
    supervisor,
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => structuredClone(approved),
    readWorldOverview: async () => structuredClone(world),
    readCurrentFormalAssets: async () => ({
      document: {
        assets: approved.assets.map((asset) => ({ ...asset, productionNotes: '制作说明' }))
      },
      sha256: 'b'.repeat(64)
    }),
    createProductionNoteDraftStore: () => inMemoryProductionNoteDraftStore(),
    writeCurrentFormalAssets: async () => { throw new Error('formal assets are already current'); },
    generateProductionNoteForAsset: async () => { throw new Error('notes are already complete'); },
    runProductionNoteTurn: async () => { throw new Error('notes are already complete'); },
    buildCurrentFormalWorkbook: async ({ commit }) => {
      const result = {
        assetCount: 1,
        formalAssetsSha256: 'b'.repeat(64),
        worldOverviewSha256: 'c'.repeat(64),
        workbookSha256: 'd'.repeat(64)
      };
      await commit(async () => {}, result);
      return result;
    }
  });

  const result = await service.finish({ projectId: 'project-a', operationId: 'finish-after-world' });

  assert.equal(worldAgentCalls, 0);
  assert.deepEqual(result.world, { genre: '悬疑', content: '现代都市。' });
  assert.equal(result.productionNotes.assetCount, 1);
  assert.equal(result.excel.assetCount, 1);
});

test('one-click delivery never reuses a conflicting or tampered committed world', async (t) => {
  const sourceFingerprint = 'f'.repeat(64);
  const approved = {
    sealId: '00000000-0000-4000-8000-000000000001',
    sealHash: 'a'.repeat(64),
    assets: [],
    occurrenceFacts: []
  };
  let worldAgentCalls = 0;
  const supervisor = admissionSupervisor({
    generateWorldOverview: async () => {
      worldAgentCalls += 1;
      throw new Error('an existing untrusted world must fail closed');
    }
  });
  supervisor.getStatus = async () => ({
    run: { lifecycle: 'running', completion: null, sourceFingerprint }
  });
  const createService = (readWorldOverview) => createScreenplayPipelineDeliveryService({
    supervisor,
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    readApprovedAssetQueue: async () => structuredClone(approved),
    readWorldOverview,
    readCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    runProductionNoteTurn: async () => null
  });

  await t.test('different sealed queue', async () => {
    const service = createService(async () => ({
      sourceFingerprint,
      sourceSeal: { sealId: approved.sealId, sealHash: 'b'.repeat(64) },
      genre: '悬疑',
      content: '错误来源。'
    }));
    await assert.rejects(service.finish({
      projectId: 'project-a', operationId: 'finish-conflicting-seal'
    }), { code: 'WORLD_OVERVIEW_SOURCE_MISMATCH' });
  });

  await t.test('different screenplay fingerprint', async () => {
    const service = createService(async () => ({
      sourceFingerprint: 'e'.repeat(64),
      sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash },
      genre: '悬疑',
      content: '错误剧本。'
    }));
    await assert.rejects(service.finish({
      projectId: 'project-a', operationId: 'finish-conflicting-screenplay'
    }), { code: 'WORLD_OVERVIEW_SOURCE_MISMATCH' });
  });

  await t.test('tampered immutable world state', async () => {
    const service = createService(async () => {
      throw Object.assign(new Error('world hash mismatch'), {
        code: 'WORLD_OVERVIEW_STATE_INVALID'
      });
    });
    await assert.rejects(service.finish({
      projectId: 'project-a', operationId: 'finish-tampered-world'
    }), { code: 'WORLD_OVERVIEW_STATE_INVALID' });
  });

  assert.equal(worldAgentCalls, 0);
});
