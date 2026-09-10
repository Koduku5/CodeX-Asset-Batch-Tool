import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';
import { locateKeyEvidence } from './key-evidence.mjs';
import { canonicalEpisodeNarrative } from './episode-narrative.mjs';
import { canonicalPersonFacts } from './person-facts.mjs';
import { episodeRepairOutputSchema, validateEpisodeRepairSourceDispositions } from './episode-repair-sources.mjs';
import {
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  CURRENT_EPISODE_SCHEMA_VERSION,
  episodeCandidateContext,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';

const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sourceSlice = (text, startByte, endByte) => new TextDecoder('utf-8', { fatal: true })
  .decode(Buffer.from(text, 'utf8').subarray(startByte, endByte));

const canonicalOccurrenceFact = (fact, episode, normalizedText) => {
  const scene = episode.scenes.find(({ sceneIndex }) => sceneIndex === fact.sceneIndex);
  if (!scene) {
    fail('EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID', '出场事实越出所选剧集场景范围');
  }
  let sceneText;
  try {
    sceneText = sourceSlice(normalizedText, scene.sourceSpan.startByte, scene.sourceSpan.endByte);
  } catch (error) {
    fail('EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID', '出场事实所在场景无法读取', error);
  }
  const characterOffset = sceneText.indexOf(fact.text);
  if (characterOffset < 0) {
    fail('EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID', '出场事实文本与冻结场景原文不一致');
  }
  const startByte = scene.sourceSpan.startByte
    + Buffer.byteLength(sceneText.slice(0, characterOffset), 'utf8');
  const endByte = startByte + Buffer.byteLength(fact.text, 'utf8');
  return Object.freeze({
    sceneIndex: scene.sceneIndex,
    sourceSpan: Object.freeze({ startByte, endByte }),
    text: fact.text
  });
};

export const canonicalCandidates = ({ output, category, episode, document }) => {
  const grouped = new Map();
  const rawCandidates = output.entities ? output.entities.flatMap((entity, index) => {
    if (!Array.isArray(entity.retrievalHints)) fail('EPISODE_AGENT_OUTPUT_INVALID', '当前候选实体必须提供 retrievalHints 数组');
    const assetCategory = entity.category ?? category;
    const locate = (quote) => locateKeyEvidence({ quote, episode, document });
    const identity = {
      localId: `ENTITY-EP${episode.episodeIndex}-${assetCategory}-${index + 1}`,
      name: entity.name.trim(),
      ...(entity.subjectKind && assetCategory === 'extras' ? { subjectKind: entity.subjectKind } : {}),
      aliases: entity.aliases.map((alias) => ({ name: alias.name.trim(), evidence: alias.evidence.map(locate) })),
      ...canonicalPersonFacts({ entity, index, entities: output.entities, episodeIndex: episode.episodeIndex, locate }),
      retrievalHints: entity.retrievalHints.map(hint => ({
        searchPhrases: [...new Set(hint.searchPhrases.map(phrase => phrase.trim()))],
        qualification: hint.qualification.trim(), evidence: hint.evidence.map(locate)
      })),
      evidence: entity.evidence.map(locate)
    };
    return entity.visualForms.map((visual) => ({
      ...visual, category: assetCategory, entity: identity, occurrenceFacts: visual.occurrenceFacts ?? visual.evidence,
      ...(visual.scriptSettingEvidence ? { scriptSettingEvidence: visual.scriptSettingEvidence.map(locate) } : {}),
      ...(visual.occurrenceFacts ? { keyEvidence: visual.evidence.map(locate) } : {})
    }));
  }) : output.candidates;
  const episodeText = episodeCandidateContext({
    episode,
    normalizedText: document.normalizedText
  }).text;
  for (const [index, candidate] of rawCandidates.entries()) {
    const proposedName = candidate.proposedName.trim();
    const scriptSetting = candidate.scriptSetting.trim();
    const settingPassages = scriptSetting.split(/\r?\n/gu).map((value) => value.trim()).filter(Boolean);
    const invalidSettings = settingPassages.filter(passage => !episodeText.includes(passage));
    const subject = `实体 ${JSON.stringify(candidate.entity?.name ?? proposedName)}、造型 ${JSON.stringify(proposedName)}`;
    if (invalidSettings.length) {
      fail('EPISODE_CANDIDATE_SCRIPT_SETTING_INVALID',
        `剧本设定必须逐字来自所选剧集原文；${subject} 的 scriptSetting 中无法定位的片段：${JSON.stringify(invalidSettings)}`);
    }
    const hasVisualDescription = Object.hasOwn(candidate, 'visualDescription');
    const visualDescription = hasVisualDescription ? candidate.visualDescription.trim() : null;
    if (hasVisualDescription) {
      const unsupported = {
        scriptSetting: settingPassages.filter(passage => !candidate.scriptSettingEvidence.some(quote => quote.text.includes(passage))),
        visualDescription: visualDescription.split(/\r?\n/gu).map(value => value.trim()).filter(Boolean)
          .filter(passage => !candidate.keyEvidence.some(quote => quote.text.includes(passage)))
      };
      if (unsupported.scriptSetting.length || unsupported.visualDescription.length) {
        fail('EPISODE_CANDIDATE_SCRIPT_SETTING_INVALID',
          `剧本设定和造型描述必须分别由对应用途的连续原文证据支持；${subject} 缺少对应用途依据的片段：${JSON.stringify(unsupported)}`);
      }
    }
    const key = output.entities ? index : `${proposedName}\0${scriptSetting}`;
    const group = grouped.get(key) ?? { proposedName, scriptSetting, category: candidate.category ?? category, entity: candidate.entity,
      ...(hasVisualDescription ? { visualDescription, scriptSettingEvidence: candidate.scriptSettingEvidence } : {}),
      ...(candidate.keyEvidence ? { keyEvidence: candidate.keyEvidence } : {}), occurrenceFacts: new Map() };
    for (const rawFact of candidate.occurrenceFacts) {
      const fact = output.entities ? locateKeyEvidence({ quote: rawFact, episode, document })
        : canonicalOccurrenceFact(rawFact, episode, document.normalizedText);
      group.occurrenceFacts.set(
        `${fact.sceneIndex}:${fact.sourceSpan.startByte}:${fact.sourceSpan.endByte}`,
        fact
      );
    }
    grouped.set(key, group);
  }
  const ordered = [...grouped.values()].map((candidate) => ({
    ...candidate,
    occurrenceFacts: [...candidate.occurrenceFacts.values()].sort((left, right) => (
      left.sourceSpan.startByte - right.sourceSpan.startByte
      || left.sourceSpan.endByte - right.sourceSpan.endByte
      || left.sceneIndex - right.sceneIndex
    ))
  })).sort((left, right) => (
    Object.keys(EPISODE_CANDIDATE_CATEGORY_TOKENS).indexOf(left.category) - Object.keys(EPISODE_CANDIDATE_CATEGORY_TOKENS).indexOf(right.category)
    || left.occurrenceFacts[0].sourceSpan.startByte - right.occurrenceFacts[0].sourceSpan.startByte
    || compareText(left.proposedName, right.proposedName)
    || compareText(left.scriptSetting, right.scriptSetting)
  ));
  const orders = new Map();
  return ordered.map((candidate) => {
    const sourceOrder = (orders.get(candidate.category) ?? 0) + 1;
    orders.set(candidate.category, sourceOrder);
    return Object.freeze({
    candidateId: `CAND-EP${String(episode.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[candidate.category]}-${String(sourceOrder).padStart(4, '0')}`,
    episodeIndex: episode.episodeIndex,
    category: candidate.category,
    ...(candidate.entity ? { entity: candidate.entity } : {}),
    proposedName: candidate.proposedName,
    scriptSetting: candidate.scriptSetting,
    ...(Object.hasOwn(candidate, 'visualDescription') ? { visualDescription: candidate.visualDescription,
      scriptSettingEvidence: candidate.scriptSettingEvidence } : {}),
    sourceFingerprint: document.sourceFingerprint,
    sourceOrder,
    ...(candidate.keyEvidence ? { keyEvidence: candidate.keyEvidence } : {}),
    occurrenceFacts: candidate.occurrenceFacts
  }); });
};

export const canonicalNarrativeEvents = ({ output, category, episode, document }) => {
  const seen = new Set();
  return output.narrativeEvents.map((event, index) => {
    if (!event.summary.trim() || event.participants.some((participant) => (
      !participant.role.trim() || participant.entityIndex > output.entities.length
    ))) fail('NARRATIVE_EVENT_INVALID', '剧情事件描述或参与主体无效');
    const fingerprint = jsonSha256(event);
    if (seen.has(fingerprint)) fail('NARRATIVE_EVENT_INVALID', '剧情事件重复');
    seen.add(fingerprint);
    return {
      eventId: `NARRATIVE-EP${episode.episodeIndex}-${category}-${index + 1}`,
      summary: event.summary.trim(), episodeIndex: episode.episodeIndex,
      sourceFingerprint: document.sourceFingerprint,
      participants: event.participants.map((participant) => ({
        localId: `ENTITY-EP${episode.episodeIndex}-${category}-${participant.entityIndex}`,
        role: participant.role.trim()
      })),
      evidence: event.evidence.map((quote) => locateKeyEvidence({ quote, episode, document }))
    };
  });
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
  recordAttemptIdentity, schemaVersion = CURRENT_EPISODE_SCHEMA_VERSION, repairBindings = null
}) => {
  if (schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION) fail('SCREENPLAY_REANALYSIS_REQUIRED', '提取协议已更新，请重新分析剧本');
  const domainSchema = episodeCandidateOutputSchema({
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint,
    version: schemaVersion
  });
  const outputSchema = episodeRepairOutputSchema(domainSchema, repairBindings);
  const schemaId = domainSchema.$id;
  const schemaSha256 = jsonSha256(domainSchema);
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
      episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
      outputSchema,
      schemaId,
      schemaSha256,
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
    const detail = typeof error?.message === 'string' ? error.message.trim().slice(0, 2000) : '';
    const failure = new Error(`单集 ${category} 候选提取失败${detail ? `：${detail}` : ''}`, { cause: error });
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
  let narrativeEvents;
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
    if (repairBindings !== null) validateEpisodeRepairSourceDispositions({ output: response.output, bindings: repairBindings, episode, document });
    candidates = category === 'narrative' ? [] : canonicalCandidates({ output: response.output, category, episode, document });
    if (category === 'narrative') {
      narrativeEvents = canonicalEpisodeNarrative({ output: response.output, episode, document });
    } else if (schemaVersion >= 6 && schemaVersion < 8) {
      narrativeEvents = canonicalNarrativeEvents({ output: response.output, category, episode, document });
    }
  } catch (error) {
    error.failureKind = [
      'EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID',
      'EPISODE_CANDIDATE_SCRIPT_SETTING_INVALID'
    ].includes(error.code)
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
      inputFingerprint,
      ...(response.promptSha256 ? { promptSha256: response.promptSha256 } : {}),
      ...(narrativeEvents ? { narrativeEvents } : {})
    }),
    candidates
  });
};
