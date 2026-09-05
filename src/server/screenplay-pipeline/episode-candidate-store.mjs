import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

import { fail, screenplayPipelinePaths } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  episodeCandidateContext,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

const resultPath = (projectRoot, episodeIndex) => join(
  screenplayPipelinePaths(projectRoot).coreferenceCandidates,
  `第${String(episodeIndex).padStart(4, '0')}集.json`
);

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validSpan = (value) => exactKeys(value, ['endByte', 'startByte'])
  && Number.isSafeInteger(value.startByte) && Number.isSafeInteger(value.endByte)
  && value.startByte >= 0 && value.endByte > value.startByte;
const sourceSlice = (text, span) => new TextDecoder('utf-8', { fatal: true })
  .decode(Buffer.from(text, 'utf8').subarray(span.startByte, span.endByte));

const occurrenceFactMatchesDocument = (value, episode, normalizedText) => {
  if (!exactKeys(value, ['sceneIndex', 'sourceSpan', 'text'])
    || !Number.isSafeInteger(value.sceneIndex) || value.sceneIndex < 1
    || !validSpan(value.sourceSpan) || typeof value.text !== 'string' || !value.text) return false;
  const scene = episode.scenes.find(({ sceneIndex }) => sceneIndex === value.sceneIndex);
  if (!scene
    || value.sourceSpan.startByte < scene.sourceSpan.startByte
    || value.sourceSpan.endByte > scene.sourceSpan.endByte) return false;
  try {
    return sourceSlice(normalizedText, value.sourceSpan) === value.text;
  } catch {
    return false;
  }
};

const validCandidate = (value, result, document, episode, expectedSourceOrder) => {
  if (!exactKeys(value, [
    'candidateId', 'category', 'episodeIndex', 'occurrenceFacts', 'proposedName', 'scriptSetting',
    'sourceFingerprint', 'sourceOrder', ...(value?.entity ? ['entity'] : [])
  ])
    || value.episodeIndex !== result.episodeIndex
    || !EPISODE_CANDIDATE_CATEGORIES.includes(value.category)
    || value.sourceFingerprint !== document.sourceFingerprint
    || value.sourceOrder !== expectedSourceOrder
    || value.candidateId !== `CAND-EP${String(result.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[value.category]}-${String(expectedSourceOrder).padStart(4, '0')}`
    || typeof value.proposedName !== 'string' || value.proposedName !== value.proposedName.trim()
    || !value.proposedName
    || typeof value.scriptSetting !== 'string'
    || value.scriptSetting !== value.scriptSetting.trim()
    || [...value.scriptSetting].length > 4000
    || !Array.isArray(value.occurrenceFacts) || value.occurrenceFacts.length === 0
    || !value.occurrenceFacts.every((fact) => occurrenceFactMatchesDocument(
      fact, episode, document.normalizedText
    ))) return false;
  if (value.entity && (!exactKeys(value.entity, ['localId', 'name', 'aliases', 'evidence',
    ...(Object.hasOwn(value.entity, 'subjectKind') ? ['subjectKind'] : [])])
    || (Object.hasOwn(value.entity, 'subjectKind') && (value.category !== 'extras'
      || !['individual', 'group', 'unknown'].includes(value.entity.subjectKind)))
    || !new RegExp(`^ENTITY-EP${episode.episodeIndex}-${value.category}-[1-9][0-9]*$`, 'u').test(value.entity.localId)
    || typeof value.entity.name !== 'string' || !value.entity.name.trim()
    || !Array.isArray(value.entity.evidence) || value.entity.evidence.length === 0
    || !value.entity.evidence.every((fact) => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))
    || !Array.isArray(value.entity.aliases) || !value.entity.aliases.every((alias) => (
      exactKeys(alias, ['name', 'evidence']) && typeof alias.name === 'string' && alias.name.trim()
      && Array.isArray(alias.evidence) && alias.evidence.length > 0
      && alias.evidence.every((fact) => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))
    )))) return false;
  const factKeys = value.occurrenceFacts.map((fact) => (
    `${String(fact.sourceSpan.startByte).padStart(12, '0')}:`
    + `${String(fact.sourceSpan.endByte).padStart(12, '0')}:`
    + `${String(fact.sceneIndex).padStart(12, '0')}`
  ));
  return factKeys.every((key, offset) => offset === 0 || key > factKeys[offset - 1]);
};

const validCheckpoint = (value, result, document, episode, category, candidateCount) => {
  const schemaArguments = {
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint
  };
  const outputSchema = episodeCandidateOutputSchema({ ...schemaArguments,
    version: value?.schemaId?.endsWith('/v4') ? 4 : value?.schemaId?.endsWith('/v7') ? 7 : value?.schemaId?.endsWith('/v6') ? 6 : 5 });
  return exactKeys(value, [
    'candidateCount', 'category', 'inputFingerprint', 'operationId', 'schemaId', 'schemaSha256',
    'sourceFingerprint', 'status', ...(value?.narrativeEvents ? ['narrativeEvents'] : [])
  ])
    && value.category === category
    && value.status === 'succeeded'
    && value.operationId === result.operationId
    && value.sourceFingerprint === document.sourceFingerprint
    && value.candidateCount === candidateCount
    && (!(value.schemaId?.endsWith('/v7') && category === 'extras')
      || result.candidates.filter((candidate) => candidate.category === 'extras')
        .every((candidate) => ['individual', 'group', 'unknown'].includes(candidate.entity?.subjectKind)))
    && (!value.narrativeEvents || (Array.isArray(value.narrativeEvents)
      && value.narrativeEvents.every((event) => event.sourceFingerprint === document.sourceFingerprint
        && event.episodeIndex === episode.episodeIndex && typeof event.summary === 'string' && event.summary.trim()
        && Array.isArray(event.participants) && event.participants.every((participant) =>
          new RegExp(`^ENTITY-EP${episode.episodeIndex}-${category}-[1-9][0-9]*$`, 'u').test(participant.localId))
        && Array.isArray(event.evidence) && event.evidence.length > 0
        && event.evidence.every((fact) => occurrenceFactMatchesDocument(fact, episode, document.normalizedText)))))
    && value.schemaId === outputSchema.$id
    && value.schemaSha256 === jsonSha256(outputSchema)
    && value.inputFingerprint === episodeCandidateInputFingerprint({
      sourceFingerprint: document.sourceFingerprint,
      episode,
      category,
      normalizedText: document.normalizedText
    });
};

const validateResult = (value, document, expectedEpisodeIndex) => {
  const episode = document?.episodes?.find(({ episodeIndex }) => episodeIndex === expectedEpisodeIndex);
  if (!episode
    || !exactKeys(value, [
      'candidates', 'checkpoints', 'episode', 'episodeIndex', 'operationId', 'sourceFingerprint',
      'status'
    ])
    || value.status !== 'succeeded'
    || value.episodeIndex !== expectedEpisodeIndex
    || !episodeOperationIdIsValid(value.operationId)
    || value.sourceFingerprint !== document.sourceFingerprint
    || !isDeepStrictEqual(value.episode, Object.hasOwn(value.episode ?? {}, 'text')
      ? episodeCandidateContext({ episode, normalizedText: document.normalizedText }) : episode)
    || !Array.isArray(value.checkpoints)
    || value.checkpoints.length !== EPISODE_CANDIDATE_CATEGORIES.length
    || !Array.isArray(value.candidates)) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选持久状态字段无效');
  }
  const counts = Object.fromEntries(EPISODE_CANDIDATE_CATEGORIES.map((category) => [category, 0]));
  let previousCategoryOffset = 0;
  for (const candidate of value.candidates) {
    const categoryOffset = EPISODE_CANDIDATE_CATEGORIES.indexOf(candidate?.category);
    if (categoryOffset < previousCategoryOffset) {
      fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选顺序无效');
    }
    previousCategoryOffset = categoryOffset;
    counts[candidate.category] = (counts[candidate.category] ?? 0) + 1;
    if (!validCandidate(candidate, value, document, episode, counts[candidate.category])) {
      fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选证据或身份无效');
    }
  }
  if (!value.checkpoints.every((checkpoint, offset) => validCheckpoint(
    checkpoint,
    value,
    document,
    episode,
    EPISODE_CANDIDATE_CATEGORIES[offset],
    counts[EPISODE_CANDIDATE_CATEGORIES[offset]]
  ))) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选 checkpoint 无效');
  }
  return structuredClone(value);
};

export const episodeCandidateCategoryIsValid = ({
  checkpoint, candidates, document, episodeIndex, operationId, category
}) => {
  const episode = document?.episodes?.find((item) => item.episodeIndex === episodeIndex);
  if (!episode || !EPISODE_CANDIDATE_CATEGORIES.includes(category)
    || !Array.isArray(candidates)) return false;
  const result = { episodeIndex, operationId, candidates };
  for (let offset = 0; offset < candidates.length; offset += 1) {
    if (candidates[offset]?.category !== category
      || !validCandidate(candidates[offset], result, document, episode, offset + 1)) return false;
  }
  return validCheckpoint(
    checkpoint,
    result,
    document,
    episode,
    category,
    candidates.length
  );
};

export const readEpisodeCandidateResult = async (projectRoot, episodeIndex, document) => {
  try {
    return validateResult(
      JSON.parse(await readFile(resultPath(projectRoot, episodeIndex), 'utf8')),
      document,
      episodeIndex
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'EPISODE_CANDIDATE_STATE_INVALID') throw error;
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选持久状态无法读取', error);
  }
};

export const readEpisodeCandidateResults = async (projectRoot, document) => {
  const root = screenplayPipelinePaths(projectRoot).coreferenceCandidates;
  let names;
  try {
    names = await readdir(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选目录无法读取', error);
  }
  const indexes = names.map((name) => /^第([0-9]{4,})集\.json$/u.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((left, right) => left - right);
  if (new Set(indexes).size !== indexes.length) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选目录含重复剧集结果');
  }
  const results = [];
  for (const episodeIndex of indexes) {
    results.push(await readEpisodeCandidateResult(projectRoot, episodeIndex, document));
  }
  return results;
};

export const writeEpisodeCandidateResult = async (projectRoot, result, document) => {
  const validated = validateResult(result, document, result.episodeIndex);
  const target = resultPath(projectRoot, result.episodeIndex);
  try {
    await publishJsonExclusive(target, validated);
    return structuredClone(validated);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const existing = await readEpisodeCandidateResult(projectRoot, result.episodeIndex, document);
  if (existing?.operationId === result.operationId) return existing;
  fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
};
