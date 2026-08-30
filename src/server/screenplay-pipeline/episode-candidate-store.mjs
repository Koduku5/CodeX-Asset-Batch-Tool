import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { EPISODE_CANDIDATE_CATEGORIES } from './episode-candidate-schema.mjs';

const resultPath = (projectRoot, episodeIndex) => join(
  screenplayPipelinePaths(projectRoot).coreferenceCandidates,
  `第${String(episodeIndex).padStart(4, '0')}集.json`
);

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validFingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const validSpan = (value) => exactKeys(value, ['endByte', 'startByte'])
  && Number.isSafeInteger(value.startByte) && Number.isSafeInteger(value.endByte)
  && value.startByte >= 0 && value.endByte > value.startByte;

const validEvidence = (value) => exactKeys(value, ['sceneIndex', 'sourceSpan', 'text'])
  && Number.isSafeInteger(value.sceneIndex) && value.sceneIndex >= 1
  && validSpan(value.sourceSpan) && typeof value.text === 'string' && value.text.length > 0;

const validCandidate = (value, result) => exactKeys(value, [
  'candidateId', 'category', 'episodeIndex', 'evidence', 'proposedName', 'sourceFingerprint',
  'sourceOrder', 'visualForm'
])
  && typeof value.candidateId === 'string' && /^CAND-EP[0-9]{4,}-[A-Z]+-[0-9]{4,}$/u.test(value.candidateId)
  && value.episodeIndex === result.episodeIndex
  && EPISODE_CANDIDATE_CATEGORIES.includes(value.category)
  && value.sourceFingerprint === result.sourceFingerprint
  && Number.isSafeInteger(value.sourceOrder) && value.sourceOrder >= 1
  && typeof value.proposedName === 'string' && value.proposedName.length > 0
  && typeof value.visualForm === 'string' && value.visualForm.length > 0
  && Array.isArray(value.evidence) && value.evidence.length > 0 && value.evidence.every(validEvidence);

const validCheckpoint = (value, result, offset) => exactKeys(value, [
  'candidateCount', 'category', 'inputFingerprint', 'operationId', 'schemaId', 'schemaSha256',
  'sourceFingerprint', 'status', 'templateRevision'
])
  && value.category === EPISODE_CANDIDATE_CATEGORIES[offset]
  && value.status === 'succeeded'
  && value.operationId === result.operationId
  && value.sourceFingerprint === result.sourceFingerprint
  && Number.isSafeInteger(value.candidateCount) && value.candidateCount >= 0
  && typeof value.schemaId === 'string' && value.schemaId.length > 0
  && validFingerprint(value.schemaSha256) && validFingerprint(value.inputFingerprint)
  && typeof value.templateRevision === 'string' && value.templateRevision.length > 0;

const validateResult = (value) => {
  if (!exactKeys(value, [
    'candidates', 'checkpoints', 'episodeIndex', 'operationId', 'sourceFingerprint', 'status'
  ])
    || value.status !== 'succeeded'
    || !Number.isSafeInteger(value.episodeIndex) || value.episodeIndex < 1
    || typeof value.operationId !== 'string' || value.operationId.length === 0
    || !validFingerprint(value.sourceFingerprint)
    || !Array.isArray(value.checkpoints)
    || value.checkpoints.length !== EPISODE_CANDIDATE_CATEGORIES.length
    || !value.checkpoints.every((checkpoint, offset) => validCheckpoint(checkpoint, value, offset))
    || !Array.isArray(value.candidates)
    || !value.candidates.every((candidate) => validCandidate(candidate, value))) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选持久状态字段无效');
  }
  return structuredClone(value);
};

export const readEpisodeCandidateResult = async (projectRoot, episodeIndex) => {
  try {
    return validateResult(JSON.parse(await readFile(resultPath(projectRoot, episodeIndex), 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'EPISODE_CANDIDATE_STATE_INVALID') throw error;
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选持久状态无法读取', error);
  }
};

export const readEpisodeCandidateResults = async (projectRoot) => {
  const root = screenplayPipelinePaths(projectRoot).coreferenceCandidates;
  let names;
  try {
    names = await readdir(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选目录无法读取', error);
  }
  const indexes = names.map((name) => /^第([0-9]+)集\.json$/u.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((left, right) => left - right);
  const results = [];
  for (const episodeIndex of indexes) {
    results.push(await readEpisodeCandidateResult(projectRoot, episodeIndex));
  }
  return results;
};

export const writeEpisodeCandidateResult = async (projectRoot, result) => {
  const validated = validateResult(result);
  const target = resultPath(projectRoot, result.episodeIndex);
  await mkdir(screenplayPipelinePaths(projectRoot).coreferenceCandidates, { recursive: true });
  await writeJsonFileAtomic(target, validated);
  return structuredClone(validated);
};

