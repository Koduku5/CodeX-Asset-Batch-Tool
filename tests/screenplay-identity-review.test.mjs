import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { nativeEntitiesFixture } from './fixtures/screenplay-native-entities.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';

const createFixture = async (context, {
  runCategoryTurn, runMergeTurn, reviewMaybeFault, sealMaybeFault
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-review-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');
  const workspace = createSoftwareWorkspace({
    softwareRoot,
    engineRoot
  });
  return {
    engineRoot,
    softwareRoot,
    workspace,
    supervisor: createScreenplayPipelineSupervisor({
      workspace,
      ...(runCategoryTurn ? { runEpisodeSession: nativeSessionFixture(async (task, input) => {
        if (task.category === 'narrative') return { narrativeEvents: [] };
        const answer = await runCategoryTurn({ ...input, category: task.category,
          attempt: input.session.turns.length + 1, recordAttemptIdentity: async () => {} });
        return { entities: nativeEntitiesFixture(answer.output.candidates, task, input) };
      }) } : {}),
      ...(runMergeTurn ? { runMergeTurn } : {}),
      ...(reviewMaybeFault ? { reviewMaybeFault } : {}),
      ...(sealMaybeFault ? { sealMaybeFault } : {})
    })
  };
};

const emptyCategoryTurn = async (invocation) => {
  const threadId = `${invocation.category}-thread-${invocation.attempt}`;
  const turnId = `${invocation.category}-turn-${invocation.attempt}`;
  await invocation.recordAttemptIdentity({ threadId, turnId });
  return {
    threadId,
    turnId,
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      candidates: []
    },
    toolCalls: []
  };
};

const groupMergeCandidatesByCategory = async (invocation, reviewReasons = []) => {
  const declaredReviewReasons = Array.isArray(reviewReasons) ? reviewReasons : [];
  if (invocation.forms) return { assessments: invocation.forms.map(form => ({ formId: form.formId,
    status: 'assessed', level: 'general', reason: '在该场出现', tags: [], focus: '', evidenceIds: form.evidenceIds })),
    links: [], requestedSceneIds: [] };
  if (invocation.phase === 'association_coverage') {
    const answer = coverageAnswerFixture(invocation);
    for (const focus of invocation.focus) {
      const candidate = invocation.directory.find(item => item.candidateId === focus.candidateId);
      const peer = invocation.directory.find(item => item.category === candidate.category && item.candidateId !== candidate.candidateId);
      if (peer) answer.results[0].associations.push({ leftCandidateId: candidate.candidateId,
        rightCandidateId: peer.candidateId, clueIds: [], reason: '测试中的共同视觉需人工核对' });
    }
    return answer;
  }
  return resolutionAnswerFixture(invocation, input => {
  const candidates = input.candidates;
  return {
    operations: [...new Set(candidates.map(({ category }) => category))].map((category) => {
      const candidateIds = candidates
        .filter((candidate) => candidate.category === category)
        .map(({ candidateId }) => candidateId);
      return {
        type: 'group', category, candidateIds, referenceCandidateId: candidateIds[0],
        identityCandidateId: candidateIds[0], entityId: '', visualId: '', visualVersion: 0, decision: 'new',
        reviewReasons: category === 'characters' ? [...declaredReviewReasons] : [],
        inputFingerprint: input.inputFingerprint,
        rulesFingerprint: input.rulesFingerprint
      };
    })
  };
  });
};

const createCommittedReviewFixture = async (context, {
  reviewMaybeFault, sealMaybeFault, propName = '铜钥匙',
  secondCharacterAppearance = '灰色工作服', secondCharacterName = '林川',
  mergeReviewReasons = ['identity']
} = {}) => {
  const screenplay = [
    '第一集 审核案件',
    '第1场 工作间',
    `林舟身穿灰色工作服，林川身穿${secondCharacterAppearance}，桌上放着旧铜钥匙。`,
    '两人拿起桌上的物件。'
  ].join('\n');
  const evidenceFor = (text) => {
    return { sceneIndex: 1, text };
  };
  const categoryTurn = async (invocation) => {
    const threadId = `${invocation.category}-thread-${invocation.attempt}`;
    const turnId = `${invocation.category}-turn-${invocation.attempt}`;
    await invocation.recordAttemptIdentity({ threadId, turnId });
    const candidates = invocation.category === 'people'
      ? [
          { proposedName: '林舟', scriptSetting: '灰色工作服', occurrenceFacts: [evidenceFor('林舟')] },
          { proposedName: secondCharacterName, scriptSetting: secondCharacterAppearance, occurrenceFacts: [evidenceFor('林川')] }
        ]
      : invocation.category === 'scene_props'
        ? [{ proposedName: propName, scriptSetting: '旧铜钥匙', occurrenceFacts: [evidenceFor('铜钥匙')] }]
        : [];
    return {
      threadId,
      turnId,
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates
      },
      toolCalls: []
    };
  };
  const fixture = await createFixture(context, {
    runCategoryTurn: categoryTurn,
    runMergeTurn: (invocation) => groupMergeCandidatesByCategory(
      invocation, mergeReviewReasons
    ),
    reviewMaybeFault,
    sealMaybeFault
  });
  const created = await fixture.supervisor.createProject({
    displayName: `正式身份审核-${Math.random()}`,
    screenplay: { filename: 'identity-review.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  const extracted = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-identity-review'
  });
  assert.ok(extracted.candidates, JSON.stringify(extracted.lastFailure));
  assert.notEqual(extracted.status, 'waiting_user_disposition', JSON.stringify(extracted.lastFailure));
  await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-identity-review',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  return { ...fixture, projectId: created.projectId };
};

const createAppearanceReviewFixture = async (context, {
  reviewMaybeFault, sealMaybeFault
  } = {}) => {
  const screenplay = [
    '第一集 多次出现',
    '第1场 工作间',
    '林舟与林川身穿工作服，桌上放着旧铜钥匙。',
    '两人拿起桌上的物件。',
    '第二集 再次出现',
    '第2场 门厅',
    '林舟仍穿工作服，再次出现。'
  ].join('\n');
  const evidenceFor = (text, from = 0) => {
    assert.notEqual(screenplay.indexOf(text, from), -1);
    return { text };
  };
  const categoryTurn = async (invocation) => {
    const threadId = `${invocation.category}-thread-${invocation.attempt}`;
    const turnId = `${invocation.category}-turn-${invocation.attempt}`;
    await invocation.recordAttemptIdentity({ threadId, turnId });
    let candidates = [];
    if (invocation.category === 'people' && invocation.episodeIndex === 1) {
      candidates = [
        { proposedName: '林舟', scriptSetting: '工作服', occurrenceFacts: [{ sceneIndex: 1, ...evidenceFor('林舟') }] },
        { proposedName: '林川', scriptSetting: '工作服', occurrenceFacts: [{ sceneIndex: 1, ...evidenceFor('林川') }] }
      ];
    } else if (invocation.category === 'people' && invocation.episodeIndex === 2) {
      candidates = [{
        proposedName: '林舟',
        scriptSetting: '工作服',
        occurrenceFacts: [{
          sceneIndex: 2,
          ...evidenceFor('林舟', screenplay.indexOf('第二集'))
        }]
      }];
    } else if (invocation.category === 'scene_props' && invocation.episodeIndex === 1) {
      candidates = [{
        proposedName: '铜钥匙',
        scriptSetting: '旧铜钥匙',
        occurrenceFacts: [{ sceneIndex: 1, ...evidenceFor('铜钥匙') }]
      }];
    }
    return {
      threadId,
      turnId,
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates
      },
      toolCalls: []
    };
  };
  const fixture = await createFixture(context, {
    runCategoryTurn: categoryTurn,
    runMergeTurn: invocation => groupMergeCandidatesByCategory(invocation, ['identity']),
    reviewMaybeFault,
    sealMaybeFault
  });
  const created = await fixture.supervisor.createProject({
    displayName: '出场次数封存',
    screenplay: { filename: 'appearance-review.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (const episodeIndex of [1, 2]) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-appearance-${episodeIndex}`
    });
  }
  await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-appearance-review',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  return { ...fixture, projectId: created.projectId };
};

const confirmAllDraftAssets = async (supervisor, projectId, review, operationPrefix) => {
  let current = review;
  for (const [offset, asset] of review.draft.assets.entries()) {
    current = await supervisor.applyReviewCommand({
      projectId,
      sourceRevision: current.draft.reference,
      operationId: `${operationPrefix}-${offset + 1}`,
      command: { type: 'confirm', draftAssetId: asset.draftAssetId }
    });
  }
  return current;
};

test('formal identity review stays closed until every frozen merge block is committed', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '审核门禁',
    screenplay: {
      filename: 'review-gate.txt',
      buffer: Buffer.from('第一集 审核门禁\n第1场 工作间\n林舟进入工作间。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  await assert.rejects(
    fixture.supervisor.startReview({ projectId: created.projectId }),
    { code: 'IDENTITY_REVIEW_MERGE_INCOMPLETE' }
  );
});

test('a persisted blocked merge keeps formal identity review closed', async (context) => {
  const fixture = await createFixture(context, {
    runCategoryTurn: async invocation => {
      const answer = await emptyCategoryTurn(invocation);
      if (invocation.category === 'people') answer.output.candidates = [{
        proposedName: '林舟', scriptSetting: '', occurrenceFacts: [{ sceneIndex: 1, text: '林舟进入工作间。' }]
      }];
      return answer;
    },
    runMergeTurn: async () => ({ invalid: true })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '审核 blocked 门禁',
    screenplay: {
      filename: 'review-blocked.txt',
      buffer: Buffer.from('第一集 审核门禁\n第1场 工作间\n林舟进入工作间。')
    }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-review-blocked'
  });
  await assert.rejects(fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-review-blocked',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  }), { code: 'MERGE_BLOCK_BLOCKED' });

  await assert.rejects(
    fixture.supervisor.startReview({ projectId: created.projectId }),
    { code: 'IDENTITY_REVIEW_MERGE_INCOMPLETE' }
  );
});

test('review persists a draft and only exposes conflicts the host has not proved resolved', async (context) => {
  const fixture = await createCommittedReviewFixture(context);

  const review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const replay = await fixture.supervisor.startReview({ projectId: fixture.projectId });

  assert.deepEqual(replay, review);
  assert.match(review.draft.reference.revisionId, /^[0-9a-f-]{36}$/u);
  assert.match(review.draft.reference.draftHash, /^[a-f0-9]{64}$/u);
  assert.equal(review.draft.assets.length, 2);
  assert.deepEqual(review.unresolvedCases.map((item) => ({
    category: item.category,
    candidateIds: item.candidateIds,
    conflictTypes: item.conflictTypes
  })), [{
    category: 'characters',
    candidateIds: ['CAND-EP0001-CHAR-0001', 'CAND-EP0001-CHAR-0002'],
    conflictTypes: ['identity']
  }]);
  assert.deepEqual(review.unresolvedCases[0].candidates.map((candidate) => candidate.occurrenceFacts), [
    [{ sceneIndex: 1, sourceSpan: review.unresolvedCases[0].candidates[0].occurrenceFacts[0].sourceSpan, text: '林舟' }],
    [{ sceneIndex: 1, sourceSpan: review.unresolvedCases[0].candidates[1].occurrenceFacts[0].sourceSpan, text: '林川' }]
  ]);
});

test('merge-declared uncertainty reaches review when deterministic name and appearance rules find no conflict', async (context) => {
  const fixture = await createCommittedReviewFixture(context, {
    secondCharacterAppearance: '',
    secondCharacterName: '林舟',
    mergeReviewReasons: ['identity', 'production_qualification']
  });
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const characterCase = review.unresolvedCases.find(({ category }) => category === 'characters');

  assert.deepEqual(characterCase.conflictTypes, ['identity', 'production_qualification']);
  assert.deepEqual(characterCase.candidates.map(({ proposedName }) => proposedName), ['林舟', '林舟']);
  await assert.rejects(fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-agent-uncertainty-rejected'
  }), { code: 'IDENTITY_REVIEW_UNRESOLVED' });

  const character = review.draft.assets.find(({ category }) => category === 'characters');
  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'confirm-agent-uncertainty',
    command: { type: 'confirm', draftAssetId: character.draftAssetId }
  });
  assert.equal(review.unresolvedCases.some(({ category }) => category === 'characters'), false);
});

test('confirming one visual asset preserves every distinct non-empty appearance description', async (context) => {
  const fixture = await createCommittedReviewFixture(context, {
    secondCharacterAppearance: '蓝色风衣',
    secondCharacterName: '林舟',
    mergeReviewReasons: ['visual_form']
  });
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const characterCase = review.unresolvedCases.find(({ category }) => category === 'characters');
  const character = review.draft.assets.find(({ category }) => category === 'characters');

  assert.deepEqual(characterCase.conflictTypes, ['visual_form']);
  assert.equal(character.scriptSetting, '灰色工作服\n\n蓝色风衣');

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'confirm-combined-appearance',
    command: { type: 'confirm', draftAssetId: character.draftAssetId }
  });
  const sealed = await fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-combined-appearance'
  });

  assert.equal(
    sealed.assets.find(({ category }) => category === 'characters').scriptSetting,
    '灰色工作服\n\n蓝色风衣'
  );
});

test('equal proposed names across host-proven categories remain legal namesakes', async (context) => {
  const fixture = await createCommittedReviewFixture(context, { propName: '林舟' });

  const review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  assert.equal(review.unresolvedCases.some(({ conflictTypes }) => (
    conflictTypes.includes('category')
  )), false);
});

test('five public review commands and undo each append one atomic immutable draft revision', async (context) => {
  const fixture = await createCommittedReviewFixture(context);
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const initial = review.draft;
  const character = initial.assets.find(({ category }) => category === 'characters');
  const prop = initial.assets.find(({ category }) => category === 'props');
  const references = [initial.reference];

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-rename-character',
    command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: '同名资产' }
  });
  references.push(review.draft.reference);
  assert.equal(review.draft.assets.find(({ draftAssetId }) => draftAssetId === character.draftAssetId).assetName, '同名资产');

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-change-prop-category',
    command: { type: 'change_category', draftAssetId: prop.draftAssetId, category: 'creatures' }
  });
  references.push(review.draft.reference);
  assert.equal(review.draft.assets.find(({ draftAssetId }) => draftAssetId === prop.draftAssetId).category, 'creatures');

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-split-character',
    command: {
      type: 'split',
      draftAssetId: character.draftAssetId,
      assets: character.candidateIds.map((candidateIds, index) => ({
        candidateIds: [candidateIds],
        assetName: `拆分形态${index + 1}`,
        category: 'characters'
      }))
    }
  });
  references.push(review.draft.reference);
  const splitAssets = review.draft.assets.filter(({ category }) => category === 'characters');
  assert.equal(splitAssets.length, 2);
  assert.equal(splitAssets.every(({ draftAssetId }) => draftAssetId !== character.draftAssetId), true);

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-merge-character',
    command: {
      type: 'merge',
      draftAssetIds: splitAssets.map(({ draftAssetId }) => draftAssetId),
      assetName: '同名资产'
    }
  });
  references.push(review.draft.reference);
  assert.equal(review.draft.assets.filter(({ category }) => category === 'characters').length, 1);

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-delete-prop',
    command: { type: 'delete', draftAssetId: prop.draftAssetId }
  });
  references.push(review.draft.reference);
  assert.deepEqual(review.draft.deletedCandidateIds, ['CAND-EP0001-PROP-0001']);
  const deletedReference = review.draft.reference;

  review = await fixture.supervisor.undoReview({
    projectId: fixture.projectId,
    sourceRevision: deletedReference,
    operationId: 'review-undo-delete'
  });
  references.push(review.draft.reference);
  assert.deepEqual(review.draft.deletedCandidateIds, []);
  assert.equal(review.draft.assets.some(({ draftAssetId }) => draftAssetId === prop.draftAssetId), true);
  assert.deepEqual(review.unresolvedCases, []);
  assert.equal(new Set(references.map(({ revisionId }) => revisionId)).size, references.length);
  assert.deepEqual((await fixture.supervisor.startReview({ projectId: fixture.projectId })).draft, review.draft);
});

test('review commands are idempotent by operation and reject stale or conflicting revisions', async (context) => {
  const fixture = await createCommittedReviewFixture(context);
  const initial = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const character = initial.draft.assets.find(({ category }) => category === 'characters');
  const request = {
    projectId: fixture.projectId,
    sourceRevision: initial.draft.reference,
    operationId: 'review-idempotent-rename',
    command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: '林氏角色' }
  };

  const first = await fixture.supervisor.applyReviewCommand(request);
  const replay = await fixture.supervisor.applyReviewCommand(request);
  assert.deepEqual(replay, first);
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    ...request,
    command: { ...request.command, assetName: '冲突名称' }
  }), { code: 'IDENTITY_REVIEW_OPERATION_CONFLICT' });
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    ...request,
    operationId: 'review-stale-rename',
    command: { ...request.command, assetName: '陈旧名称' }
  }), { code: 'IDENTITY_REVIEW_STALE_REVISION' });
});

test('review commands preserve occurrence facts and reject sourceless or cross-source results while allowing namesakes', async (context) => {
  const fixture = await createCommittedReviewFixture(context);
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const character = review.draft.assets.find(({ category }) => category === 'characters');
  const prop = review.draft.assets.find(({ category }) => category === 'props');
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-occurrence-edit-rejected',
    command: {
      type: 'rename', draftAssetId: character.draftAssetId, assetName: '林舟', occurrenceFacts: []
    }
  }), { code: 'IDENTITY_REVIEW_COMMAND_INVALID' });
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-sourceless-split',
    command: {
      type: 'split',
      draftAssetId: character.draftAssetId,
      assets: [
        { candidateIds: [character.candidateIds[0]], assetName: '有来源', category: 'characters' },
        { candidateIds: [], assetName: '无来源', category: 'characters' }
      ]
    }
  }), { code: 'IDENTITY_REVIEW_COMMAND_INVALID' });
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-cross-category-merge',
    command: {
      type: 'merge',
      draftAssetIds: [character.draftAssetId, prop.draftAssetId],
      assetName: '非法跨类'
    }
  }), { code: 'IDENTITY_REVIEW_CATEGORY_CROSSOVER' });
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-unknown-source-merge',
    command: {
      type: 'merge',
      draftAssetIds: [character.draftAssetId, 'draft-foreign-source'],
      assetName: '非法来源'
    }
  }), { code: 'IDENTITY_REVIEW_SOURCE_INVALID' });

  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'review-namesake-prop',
    command: { type: 'rename', draftAssetId: prop.draftAssetId, assetName: character.assetName }
  });
  assert.equal(review.draft.assets.filter(({ assetName }) => assetName === character.assetName).length, 2);
  assert.deepEqual(review.unresolvedCases[0].candidates.map(({ occurrenceFacts }) => (
    occurrenceFacts[0].text
  )), ['林舟', '林川']);
});

test('independent review services competing on one source revision produce one owner', async (context) => {
  const fixture = await createCommittedReviewFixture(context);
  const initial = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const character = initial.draft.assets.find(({ category }) => category === 'characters');
  const peer = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const results = await Promise.allSettled([
    fixture.supervisor.applyReviewCommand({
      projectId: fixture.projectId,
      sourceRevision: initial.draft.reference,
      operationId: 'review-owner-a',
      command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: 'Owner A' }
    }),
    peer.applyReviewCommand({
      projectId: fixture.projectId,
      sourceRevision: initial.draft.reference,
      operationId: 'review-owner-b',
      command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: 'Owner B' }
    })
  ]);

  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.filter(({ status }) => status === 'rejected').every(({ reason }) => (
    ['PROJECT_MUTATION_BUSY', 'IDENTITY_REVIEW_STALE_REVISION'].includes(reason.code)
  )), true);
});

test('the persistent review owner prevents independent seal and draft edit services from both committing', async (context) => {
  let pauseSeal = false;
  let releaseSeal;
  let markSealPaused;
  const sealPaused = new Promise((resolve) => { markSealPaused = resolve; });
  const resumeSeal = new Promise((resolve) => { releaseSeal = resolve; });
  const fixture = await createAppearanceReviewFixture(context, {
    reviewMaybeFault: async (point) => {
      if (!pauseSeal || point !== 'after_seal_source_validated') return;
      markSealPaused();
      await resumeSeal;
    }
  });
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  review = await confirmAllDraftAssets(
    fixture.supervisor,
    fixture.projectId,
    review,
    'confirm-seal-race'
  );
  const peerWorkspace = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    engineRoot: fixture.engineRoot
  });
  const peer = createScreenplayPipelineSupervisor({ workspace: peerWorkspace });
  const character = review.draft.assets.find(({ category }) => category === 'characters');
  pauseSeal = true;
  const seal = fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-race-owner'
  });
  await sealPaused;
  const edit = peer.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'edit-race-owner',
    command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: '竞态改名' }
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseSeal();
  const results = await Promise.allSettled([seal, edit]);

  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.filter(({ status }) => status === 'rejected').every(({ reason }) => (
    ['PROJECT_MUTATION_BUSY', 'IDENTITY_REVIEW_ALREADY_SEALED', 'IDENTITY_REVIEW_STALE_REVISION']
      .includes(reason.code)
  )), true);
});

test('seal rejects unresolved namesakes before allocating IDs and de-duplicates appearances by episode', async (context) => {
  const fixture = await createAppearanceReviewFixture(context);
  let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const character = review.draft.assets.find(({ category }) => category === 'characters');
  const prop = review.draft.assets.find(({ category }) => category === 'props');
  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-namesake-category',
    command: { type: 'change_category', draftAssetId: prop.draftAssetId, category: 'characters' }
  });
  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-namesake-name',
    command: { type: 'rename', draftAssetId: prop.draftAssetId, assetName: character.assetName }
  });
  await assert.rejects(fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-unresolved-rejected'
  }), { code: 'IDENTITY_REVIEW_UNRESOLVED' });
  review = await confirmAllDraftAssets(
    fixture.supervisor,
    fixture.projectId,
    review,
    'confirm-seal-asset'
  );

  await assert.rejects(fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-user-id-rejected',
    assetIds: ['CHAR-999']
  }), { code: 'IDENTITY_SEAL_ID_AUTHORITY_VIOLATION' });
  await assert.rejects(fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-duplicate-name-rejected'
  }), { code: 'IDENTITY_REVIEW_DUPLICATE_NAME' });
  review = await fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'resolve-seal-name',
    command: { type: 'rename', draftAssetId: prop.draftAssetId, assetName: '铜钥匙造型' }
  });
  const sealed = await fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-host-ids'
  });

  assert.deepEqual(sealed.assets.map(({ assetId, assetName, scriptSetting }) => ({
    assetId, assetName, scriptSetting
  })), [
    { assetId: 'CHAR-001-EP1', assetName: '林舟', scriptSetting: '工作服' },
    { assetId: 'CHAR-002-EP1', assetName: '铜钥匙造型', scriptSetting: '旧铜钥匙' }
  ]);
  const sealedCharacter = sealed.assets.find(({ draftAssetId }) => draftAssetId === character.draftAssetId);
  const sealedProp = sealed.assets.find(({ draftAssetId }) => draftAssetId === prop.draftAssetId);
  assert.equal(sealedCharacter.appearanceCount, 2);
  assert.deepEqual(sealed.occurrenceFacts.filter(({ assetId }) => (
    assetId === sealedCharacter.assetId
  )), [
    { assetId: 'CHAR-001-EP1', episodeIndex: 1, sceneIndex: 1, text: '林舟' },
    { assetId: 'CHAR-001-EP1', episodeIndex: 1, sceneIndex: 1, text: '林川' },
    { assetId: 'CHAR-001-EP1', episodeIndex: 2, sceneIndex: 2, text: '林舟' }
  ]);
  assert.equal(sealedProp.appearanceCount, 1);
  assert.deepEqual(sealed.occurrenceFacts.filter(({ assetId }) => (
    assetId === sealedProp.assetId
  )), [
    { assetId: 'CHAR-002-EP1', episodeIndex: 1, sceneIndex: 1, text: '铜钥匙' }
  ]);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  await assert.rejects(access(storage.formalAssets), { code: 'ENOENT' });
  assert.deepEqual(await fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-host-ids'
  }), sealed);
  assert.deepEqual(await fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'resume-delivery-after-seal'
  }), sealed);
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'cannot-edit-after-seal',
    command: { type: 'rename', draftAssetId: character.draftAssetId, assetName: '试图修改正式身份' }
  }), { code: 'IDENTITY_REVIEW_ALREADY_SEALED' });
});

test('draft recovery closes staging, journal, revision, and CURRENT crash windows exactly once', async (context) => {
  const faultPoints = [
    'after_review_staging_persisted',
    'after_review_journal_prepared',
    'after_review_revision_installed',
    'before_review_current_switched',
    'after_review_current_switched'
  ];
  for (const faultPoint of faultPoints) {
    let injected = false;
    const fixture = await createCommittedReviewFixture(context, {
      reviewMaybeFault: async (point) => {
        if (!injected && point === faultPoint) {
          injected = true;
          throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_REVIEW_CRASH' });
        }
      }
    });
    await assert.rejects(
      fixture.supervisor.startReview({ projectId: fixture.projectId }),
      { code: 'INJECTED_REVIEW_CRASH' }
    );
    const peer = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
    const recovered = await peer.startReview({ projectId: fixture.projectId });
    assert.deepEqual(await peer.startReview({ projectId: fixture.projectId }), recovered);
    const project = await fixture.workspace.getProject(fixture.projectId);
    const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
    assert.equal((await readdir(storage.identityReviewRevisions)).length, 1);
    assert.deepEqual(await readdir(storage.identityReviewStaging), []);
    await assert.rejects(access(storage.identityReviewJournal), { code: 'ENOENT' });
  }
});

test('seal recovery closes precommit and commit crash windows without publishing current formal assets', async (context) => {
  for (const faultPoint of [
    'after_seal_precommit',
    'after_seal_transaction_target_applied',
    'after_seal_commit'
  ]) {
    let injected = false;
    const fixture = await createAppearanceReviewFixture(context, {
      sealMaybeFault: async (point) => {
        if (!injected && point === faultPoint) {
          injected = true;
          throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_SEAL_CRASH' });
        }
      }
    });
    let review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
    review = await confirmAllDraftAssets(
      fixture.supervisor,
      fixture.projectId,
      review,
      `confirm-${faultPoint}`
    );
    const request = {
      projectId: fixture.projectId,
      sourceRevision: review.draft.reference,
      operationId: `seal-recovery-${faultPoint}`
    };
    await assert.rejects(fixture.supervisor.sealReview(request), { code: 'INJECTED_SEAL_CRASH' });
    const project = await fixture.workspace.getProject(fixture.projectId);
    const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
    if (faultPoint !== 'after_seal_commit') {
      await assert.rejects(access(storage.identitySealCurrent), { code: 'ENOENT' });
      await assert.rejects(access(storage.formalAssets), { code: 'ENOENT' });
      assert.deepEqual(await readdir(storage.identitySealRevisions), []);
    }
    const peer = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
    const recovered = await peer.sealReview(request);
    assert.deepEqual(await peer.sealReview(request), recovered);
    assert.equal((await readdir(storage.identitySealRevisions)).length, 1);
    await assert.rejects(access(storage.formalAssets), { code: 'ENOENT' });
    await assert.rejects(access(storage.identitySealPrecommit), { code: 'ENOENT' });
  }
});
