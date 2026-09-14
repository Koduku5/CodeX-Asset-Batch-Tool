import { buildEpisodeAssetDirectory, validateEpisodeDirectoryReceipt } from './episode-asset-directory.mjs';
import { readDirectorySeriesSnapshot } from './directory-series-context.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

import { fail, screenplayPipelinePaths } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  episodeExtractionTasks,
  episodeCandidateContext,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { validStoredPersonFacts } from './person-facts.mjs';

const resultPath = (projectRoot, episodeIndex) => join(
  screenplayPipelinePaths(projectRoot).coreferenceCandidates,
  `第${String(episodeIndex).padStart(4, '0')}集.json`
);

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validSpan = (value) => exactKeys(value, ['endByte', 'startByte'])
  && Number.isSafeInteger(value.startByte) && Number.isSafeInteger(value.endByte)
  && value.startByte >= 0 && value.endByte > value.startByte;
// Keep one source encoding, not validation results. Every quote still checks
// its current text and exact UTF-8 span; changing projects replaces the buffer.
let encodedSourceText = null;
let encodedSourceBytes = null;
const sourceSlice = (text, span) => {
  if (text !== encodedSourceText) {
    encodedSourceBytes = Buffer.from(text, 'utf8');
    encodedSourceText = text;
  }
  return new TextDecoder('utf-8', { fatal: true })
    .decode(encodedSourceBytes.subarray(span.startByte, span.endByte));
};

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
    'sourceFingerprint', 'sourceOrder', 'association', ...(value?.entity ? ['entity'] : []),
    ...(value?.visualScope ? ['visualScope'] : []),
    ...(Object.hasOwn(value ?? {}, 'visualDescription') ? ['visualDescription', 'scriptSettingEvidence'] : []),
    ...(Object.hasOwn(value ?? {}, 'keyEvidence') ? ['keyEvidence'] : [])
  ])
    || value.episodeIndex !== result.episodeIndex
    || value.visualScope && (Array.isArray(value.visualScope) && (!value.visualScope.length || value.visualScope.length > 100)
      || (Array.isArray(value.visualScope) ? value.visualScope : [value.visualScope]).some(scope => !exactKeys(scope, ['basis', 'appliesTo', 'temporaryStates'])
      || !['observation', 'explicit_change', 'late_description', 'recollection', 'uncertain'].includes(scope.basis)
      || !Array.isArray(scope.appliesTo) || !scope.appliesTo.length
      || !scope.appliesTo.every(fact => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))
      || !Array.isArray(scope.temporaryStates) || !scope.temporaryStates.every(state =>
        exactKeys(state, ['state', 'evidence']) && typeof state.state === 'string' && state.state.trim()
        && Array.isArray(state.evidence) && state.evidence.length && state.evidence.every(fact => occurrenceFactMatchesDocument(fact, episode, document.normalizedText)))))
    || !EPISODE_CANDIDATE_CATEGORIES.includes(value.category)
    || value.sourceFingerprint !== document.sourceFingerprint
    || value.sourceOrder !== expectedSourceOrder
    || value.candidateId !== `CAND-EP${String(result.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[value.category]}-${String(expectedSourceOrder).padStart(4, '0')}`
    || typeof value.proposedName !== 'string' || value.proposedName !== value.proposedName.trim()
    || !value.proposedName
    || typeof value.scriptSetting !== 'string'
    || value.scriptSetting !== value.scriptSetting.trim()
    || [...value.scriptSetting].length > 4000
    || (Object.hasOwn(value, 'visualDescription') && (typeof value.visualDescription !== 'string'
      || value.visualDescription !== value.visualDescription.trim() || [...value.visualDescription].length > 4000
      || !Array.isArray(value.scriptSettingEvidence)
      || !value.scriptSettingEvidence.every(fact => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))
      || value.scriptSetting.split(/\r?\n/u).filter(Boolean).some(passage => !value.scriptSettingEvidence.some(quote => quote.text.includes(passage)))
      || value.visualDescription.split(/\r?\n/u).filter(Boolean).some(passage => !value.keyEvidence?.some(quote => quote.text.includes(passage)))))
    || (Object.hasOwn(value, 'keyEvidence') && (!Array.isArray(value.keyEvidence)
      || !value.keyEvidence.every((fact) => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))))
    || !Array.isArray(value.occurrenceFacts) || value.occurrenceFacts.length === 0
    || !value.occurrenceFacts.every((fact) => occurrenceFactMatchesDocument(
      fact, episode, document.normalizedText
    ))) return false;
  if (value.entity && (!exactKeys(value.entity, ['localId', 'name', 'aliases', 'evidence',
    ...(Object.hasOwn(value.entity, 'revision') ? ['revision'] : []),
    ...(Object.hasOwn(value.entity, 'identityFacts') ? ['identityFacts', 'relationships'] : []),
    ...(Object.hasOwn(value.entity, 'subjectKind') ? ['subjectKind'] : [])])
    || (Object.hasOwn(value.entity, 'subjectKind') && (value.category !== 'extras'
      || !['individual', 'group', 'unknown'].includes(value.entity.subjectKind)))
    || !new RegExp(`^ENTITY-EP${episode.episodeIndex}-${value.category}-[1-9][0-9]*$`, 'u').test(value.entity.localId)
    || typeof value.entity.name !== 'string' || !value.entity.name.trim()
    || value.entity.revision && (!exactKeys(value.entity.revision, ['canonicalName', 'mergeEntityIds', 'moveCandidateIds', 'evidence'])
      || !Array.isArray(value.entity.revision.evidence) || !value.entity.revision.evidence.length
      || !value.entity.revision.evidence.every(fact => occurrenceFactMatchesDocument(fact, episode, document.normalizedText)))
    || !validStoredPersonFacts(value.entity, fact => occurrenceFactMatchesDocument(fact, episode, document.normalizedText),
      new Set(result.candidates.filter(candidate => ['characters', 'extras'].includes(candidate.category)).map(candidate => candidate.entity?.localId)))
    || !Array.isArray(value.entity.evidence)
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
  const version = Number(/\/v(16|15|14|13|12|11|10|[4-9])$/u.exec(value?.schemaId ?? '')?.[1] ?? 5);
  const outputSchema = episodeCandidateOutputSchema({ ...schemaArguments, version });
  if (version >= 8 && (category === 'narrative'
    ? candidateCount !== 0 || !Array.isArray(value.narrativeEvents)
    : Object.hasOwn(value, 'narrativeEvents')
      || result.candidates.some((candidate) => !Array.isArray(candidate.keyEvidence)))) return false;
  if (version >= 11 && category !== 'narrative' && result.candidates.some(candidate => !Object.hasOwn(candidate, 'visualDescription'))) return false;
  if (version >= 12 && category === 'people' && result.candidates.filter(candidate => ['characters', 'extras'].includes(candidate.category))
    .some(candidate => !Object.hasOwn(candidate.entity ?? {}, 'identityFacts'))) return false;
  return exactKeys(value, [
    'candidateCount', 'category', 'inputFingerprint', 'operationId', 'schemaId', 'schemaSha256',
    'sourceFingerprint', 'status', 'directoryRevision', 'contentHash', ...(value?.narrativeEvents ? ['narrativeEvents'] : []),
    ...(Object.hasOwn(value ?? {}, 'promptSha256') ? ['promptSha256'] : [])
  ])
    && (!Object.hasOwn(value, 'promptSha256') || /^[a-f0-9]{64}$/u.test(value.promptSha256))
    && value.category === category
    && value.contentHash === jsonSha256({ candidates: result.candidates.filter(candidate => category === 'people'
      ? ['characters', 'extras'].includes(candidate.category) : category === 'scene_props'
      ? ['scenes', 'props'].includes(candidate.category) : candidate.category === category),
      ...(category === 'narrative' ? { narrativeEvents: value.narrativeEvents } : {}) })
    && value.status === 'succeeded'
    && value.operationId === result.operationId
    && value.sourceFingerprint === document.sourceFingerprint
    && value.candidateCount === candidateCount
    && (!(version >= 7 && category === 'extras')
      || result.candidates.filter((candidate) => candidate.category === 'extras')
        .every((candidate) => ['individual', 'group', 'unknown'].includes(candidate.entity?.subjectKind)))
    && (!value.narrativeEvents || (Array.isArray(value.narrativeEvents)
      && value.narrativeEvents.every((event, index) => event.sourceFingerprint === document.sourceFingerprint
        && event.episodeIndex === episode.episodeIndex && typeof event.summary === 'string' && event.summary.trim()
        && (category !== 'narrative' || event.eventId === `NARRATIVE-EP${episode.episodeIndex}-narrative-${index + 1}`)
        && Array.isArray(event.participants) && event.participants.every((participant) =>
          category === 'narrative'
            ? exactKeys(participant, ['name', 'role', 'evidence'])
              && typeof participant.name === 'string' && participant.name.trim()
              && typeof participant.role === 'string' && participant.role.trim()
              && Array.isArray(participant.evidence) && participant.evidence.length > 0
              && participant.evidence.every((fact) => occurrenceFactMatchesDocument(fact, episode, document.normalizedText))
            : new RegExp(`^ENTITY-EP${episode.episodeIndex}-${category}-[1-9][0-9]*$`, 'u').test(participant.localId))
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
  const version = value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v16')) ? 16
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v15')) ? 15
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v14')) ? 14
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v13')) ? 13
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v12')) ? 12
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v11')) ? 11
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v10')) ? 10
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v9')) ? 9
    : value?.checkpoints?.some?.((item) => item?.schemaId?.endsWith('/v8')) ? 8 : 7;
  const tasks = episodeExtractionTasks(version);
  if (!episode
    || !exactKeys(value, [
      'candidates', 'checkpoints', 'episode', 'episodeIndex', 'operationId', 'sourceFingerprint',
      'status', 'parentReview', 'directory', 'previousRevision', 'directedResults'
    ])
    || value.status !== 'succeeded'
    || value.episodeIndex !== expectedEpisodeIndex
    || !episodeOperationIdIsValid(value.operationId)
    || value.sourceFingerprint !== document.sourceFingerprint
    || !isDeepStrictEqual(value.episode, Object.hasOwn(value.episode ?? {}, 'text')
      ? episodeCandidateContext({ episode, normalizedText: document.normalizedText }) : episode)
    || !Array.isArray(value.checkpoints)
    || value.checkpoints.length !== tasks.length
    || (version >= 8 && value.checkpoints.some((item) => !item?.schemaId?.endsWith(`/v${version}`)))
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
    tasks[offset],
    tasks[offset] === 'people' ? counts.characters + counts.extras
      : tasks[offset] === 'scene_props' ? counts.scenes + counts.props : counts[tasks[offset]] ?? 0
  ))) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选 checkpoint 无效');
  }
  validateEpisodeDirectoryReceipt(value);
  return structuredClone(value);
};

export const episodeCandidateCategoryIsValid = ({
  checkpoint, candidates, document, episodeIndex, operationId, category
}) => {
  const episode = document?.episodes?.find((item) => item.episodeIndex === episodeIndex);
  const version = Number(/\/v(16|15|14|13|12|11|10|[4-9])$/u.exec(checkpoint?.schemaId ?? '')?.[1] ?? 5);
  if (!episode || !episodeExtractionTasks(version).includes(category)
    || (category === 'narrative' && candidates?.length !== 0)
    || !Array.isArray(candidates)) return false;
  const result = { episodeIndex, operationId, candidates };
  const counts = new Map();
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const candidate = candidates[offset];
    const order = (counts.get(candidate?.category) ?? 0) + 1;
    counts.set(candidate?.category, order);
    if (!(category === 'people' ? ['characters', 'extras'].includes(candidate?.category)
      : category === 'scene_props' ? ['scenes', 'props'].includes(candidate?.category) : candidate?.category === category)
      || !validCandidate(candidate, result, document, episode, order)) return false;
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
  const seriesSnapshot = await readDirectorySeriesSnapshot(projectRoot, document.sourceFingerprint);
  for (const episodeIndex of indexes) {
    const result = await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
    if (document.episodes[results.length]?.episodeIndex !== episodeIndex
      || jsonSha256(buildEpisodeAssetDirectory(result, results.at(-1)?.directory ?? null, seriesSnapshot,
        { namingVersion: result.directory.version })) !== jsonSha256(result.directory)) {
      fail('EPISODE_CANDIDATE_STATE_INVALID', '已提交目录链与逐集事实不一致');
    }
    results.push(result);
  }
  return results;
};

// Polling needs progress and the latest directory, not every cumulative
// immutable directory that preceded it. Scheduler admission still calls the
// full reader above and verifies the complete chain before dispatching work.
export const readEpisodeCandidateStatus = async (projectRoot, document) => {
  const root = screenplayPipelinePaths(projectRoot).coreferenceCandidates;
  let names;
  try {
    names = await readdir(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return { extractions: [], directory: null };
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选目录无法读取', error);
  }
  const indexes = names.map((name) => /^第([0-9]{4,})集\.json$/u.exec(name))
    .filter(Boolean).map((match) => Number(match[1])).sort((left, right) => left - right);
  if (new Set(indexes).size !== indexes.length
    || indexes.some((episodeIndex, offset) => document.episodes[offset]?.episodeIndex !== episodeIndex)) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '单集视觉形态候选目录集数不连续');
  }
  const latest = indexes.length
    ? await readEpisodeCandidateResult(projectRoot, indexes.at(-1), document)
    : null;
  return {
    extractions: indexes.map(episodeIndex => ({
      episodeIndex, status: 'succeeded', sourceFingerprint: document.sourceFingerprint
    })),
    directory: latest?.directory ?? null
  };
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
  if (existing?.operationId === result.operationId && jsonSha256(existing) === jsonSha256(validated)) return existing;
  fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
};
