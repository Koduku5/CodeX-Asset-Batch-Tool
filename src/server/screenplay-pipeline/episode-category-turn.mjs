import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  EPISODE_CANDIDATE_TEMPLATE_REVISION,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';

const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sourceSlice = (text, startByte, endByte) => new TextDecoder('utf-8', { fatal: true })
  .decode(Buffer.from(text, 'utf8').subarray(startByte, endByte));

const canonicalEvidence = (evidence, episode, normalizedText) => {
  const scene = episode.scenes.find(({ sceneIndex }) => sceneIndex === evidence.sceneIndex);
  if (!scene
    || evidence.startByte < scene.sourceSpan.startByte
    || evidence.endByte > scene.sourceSpan.endByte
    || evidence.startByte >= evidence.endByte) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据越出所选剧集场景范围');
  }
  let actualText;
  try {
    actualText = sourceSlice(normalizedText, evidence.startByte, evidence.endByte);
  } catch (error) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据跨度未对齐 UTF-8 原文边界', error);
  }
  if (actualText !== evidence.text) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据文本与冻结原文跨度不一致');
  }
  return Object.freeze({
    sceneIndex: scene.sceneIndex,
    sourceSpan: Object.freeze({ startByte: evidence.startByte, endByte: evidence.endByte }),
    text: actualText
  });
};

const canonicalCandidates = ({ output, category, episode, document }) => {
  const grouped = new Map();
  for (const candidate of output.candidates) {
    const proposedName = candidate.proposedName.trim();
    const visualForm = candidate.visualForm.trim();
    const key = `${proposedName}\0${visualForm}`;
    const group = grouped.get(key) ?? { proposedName, visualForm, evidence: new Map() };
    for (const rawEvidence of candidate.evidence) {
      const evidence = canonicalEvidence(rawEvidence, episode, document.normalizedText);
      group.evidence.set(
        `${evidence.sceneIndex}:${evidence.sourceSpan.startByte}:${evidence.sourceSpan.endByte}`,
        evidence
      );
    }
    grouped.set(key, group);
  }
  const ordered = [...grouped.values()].map((candidate) => ({
    ...candidate,
    evidence: [...candidate.evidence.values()].sort((left, right) => (
      left.sourceSpan.startByte - right.sourceSpan.startByte
      || left.sourceSpan.endByte - right.sourceSpan.endByte
      || left.sceneIndex - right.sceneIndex
    ))
  })).sort((left, right) => (
    left.evidence[0].sourceSpan.startByte - right.evidence[0].sourceSpan.startByte
    || compareText(left.proposedName, right.proposedName)
    || compareText(left.visualForm, right.visualForm)
  ));
  return ordered.map((candidate, offset) => Object.freeze({
    candidateId: `CAND-EP${String(episode.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[category]}-${String(offset + 1).padStart(4, '0')}`,
    episodeIndex: episode.episodeIndex,
    category,
    proposedName: candidate.proposedName,
    visualForm: candidate.visualForm,
    sourceFingerprint: document.sourceFingerprint,
    sourceOrder: offset + 1,
    evidence: candidate.evidence
  }));
};

const attemptIdentity = (value, category) => {
  const valid = (identity) => typeof identity === 'string' && identity.length > 0
    && identity.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/u.test(identity);
  if (!valid(value?.threadId) || !valid(value?.turnId)) {
    fail('EPISODE_CATEGORY_IDENTITY_INVALID', `单集 ${category} attempt 缺少 exact thread/turn`);
  }
  return { threadId: value.threadId, turnId: value.turnId };
};

export const runEpisodeCategoryTurn = async ({
  runCategoryTurn, operationId, document, episode, category, attempt,
  recordAttemptIdentity
}) => {
  const outputSchema = episodeCandidateOutputSchema({
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint
  });
  const schemaId = outputSchema.$id;
  const schemaSha256 = jsonSha256(outputSchema);
  const inputFingerprint = episodeCandidateInputFingerprint({
    sourceFingerprint: document.sourceFingerprint,
    episode,
    category,
    normalizedText: document.normalizedText
  });
  let response;
  let registeredIdentity = null;
  const registerIdentity = async (value) => {
    const identity = attemptIdentity(value, category);
    if (registeredIdentity && (registeredIdentity.threadId !== identity.threadId
      || registeredIdentity.turnId !== identity.turnId)) {
      fail('EPISODE_CATEGORY_IDENTITY_CONFLICT',
        `单集 ${category} attempt identity 不能重新绑定`);
    }
    if (!registeredIdentity) {
      await recordAttemptIdentity(identity);
      registeredIdentity = identity;
    }
  };
  try {
    response = await runCategoryTurn(Object.freeze({
      operationId,
      attempt,
      episodeIndex: episode.episodeIndex,
      category,
      sourceFingerprint: document.sourceFingerprint,
      episode: Object.freeze({
        originalLabel: episode.originalLabel,
        sourceSpan: structuredClone(episode.sourceSpan),
        scenes: structuredClone(episode.scenes),
        text: sourceSlice(document.normalizedText, episode.sourceSpan.startByte, episode.sourceSpan.endByte)
      }),
      outputSchema,
      schemaId,
      schemaSha256,
      templateRevision: EPISODE_CANDIDATE_TEMPLATE_REVISION,
      inputFingerprint,
      recordAttemptIdentity: registerIdentity
    }));
  } catch (error) {
    if (['EPISODE_CATEGORY_THREAD_REUSED', 'EPISODE_CATEGORY_IDENTITY_CONFLICT'].includes(error?.code)) {
      throw error;
    }
    const reportedIdentity = registeredIdentity ?? attemptIdentity(error, category);
    if (registeredIdentity && ((error?.threadId !== undefined
      && error.threadId !== registeredIdentity.threadId)
      || (error?.turnId !== undefined && error.turnId !== registeredIdentity.turnId))) {
      fail('EPISODE_CATEGORY_IDENTITY_CONFLICT',
        `单集 ${category} failure 不属于已持久化 exact thread/turn`);
    }
    const failure = new Error(`单集 ${category} 候选提取失败`, { cause: error });
    failure.code = error?.code ?? 'EPISODE_CATEGORY_EXTRACTION_FAILED';
    failure.failureKind = error?.outcomeUnknown === true
      ? 'outcome_unknown'
      : error?.code === 'APP_SERVER_REQUEST_TIMEOUT' ? 'timeout' : 'boundary';
    failure.outcomeUnknown = error?.outcomeUnknown === true;
    Object.assign(failure, reportedIdentity);
    throw failure;
  }
  const identity = attemptIdentity(response, category);
  if (!registeredIdentity) {
    fail('EPISODE_CATEGORY_IDENTITY_NOT_PERSISTED',
      `单集 ${category} turn 返回前未持久化 exact thread/turn`);
  }
  if (identity.threadId !== registeredIdentity.threadId
    || identity.turnId !== registeredIdentity.turnId) {
    fail('EPISODE_CATEGORY_IDENTITY_CONFLICT',
      `单集 ${category} response 不属于已持久化 exact thread/turn`);
  }
  let candidates;
  try {
    if (!response || typeof response !== 'object' || Array.isArray(response)
      || !Object.hasOwn(response, 'output') || !Array.isArray(response.toolCalls)) {
      fail('EPISODE_AGENT_RESPONSE_INVALID', `单集 ${category} Agent 响应结构无效`);
    }
    if (response.toolCalls.length > 0) {
      fail('EPISODE_AGENT_TOOL_CALL_REJECTED', `单集 ${category} Agent 不得调用工具`);
    }
    const validate = new Ajv2020({ allErrors: true, coerceTypes: false, useDefaults: false,
      removeAdditional: false, strict: true }).compile(outputSchema);
    if (!validate(response.output)) {
      fail('EPISODE_AGENT_OUTPUT_INVALID', `单集 ${category} Agent 输出不符合严格 schema`);
    }
    candidates = canonicalCandidates({ output: response.output, category, episode, document });
  } catch (error) {
    error.failureKind = error.code === 'EPISODE_CANDIDATE_EVIDENCE_INVALID'
      ? 'semantic'
      : 'structure';
    Object.assign(error, identity);
    throw error;
  }
  return Object.freeze({
    ...identity,
    checkpoint: Object.freeze({
      category,
      status: 'succeeded',
      operationId,
      sourceFingerprint: document.sourceFingerprint,
      candidateCount: candidates.length,
      schemaId,
      schemaSha256,
      templateRevision: EPISODE_CANDIDATE_TEMPLATE_REVISION,
      inputFingerprint
    }),
    candidates
  });
};
