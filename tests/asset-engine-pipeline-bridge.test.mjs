import assert from 'node:assert/strict';
import test from 'node:test';

import { assetEnginePolicy } from '../src/server/codex-agent/asset-engine-version.mjs';
import {
  createAssetEngineScriptRunner,
  markResidentAssetEngineReceipt
} from '../src/server/codex-agent/pipeline-bridge.mjs';
import { parseSerializedReceiptError } from '../src/server/codex-agent/receipt-error-contract.mjs';

const receiptDetails = {
  stage: 'observation',
  itemId: 'EP054-P001',
  inputSha256: 'a'.repeat(64),
  payloadSha256: 'b'.repeat(64),
  reasonCode: 'UNKNOWN_SUBJECT_REFERENCE',
  path: 'r[6].t',
  message: 'r[6].t 引用了未声明主体 new_s3_mentioned_org_1',
  subjectKey: 'new_s3_mentioned_org_1',
  repairable: true
};

test('asset engine policy defaults to the v3 one-shot coordinator', () => {
  assert.deepEqual(assetEnginePolicy(), {
    version: 'v3',
    resident: false,
    shadow: false
  });
  assert.throws(() => assetEnginePolicy('V4'), /must be v3, v4-shadow, v4, v5-shadow, or v5/u);
  assert.deepEqual(assetEnginePolicy('v5-shadow'), {
    version: 'v5-shadow', resident: true, shadow: true
  });
});

test('v3 bridge never starts a resident resolver and normalizes publication to formal mode', async () => {
  let residentCalls = 0;
  const oneShotCalls = [];
  const runner = createAssetEngineScriptRunner({
    runResident: async () => {
      residentCalls += 1;
      throw new Error('resident must not start for v3');
    },
    runOneShot: async (options) => {
      oneShotCalls.push(options);
      return { ok: true, runId: 'AERUN-v3' };
    }
  });

  const publication = await runner({
    projectRoot: 'C:/project',
    command: 'publish',
    payload: { mode: 'shadow' }
  });
  const barrier = await runner({
    projectRoot: 'C:/project',
    command: 'barrier',
    stage: 'identity'
  });

  assert.equal(publication.runId, 'AERUN-v3');
  assert.equal(residentCalls, 0);
  assert.equal(oneShotCalls.length, 1);
  assert.equal(oneShotCalls[0].assetEngineVersion, 'v3');
  assert.equal(oneShotCalls[0].payload, null);
  assert.deepEqual(barrier, {
    ok: true,
    stage: 'identity',
    barrier: true,
    cancelled: false,
    shutdown: false
  });
});

test('v4-shadow bridge requires resident resolution and forces shadow publication', async () => {
  const residentCalls = [];
  let oneShotCalls = 0;
  const runner = createAssetEngineScriptRunner({
    runResident: async (options) => {
      residentCalls.push(options);
      return {
        handled: true,
        receipt: markResidentAssetEngineReceipt({ ok: true, runId: 'AERUN-shadow' })
      };
    },
    runOneShot: async () => {
      oneShotCalls += 1;
      return { ok: true };
    }
  });

  const result = await runner({
    projectRoot: 'C:/project',
    command: 'publish',
    assetEngineVersion: 'v4-shadow',
    payload: null
  });

  assert.equal(result.runId, 'AERUN-shadow');
  assert.equal(oneShotCalls, 0);
  assert.deepEqual(residentCalls[0].payload, { mode: 'shadow' });

  const unavailable = createAssetEngineScriptRunner({
    runResident: async () => ({ handled: false, receipt: null }),
    runOneShot: async () => { oneShotCalls += 1; }
  });
  await assert.rejects(() => unavailable({
    projectRoot: 'C:/project',
    command: 'inputs',
    stage: 'observation',
    assetEngineVersion: 'v4'
  }), (error) => error?.code === 'ANALYSIS_PIPELINE_FAILED');
  assert.equal(oneShotCalls, 0);
});

test('resident bridge preserves only a strictly validated receipt diagnostic', async () => {
  const runner = createAssetEngineScriptRunner({
    runResident: async () => {
      const error = new Error('invalid receipt');
      error.code = 'INVALID_AGENT_RECEIPT';
      error.details = receiptDetails;
      throw error;
    },
    runOneShot: async () => ({ ok: true })
  });
  await assert.rejects(() => runner({
    projectRoot: 'C:/project',
    command: 'commit',
    stage: 'observation',
    assetEngineVersion: 'v4'
  }), (error) => (
    error?.code === 'INVALID_AGENT_RESULT'
    && error.receiptError?.itemId === 'EP054-P001'
    && error.receiptError?.path === 'r[6].t'
    && error.receiptError?.message === 'r[6].t 引用了未声明主体 new_s3_mentioned_org_1'
  ));
});

test('one-shot diagnostic parser rejects unknown fields and accepts the v2 error shape', () => {
  const valid = `pipeline command exited with code 1: KA_ASSET_ENGINE_ERROR ${JSON.stringify({
    code: 'INVALID_AGENT_RECEIPT', details: receiptDetails
  })}`;
  assert.deepEqual(parseSerializedReceiptError(valid), receiptDetails);
  assert.equal(parseSerializedReceiptError(`KA_ASSET_ENGINE_ERROR ${JSON.stringify({
    code: 'INVALID_AGENT_RECEIPT', details: { ...receiptDetails, leakedPayload: {} }
  })}`), null);
});
