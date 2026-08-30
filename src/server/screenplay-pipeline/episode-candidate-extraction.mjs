import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_TEMPLATE_REVISION,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';
import {
  readEpisodeCandidateResult,
  writeEpisodeCandidateResult
} from './episode-candidate-store.mjs';

const CATEGORY_TOKENS = Object.freeze({
  characters: 'CHAR', extras: 'CROWD', scenes: 'SCENE', props: 'PROP', creatures: 'CREATURE'
});
const OPERATION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u;
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sourceSlice = (text, startByte, endByte) => new TextDecoder('utf-8', { fatal: true })
  .decode(Buffer.from(text, 'utf8').subarray(startByte, endByte));

const inputFingerprintFor = ({ document, episode, category }) => createHash('sha256')
  .update('ka-episode-candidate-input-v1\0', 'utf8')
  .update(JSON.stringify({
    sourceFingerprint: document.sourceFingerprint,
    episodeIndex: episode.episodeIndex,
    category,
    sourceSpan: episode.sourceSpan,
    text: sourceSlice(document.normalizedText, episode.sourceSpan.startByte, episode.sourceSpan.endByte)
  }), 'utf8')
  .digest('hex');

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
    candidateId: `CAND-EP${String(episode.episodeIndex).padStart(4, '0')}-${CATEGORY_TOKENS[category]}-${String(offset + 1).padStart(4, '0')}`,
    episodeIndex: episode.episodeIndex,
    category,
    proposedName: candidate.proposedName,
    visualForm: candidate.visualForm,
    sourceFingerprint: document.sourceFingerprint,
    sourceOrder: offset + 1,
    evidence: candidate.evidence
  }));
};

const runCategory = async ({ runCategoryTurn, operationId, document, episode, category }) => {
  const outputSchema = episodeCandidateOutputSchema({
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint
  });
  const schemaId = outputSchema.$id;
  const schemaSha256 = jsonSha256(outputSchema);
  const inputFingerprint = inputFingerprintFor({ document, episode, category });
  let response;
  try {
    response = await runCategoryTurn(Object.freeze({
      operationId,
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
      inputFingerprint
    }));
  } catch (error) {
    fail('EPISODE_CATEGORY_EXTRACTION_FAILED', `单集 ${category} 候选提取失败`, error);
  }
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
  const candidates = canonicalCandidates({
    output: response.output,
    category,
    episode,
    document
  });
  return Object.freeze({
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

export const extractEpisodeCandidates = async ({
  projectRoot, document, episodeIndex, operationId, runCategoryTurn
}) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) {
    fail('INVALID_EPISODE_INDEX', 'episodeIndex 必须是从 1 开始的内部剧集索引');
  }
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) {
    fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  }
  if (document.phase !== 'frozen') {
    fail('SCREENPLAY_SOURCE_NOT_FROZEN', '开始单集候选提取前必须冻结剧本来源');
  }
  const episode = document.episodes.find((item) => item.episodeIndex === episodeIndex);
  if (!episode) fail('EPISODE_NOT_FOUND', '内部 episodeIndex 不存在于规范化剧本');
  const existing = await readEpisodeCandidateResult(projectRoot, episodeIndex);
  if (existing) {
    if (existing.operationId === operationId
      && existing.sourceFingerprint === document.sourceFingerprint) return existing;
    fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
  }
  if (typeof runCategoryTurn !== 'function') {
    throw new TypeError('runCategoryTurn must be configured before episode extraction');
  }
  const categoryResults = await Promise.all(EPISODE_CANDIDATE_CATEGORIES.map((category) => (
    runCategory({ runCategoryTurn, operationId, document, episode, category })
  )));
  return writeEpisodeCandidateResult(projectRoot, Object.freeze({
    status: 'succeeded',
    operationId,
    episodeIndex,
    sourceFingerprint: document.sourceFingerprint,
    checkpoints: categoryResults.map(({ checkpoint }) => checkpoint),
    candidates: categoryResults.flatMap(({ candidates }) => candidates)
  }));
};
