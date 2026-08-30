import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fail, screenplayPipelinePaths } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  EPISODE_CANDIDATE_TEMPLATE_REVISION,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';

const OPERATION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u;
const DIRECTORY_SYNC_UNSUPPORTED = new Set([
  'EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'
]);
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

const evidenceMatchesDocument = (value, episode, normalizedText) => {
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
    'candidateId', 'category', 'episodeIndex', 'evidence', 'proposedName', 'sourceFingerprint',
    'sourceOrder', 'visualForm'
  ])
    || value.episodeIndex !== result.episodeIndex
    || !EPISODE_CANDIDATE_CATEGORIES.includes(value.category)
    || value.sourceFingerprint !== document.sourceFingerprint
    || value.sourceOrder !== expectedSourceOrder
    || value.candidateId !== `CAND-EP${String(result.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[value.category]}-${String(expectedSourceOrder).padStart(4, '0')}`
    || typeof value.proposedName !== 'string' || value.proposedName !== value.proposedName.trim()
    || !value.proposedName
    || typeof value.visualForm !== 'string' || value.visualForm !== value.visualForm.trim()
    || !value.visualForm
    || !Array.isArray(value.evidence) || value.evidence.length === 0
    || !value.evidence.every((evidence) => evidenceMatchesDocument(
      evidence, episode, document.normalizedText
    ))) return false;
  const evidenceKeys = value.evidence.map((evidence) => (
    `${String(evidence.sourceSpan.startByte).padStart(12, '0')}:`
    + `${String(evidence.sourceSpan.endByte).padStart(12, '0')}:`
    + `${String(evidence.sceneIndex).padStart(12, '0')}`
  ));
  return evidenceKeys.every((key, offset) => offset === 0 || key > evidenceKeys[offset - 1]);
};

const validCheckpoint = (value, result, document, episode, category, candidateCount) => {
  const outputSchema = episodeCandidateOutputSchema({
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint
  });
  return exactKeys(value, [
    'candidateCount', 'category', 'inputFingerprint', 'operationId', 'schemaId', 'schemaSha256',
    'sourceFingerprint', 'status', 'templateRevision'
  ])
    && value.category === category
    && value.status === 'succeeded'
    && value.operationId === result.operationId
    && value.sourceFingerprint === document.sourceFingerprint
    && value.candidateCount === candidateCount
    && value.schemaId === outputSchema.$id
    && value.schemaSha256 === jsonSha256(outputSchema)
    && value.templateRevision === EPISODE_CANDIDATE_TEMPLATE_REVISION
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
      'candidates', 'checkpoints', 'episodeIndex', 'operationId', 'sourceFingerprint', 'status'
    ])
    || value.status !== 'succeeded'
    || value.episodeIndex !== expectedEpisodeIndex
    || !OPERATION_ID.test(value.operationId ?? '')
    || value.sourceFingerprint !== document.sourceFingerprint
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

const syncParentDirectory = async (target) => {
  let handle = null;
  try {
    handle = await open(dirname(target), 'r');
    await handle.sync();
  } catch (error) {
    if (process.platform !== 'win32' && !DIRECTORY_SYNC_UNSUPPORTED.has(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const installExclusiveJson = async (target, value) => {
  const temporary = `${target}.tmp-${randomUUID()}`;
  let handle = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await link(temporary, target);
      await syncParentDirectory(target);
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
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
  await mkdir(dirname(target), { recursive: true });
  if (await installExclusiveJson(target, validated)) return structuredClone(validated);
  const existing = await readEpisodeCandidateResult(projectRoot, result.episodeIndex, document);
  if (existing?.operationId === result.operationId) return existing;
  fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
};
