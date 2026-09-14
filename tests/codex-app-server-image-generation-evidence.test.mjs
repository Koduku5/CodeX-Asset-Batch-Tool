import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  CodexImageGenerationEvidenceError,
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  collectCodexAppServerV0150ImageGenerationEvidence as collectEvidence,
  collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead as collectFromThreadRead,
  createCodexAppServerV0150ImageGenerationEvidenceAccumulator as createAccumulator,
  crossCheckCodexAppServerV0150ImageGenerationSnapshots as crossCheckSnapshots,
  normalizeCodexAppServerV0150CollectedImageGenerationEvidence as normalizeCollectedEvidence,
  normalizeCodexAppServerV0150CollectorProducedImageGenerationEvidence as normalizeCollectorProducedEvidence,
  parseCodexAppServerV0150ImageGenerationItemNotification as parseItemNotification,
  parseCodexAppServerV0150RawImageGenerationCompletedNotification as parseRawNotification,
  requireCompleteCodexImageGenerationEvidence
} from '../src/server/codex-app-server/image-generation-evidence.mjs';

const PROTOCOL_TOKEN = VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL;
const RESULT_PAYLOAD = `data:image/png;base64,${'A'.repeat(1024)}`;
const RESULT_SHA256 = createHash('sha256').update(RESULT_PAYLOAD, 'utf8').digest('hex');

const collectCodexAppServerV0150ImageGenerationEvidence = (options) => collectEvidence({
  ...options,
  protocolToken: PROTOCOL_TOKEN
});
const createCodexAppServerV0150ImageGenerationEvidenceAccumulator = (options) => (
  createAccumulator({ ...options, protocolToken: PROTOCOL_TOKEN })
);
const crossCheckCodexAppServerV0150ImageGenerationSnapshots = (options) => (
  crossCheckSnapshots({ ...options, protocolToken: PROTOCOL_TOKEN })
);
const parseCodexAppServerV0150ImageGenerationItemNotification = (
  notification,
  expectedIdentity = null
) => parseItemNotification(notification, expectedIdentity, PROTOCOL_TOKEN);
const parseCodexAppServerV0150RawImageGenerationCompletedNotification = (
  notification,
  expectedIdentity = null
) => parseRawNotification(notification, expectedIdentity, PROTOCOL_TOKEN);

const IDENTITY = Object.freeze({
  threadId: 'thread-019d',
  turnId: 'turn-019d',
  itemId: 'image-item-019d'
});

const imageItem = (overrides = {}) => ({
  type: 'imageGeneration',
  id: IDENTITY.itemId,
  status: 'completed',
  result: RESULT_PAYLOAD,
  revisedPrompt: null,
  savedPath: 'D:\\managed-codex\\outputs\\image-item-019d.png',
  failure: null,
  transparentBackground: false,
  ...overrides
});

const startedNotification = (overrides = {}) => ({
  emittedAtMs: 999,
  method: 'item/started',
  params: {
    threadId: IDENTITY.threadId,
    turnId: IDENTITY.turnId,
    startedAtMs: 1000,
    item: imageItem({ status: 'inProgress', result: '', savedPath: null }),
    ...overrides
  }
});

const completedNotification = (overrides = {}) => ({
  emittedAtMs: 1999,
  method: 'item/completed',
  params: {
    threadId: IDENTITY.threadId,
    turnId: IDENTITY.turnId,
    completedAtMs: 2000,
    item: imageItem(),
    ...overrides
  }
});

const rawCompletedNotification = (overrides = {}) => ({
  method: 'rawResponseItem/completed',
  params: {
    threadId: IDENTITY.threadId,
    turnId: IDENTITY.turnId,
    item: {
      type: 'image_generation_call',
      id: IDENTITY.itemId,
      status: 'completed',
      result: RESULT_PAYLOAD,
      revised_prompt: '将主体置于画面中央，柔和侧光。'
    },
    ...overrides
  }
});

const terminalTurn = (items = [imageItem()], overrides = {}) => ({
  id: IDENTITY.turnId,
  status: 'completed',
  itemsView: 'full',
  items,
  ...overrides
});

const turnCompletedNotification = (items = [imageItem()], overrides = {}) => ({
  method: 'turn/completed',
  params: {
    threadId: IDENTITY.threadId,
    turn: terminalTurn(items),
    ...overrides
  }
});

const threadReadResponse = (items = [imageItem()], overrides = {}) => ({
  thread: {
    id: IDENTITY.threadId,
    turns: [terminalTurn(items)],
    ...overrides
  }
});

const expectCode = (code) => (error) => {
  assert.ok(error instanceof CodexImageGenerationEvidenceError);
  assert.equal(error.code, code);
  return true;
};

test('collects exact item lifecycle, bound raw supplement, and both full snapshots', () => {
  const evidence = collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: IDENTITY,
    startedNotification: startedNotification(),
    completedNotification: completedNotification(),
    rawCompletedNotification: rawCompletedNotification(),
    turnCompletedNotification: turnCompletedNotification(),
    threadReadResponse: threadReadResponse()
  });

  assert.deepEqual({
    threadId: evidence.threadId,
    turnId: evidence.turnId,
    itemId: evidence.itemId
  }, IDENTITY);
  assert.equal(evidence.startedAtMs, 1000);
  assert.equal(evidence.completedAtMs, 2000);
  assert.equal(evidence.status, 'completed');
  assert.equal(Object.hasOwn(evidence, 'result'), false);
  assert.deepEqual(evidence.resultEvidence, {
    byteLength: Buffer.byteLength(RESULT_PAYLOAD, 'utf8'),
    sha256: RESULT_SHA256,
    disposition: 'discarded_saved_path_present',
    originalRetained: false
  });
  assert.equal(evidence.resultPayloadRetained, false);
  assert.equal(evidence.revisedPrompt, '将主体置于画面中央，柔和侧光。');
  assert.equal(evidence.savedPath, 'D:\\managed-codex\\outputs\\image-item-019d.png');
  assert.deepEqual(evidence.savedPathEvidence, {
    value: 'D:\\managed-codex\\outputs\\image-item-019d.png',
    disposition: 'structure_only',
    nativeAbsolute: true,
    nativeCanonical: true,
    structureOnly: true,
    fileEvidenceProven: false
  });
  assert.equal(evidence.fileEvidenceProven, false);
  assert.equal(evidence.failure, null);
  assert.equal(evidence.transparentBackground, false);
  assert.equal(evidence.rawResponseItemId, IDENTITY.itemId);
  assert.equal(evidence.rawSupplementBound, true);
  assert.deepEqual(evidence.snapshots, {
    version: 1,
    protocolVersion: '0.150',
    ...IDENTITY,
    turnCompletedVerified: true,
    threadReadVerified: true,
    turnStatus: 'completed'
  });
  assert.deepEqual(evidence.promptEvidence, {
    actualPrompt: null,
    actualPromptProven: false,
    revisedPrompt: '将主体置于画面中央，柔和侧光。'
  });
  assert.equal(evidence.evidenceComplete, false);
  assert.deepEqual(evidence.missingEvidence, ['actualPrompt', 'trustedFileReceipt']);
  assert.equal(JSON.stringify(evidence).includes(RESULT_PAYLOAD), false);
  assert.equal(Object.isFrozen(evidence), true);
  assert.equal(Object.isFrozen(evidence.snapshots), true);
  assert.equal(Object.isFrozen(evidence.promptEvidence), true);
  assert.equal(Object.isFrozen(evidence.missingEvidence), true);
});

test('rebuilds one exact completed lifecycle from a full terminal thread/read snapshot', () => {
  const evidence = collectFromThreadRead({
    ...IDENTITY,
    threadReadResponse: threadReadResponse(),
    startedAtMs: 1000,
    completedAtMs: 2000,
    protocolToken: PROTOCOL_TOKEN
  });
  assert.deepEqual({
    threadId: evidence.threadId,
    turnId: evidence.turnId,
    itemId: evidence.itemId,
    savedPath: evidence.savedPath,
    status: evidence.status
  }, {
    ...IDENTITY,
    savedPath: imageItem().savedPath,
    status: 'completed'
  });
  assert.equal(evidence.snapshots.threadReadVerified, true);
  assert.equal(evidence.snapshots.turnCompletedVerified, false);
});

test('thread/read restart evidence rejects a second ImageGen candidate and item conflict', () => {
  assert.throws(() => collectFromThreadRead({
    ...IDENTITY,
    itemId: null,
    threadReadResponse: threadReadResponse([]),
    startedAtMs: 1000,
    completedAtMs: 2000,
    protocolToken: PROTOCOL_TOKEN
  }), expectCode('CODEX_IMAGEGEN_EVIDENCE_TURN_TERMINATED_WITHOUT_IMAGE'));
  assert.throws(() => collectFromThreadRead({
    ...IDENTITY,
    threadReadResponse: threadReadResponse([
      imageItem(),
      imageItem({ id: 'image-item-second' })
    ]),
    startedAtMs: 1000,
    completedAtMs: 2000,
    protocolToken: PROTOCOL_TOKEN
  }), expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS'));
  assert.throws(() => collectFromThreadRead({
    ...IDENTITY,
    itemId: 'image-item-different',
    threadReadResponse: threadReadResponse(),
    startedAtMs: 1000,
    completedAtMs: 2000,
    protocolToken: PROTOCOL_TOKEN
  }), expectCode('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT'));
});

test('extracts the official completed failure and transparency fields without coercion', () => {
  const item = imageItem({
    status: 'failed',
    result: '',
    savedPath: null,
    failure: {
      type: 'usageLimitExceeded',
      limitId: 'image_generation',
      resetsAt: 123456789
    },
    transparentBackground: true
  });
  const parsed = parseCodexAppServerV0150ImageGenerationItemNotification(
    completedNotification({ item }),
    IDENTITY
  );

  assert.equal(parsed.status, 'failed');
  assert.equal(Object.hasOwn(parsed, 'result'), false);
  assert.deepEqual(parsed.resultEvidence, {
    byteLength: 0,
    sha256: createHash('sha256').update('', 'utf8').digest('hex'),
    disposition: 'discarded_untrusted_protocol_result',
    originalRetained: false
  });
  assert.equal(parsed.savedPath, null);
  assert.equal(parsed.savedPathEvidence.disposition, 'absent');
  assert.equal(parsed.fileEvidenceProven, false);
  assert.deepEqual(parsed.failure, {
    type: 'usageLimitExceeded',
    limitId: 'image_generation',
    resetsAt: 123456789
  });
  assert.equal(parsed.transparentBackground, true);
  assert.equal(Object.isFrozen(parsed.failure), true);
});

test('rejects unaudited identity fields and expected item conflicts', () => {
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({ itemId: 'different-item' }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({
        item: imageItem({ turnId: 'embedded-different-turn' })
      }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification(),
      { ...IDENTITY, itemId: 'expected-different-item' }
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT')
  );
});

test('rejects unknown notification kinds and missing official identities', () => {
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification({
      method: 'item/updated',
      params: completedNotification().params
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_UNSUPPORTED')
  );
  const missingTurn = completedNotification();
  delete missingTurn.params.turnId;
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(missingTurn),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification({
      ...startedNotification(),
      emittedAtMs: -1
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification({
      ...completedNotification(),
      params: { ...completedNotification().params, item: { ...imageItem(), type: 'imageView' } }
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_ITEM_TYPE_INVALID')
  );
});

test('requires the exact audited 0.150 protocol capability token', () => {
  assert.throws(
    () => parseItemNotification(completedNotification(), IDENTITY),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_PROTOCOL_UNVERIFIED')
  );
  assert.throws(
    () => parseItemNotification(
      completedNotification(),
      IDENTITY,
      {
        version: PROTOCOL_TOKEN.version,
        protocolVersion: PROTOCOL_TOKEN.protocolVersion,
        auditedSchemas: [...PROTOCOL_TOKEN.auditedSchemas]
      }
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_PROTOCOL_UNVERIFIED')
  );
  assert.doesNotThrow(() => parseItemNotification(
    completedNotification(),
    IDENTITY,
    PROTOCOL_TOKEN
  ));
});

test('raw response id null is retained as unbound and cannot supplement the formal item', () => {
  const rawNotification = rawCompletedNotification({
    item: {
      type: 'image_generation_call',
      id: null,
      status: 'completed',
      result: RESULT_PAYLOAD,
      revised_prompt: '不能作为正式 item 证据的 revised prompt'
    }
  });
  const parsedRaw = parseCodexAppServerV0150RawImageGenerationCompletedNotification(
    rawNotification,
    IDENTITY
  );
  assert.equal(parsedRaw.responseItemId, null);
  assert.equal(parsedRaw.responseItemIdentityPresent, false);
  assert.equal(parsedRaw.formalItemIdentityProven, false);
  assert.equal(parsedRaw.supplementEligible, false);
  assert.equal(Object.hasOwn(parsedRaw, 'result'), false);
  assert.equal(parsedRaw.resultEvidence.sha256, RESULT_SHA256);
  assert.equal(parsedRaw.resultEvidence.disposition, 'discarded_raw_protocol_result');
  assert.equal(JSON.stringify(parsedRaw).includes(RESULT_PAYLOAD), false);

  const evidence = collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: IDENTITY,
    startedNotification: startedNotification(),
    completedNotification: completedNotification(),
    rawCompletedNotification: rawNotification
  });
  assert.equal(evidence.rawResponseItemId, null);
  assert.equal(evidence.rawSupplementBound, false);
  assert.equal(evidence.revisedPrompt, null);
  assert.equal(JSON.stringify(evidence).includes(RESULT_PAYLOAD), false);
});

test('bound raw response content must match the formal completed item', () => {
  assert.throws(
    () => parseCodexAppServerV0150RawImageGenerationCompletedNotification(
      rawCompletedNotification({
        item: {
          type: 'image_generation_call',
          id: 'different-response-item',
          status: 'completed',
          result: 'image-generation-result',
          revised_prompt: null
        }
      }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT')
  );
  assert.throws(
    () => collectCodexAppServerV0150ImageGenerationEvidence({
      expectedIdentity: IDENTITY,
      startedNotification: startedNotification(),
      completedNotification: completedNotification(),
      rawCompletedNotification: rawCompletedNotification({
        item: {
          type: 'image_generation_call',
          id: IDENTITY.itemId,
          status: 'completed',
          result: 'different-result',
          revised_prompt: null
        }
      })
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_RAW_CONFLICT')
  );
});

test('savedPath must be absolute or null', () => {
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({ item: imageItem({ savedPath: 'outputs/image.png' }) }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SAVED_PATH_INVALID')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({
        item: imageItem({
          savedPath: 'D:\\managed-codex\\outputs\\..\\image-item-019d.png'
        })
      }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SAVED_PATH_INVALID')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({ item: imageItem({ savedPath: '/tmp/image.png' }) }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SAVED_PATH_INVALID')
  );
});

test('multiple snapshot image candidates are ambiguous even when one id is expected', () => {
  const completed = parseCodexAppServerV0150ImageGenerationItemNotification(
    completedNotification(),
    IDENTITY
  );
  assert.throws(
    () => crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: completed,
      turnCompletedNotification: turnCompletedNotification([
        imageItem(),
        imageItem({ id: 'second-image-item' })
      ])
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS')
  );
});

test('snapshot content and exact turn identity must agree with completed notification evidence', () => {
  const completed = parseCodexAppServerV0150ImageGenerationItemNotification(
    completedNotification(),
    IDENTITY
  );
  assert.throws(
    () => crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: completed,
      threadReadResponse: threadReadResponse([
        imageItem({ result: 'snapshot-result-conflict' })
      ])
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_CONFLICT')
  );
  assert.throws(
    () => crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: completed,
      threadReadResponse: threadReadResponse([imageItem()], {
        turns: [terminalTurn([imageItem()], { id: 'different-turn' })]
      })
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS')
  );
  assert.throws(
    () => crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: completed,
      turnCompletedNotification: turnCompletedNotification([imageItem()], {
        threadId: 'different-thread'
      })
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT')
  );
  assert.throws(
    () => crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: completed,
      turnCompletedNotification: turnCompletedNotification([imageItem()], {
        turn: terminalTurn([imageItem()], { itemsView: 'summary' })
      })
    }),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE')
  );
});

test('snapshot itemsView may use the 0.150 schema default of full', () => {
  const completed = parseCodexAppServerV0150ImageGenerationItemNotification(
    completedNotification(),
    IDENTITY
  );
  const completedSnapshot = turnCompletedNotification();
  const readSnapshot = threadReadResponse();
  delete completedSnapshot.params.turn.itemsView;
  delete readSnapshot.thread.turns[0].itemsView;

  const snapshots = crossCheckCodexAppServerV0150ImageGenerationSnapshots({
    completedEvidence: completed,
    turnCompletedNotification: completedSnapshot,
    threadReadResponse: readSnapshot
  });

  assert.equal(snapshots.turnCompletedVerified, true);
  assert.equal(snapshots.threadReadVerified, true);
  assert.equal(snapshots.turnStatus, 'completed');
});

test('0.150 protocol evidence never infers actual prompt from revisedPrompt', () => {
  const evidence = collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: IDENTITY,
    startedNotification: startedNotification(),
    completedNotification: completedNotification({
      item: imageItem({ revisedPrompt: '仅是 revised prompt，不是 actual original prompt' })
    })
  });
  assert.equal(evidence.promptEvidence.actualPrompt, null);
  assert.equal(evidence.promptEvidence.actualPromptProven, false);
  assert.equal(evidence.evidenceComplete, false);
  assert.throws(
    () => requireCompleteCodexImageGenerationEvidence(evidence),
    expectCode('CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE')
  );
});

test('rejects non-plain JSON objects before interpreting protocol fields', () => {
  const notification = completedNotification();
  notification.params.item = new (class ImageItem {
    constructor() {
      Object.assign(this, imageItem());
    }
  })();
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(notification),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON')
  );
});

test('enforces bounded identity and revised-prompt fields', () => {
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({ item: imageItem({ id: 'x'.repeat(513) }) })
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID')
  );
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({
        item: imageItem({ revisedPrompt: '界'.repeat(400_000) })
      })
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID')
  );
});

test('exact-identity accumulator makes identical duplicates idempotent without retaining result payloads', () => {
  const accumulator = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  const started = startedNotification();
  const completed = completedNotification();
  const raw = rawCompletedNotification();
  const turnSnapshot = turnCompletedNotification();
  const readSnapshot = threadReadResponse();

  assert.deepEqual(accumulator.addNotification(started), {
    kind: 'item/started', accepted: true, duplicate: false
  });
  assert.deepEqual(accumulator.addNotification(started), {
    kind: 'item/started', accepted: false, duplicate: true
  });
  assert.deepEqual(accumulator.addNotification(completed), {
    kind: 'item/completed', accepted: true, duplicate: false
  });
  assert.deepEqual(accumulator.addNotification(completed), {
    kind: 'item/completed', accepted: false, duplicate: true
  });
  assert.equal(accumulator.addNotification(raw).accepted, true);
  assert.equal(accumulator.addNotification(raw).duplicate, true);
  assert.equal(accumulator.addNotification(turnSnapshot).accepted, true);
  assert.equal(accumulator.addNotification(turnSnapshot).duplicate, true);
  assert.equal(accumulator.addThreadReadResponse(readSnapshot).accepted, true);
  assert.equal(accumulator.addThreadReadResponse(readSnapshot).duplicate, true);

  const state = accumulator.state();
  assert.deepEqual(state, {
    version: 1,
    protocolVersion: '0.150',
    ...IDENTITY,
    blocked: false,
    blockedCode: null,
    startedObserved: true,
    completedObserved: true,
    rawCandidateObserved: true,
    turnCompletedObserved: true,
    threadReadObserved: true,
    resultPayloadRetained: false
  });
  const evidence = accumulator.build();
  assert.equal(evidence.resultEvidence.sha256, RESULT_SHA256);
  assert.equal(evidence.resultPayloadRetained, false);
  assert.equal(JSON.stringify(evidence).includes(RESULT_PAYLOAD), false);
  assert.equal(JSON.stringify(state).includes(RESULT_PAYLOAD), false);
  assert.equal(Object.isFrozen(state), true);
});

test('accumulator poisons the identity after a conflicting duplicate instead of accepting last-write-wins', () => {
  const accumulator = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  accumulator.addItemNotification(startedNotification());
  accumulator.addItemNotification(completedNotification());
  const conflict = completedNotification({
    item: imageItem({ result: `${RESULT_PAYLOAD}conflict` })
  });

  assert.throws(
    () => accumulator.addItemNotification(conflict),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT')
  );
  assert.equal(accumulator.state().blocked, true);
  assert.equal(
    accumulator.state().blockedCode,
    'CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT'
  );
  assert.throws(
    () => accumulator.addItemNotification(completedNotification()),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT')
  );
  assert.throws(
    () => accumulator.build(),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT')
  );

  const rawConflict = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  rawConflict.addItemNotification(startedNotification());
  rawConflict.addItemNotification(completedNotification());
  assert.throws(
    () => rawConflict.addRawCompletedNotification(rawCompletedNotification({
      item: {
        type: 'image_generation_call',
        id: IDENTITY.itemId,
        status: 'completed',
        result: `${RESULT_PAYLOAD}raw-conflict`,
        revised_prompt: null
      }
    })),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_RAW_CONFLICT')
  );
  assert.equal(rawConflict.state().blocked, true);
  assert.equal(rawConflict.state().blockedCode, 'CODEX_IMAGEGEN_EVIDENCE_RAW_CONFLICT');
});

test('accumulator fail-closes second formal, raw, and snapshot image candidates', () => {
  const secondFormal = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  assert.throws(
    () => secondFormal.addItemNotification(startedNotification({
      item: imageItem({
        id: 'second-image-item',
        status: 'inProgress',
        result: '',
        savedPath: null
      })
    })),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_IMAGE_CANDIDATES')
  );
  assert.equal(secondFormal.state().blocked, true);

  const secondRaw = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  secondRaw.addRawCompletedNotification(rawCompletedNotification());
  assert.throws(
    () => secondRaw.addRawCompletedNotification(rawCompletedNotification({
      item: {
        type: 'image_generation_call',
        id: 'second-raw-item',
        status: 'completed',
        result: RESULT_PAYLOAD,
        revised_prompt: null
      }
    })),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_RAW_CANDIDATES')
  );
  assert.equal(secondRaw.state().blocked, true);

  const snapshotCandidates = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity: IDENTITY
  });
  snapshotCandidates.addItemNotification(startedNotification());
  snapshotCandidates.addItemNotification(completedNotification());
  assert.throws(
    () => snapshotCandidates.addTurnCompletedNotification(
      turnCompletedNotification([
        imageItem(),
        imageItem({ id: 'second-snapshot-image' })
      ])
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS')
  );
  assert.equal(snapshotCandidates.state().blocked, true);
});

test('critical schema objects reject unknown fields instead of silently widening evidence', () => {
  assert.throws(
    () => parseCodexAppServerV0150ImageGenerationItemNotification(
      completedNotification({
        item: imageItem({ actualPrompt: 'not part of audited schema' })
      }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT')
  );
  assert.throws(
    () => parseCodexAppServerV0150RawImageGenerationCompletedNotification(
      rawCompletedNotification({
        item: {
          ...rawCompletedNotification().params.item,
          original_prompt: 'not part of audited schema'
        }
      }),
      IDENTITY
    ),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT')
  );
});

test('receipt-facing collected evidence normalizer rebuilds exact frozen evidence and rejects tampering', () => {
  const evidence = collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: IDENTITY,
    startedNotification: startedNotification(),
    completedNotification: completedNotification(),
    rawCompletedNotification: rawCompletedNotification(),
    turnCompletedNotification: turnCompletedNotification(),
    threadReadResponse: threadReadResponse()
  });
  const normalized = normalizeCollectedEvidence(evidence, {
    expectedIdentity: IDENTITY,
    protocolToken: PROTOCOL_TOKEN
  });
  assert.deepEqual(normalized, evidence);
  assert.notEqual(normalized, evidence);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.resultEvidence), true);
  assert.equal(Object.isFrozen(normalized.savedPathEvidence), true);
  assert.equal(JSON.stringify(normalized).includes(RESULT_PAYLOAD), false);

  const tamperCases = [
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      mutate: (candidate) => { candidate.result = RESULT_PAYLOAD; }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_RESULT_SUMMARY_INVALID',
      mutate: (candidate) => { candidate.resultEvidence.sha256 = 'z'.repeat(64); }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      mutate: (candidate) => { candidate.itemId = 'other-item'; }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_FILE_PROOF_INVALID',
      mutate: (candidate) => { candidate.savedPathEvidence.fileEvidenceProven = true; }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      mutate: (candidate) => { candidate.snapshots.turnId = 'other-turn'; }
    },
    {
      code: 'CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE',
      mutate: (candidate) => { candidate.evidenceComplete = true; }
    },
    {
      code: 'CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE',
      mutate: (candidate) => {
        candidate.promptEvidence.actualPrompt = 'caller-injected prompt';
        candidate.promptEvidence.actualPromptProven = true;
      }
    },
    {
      code: 'CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE',
      mutate: (candidate) => { candidate.missingEvidence = []; }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_RAW_IDENTITY_INVALID',
      mutate: (candidate) => { candidate.rawResponseItemId = 'other-raw-item'; }
    },
    {
      code: 'CODEX_IMAGEGEN_EVIDENCE_RESULT_SUMMARY_INVALID',
      mutate: (candidate) => { candidate.resultPayloadRetained = true; }
    }
  ];
  for (const { code, mutate } of tamperCases) {
    const candidate = structuredClone(evidence);
    mutate(candidate);
    assert.throws(
      () => normalizeCollectedEvidence(candidate, {
        expectedIdentity: IDENTITY,
        protocolToken: PROTOCOL_TOKEN
      }),
      expectCode(code)
    );
  }
});

test('live receipt provenance rejects exact JSON look-alikes and accepts only collector objects', () => {
  const evidence = collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: IDENTITY,
    startedNotification: startedNotification(),
    completedNotification: completedNotification(),
    turnCompletedNotification: turnCompletedNotification(),
    threadReadResponse: threadReadResponse()
  });
  const options = {
    expectedIdentity: IDENTITY,
    protocolToken: PROTOCOL_TOKEN
  };

  const normalized = normalizeCollectorProducedEvidence(evidence, options);
  assert.deepEqual(normalized, evidence);
  assert.notEqual(normalized, evidence);
  assert.throws(
    () => normalizeCollectorProducedEvidence(structuredClone(evidence), options),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED')
  );
  assert.throws(
    () => normalizeCollectorProducedEvidence({ ...evidence }, options),
    expectCode('CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED')
  );
});
