import { createHash } from 'node:crypto';
import { fail } from './contracts.mjs';

export const locateKeyEvidence = ({ quote, episode, document }) => {
  const scene = episode.scenes.find((item) => item.sceneIndex === quote.sceneIndex);
  if (!scene || typeof quote.text !== 'string' || !quote.text.trim()) {
    fail('EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID', '关键证据必须包含场次和原文摘录');
  }
  const text = Buffer.from(document.normalizedText, 'utf8')
    .subarray(scene.sourceSpan.startByte, scene.sourceSpan.endByte).toString('utf8');
  const position = text.indexOf(quote.text);
  if (position < 0 || text.indexOf(quote.text, position + 1) !== -1) {
    fail('EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID',
      `第 ${episode.episodeIndex} 集场次 ${quote.sceneIndex} 的摘录${position < 0 ? '与原文不一致' : '定位不唯一'}：${JSON.stringify(quote.text)}。请提供该场可唯一定位的连续原文。`);
  }
  const startByte = scene.sourceSpan.startByte + Buffer.byteLength(text.slice(0, position));
  return {
    sceneIndex: scene.sceneIndex,
    sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(quote.text) },
    text: quote.text
  };
};

// Transport deduplication only. Candidate identities and every distinct source remain intact.
export const packCandidateEvidence = (candidates, { includeOccurrences = true, narrativeEvents = [] } = {}) => {
  const texts = {};
  const evidence = {};
  const intern = (text) => {
    const id = createHash('sha256').update(text).digest('hex');
    texts[id] = text;
    return id;
  };
  const quoteRef = (candidate, fact) => {
    const record = {
      sourceFingerprint: candidate.sourceFingerprint,
      episodeIndex: candidate.episodeIndex,
      sceneIndex: fact.sceneIndex,
      sourceSpan: fact.sourceSpan,
      textId: intern(fact.text)
    };
    const id = createHash('sha256').update(JSON.stringify(record)).digest('hex');
    evidence[id] = record;
    return id;
  };
  const records = candidates.map((candidate) => ({
    candidateId: candidate.candidateId,
    category: candidate.category,
    episodeIndex: candidate.episodeIndex,
    entity: candidate.entity ? {
      localId: candidate.entity.localId,
      name: candidate.entity.name,
      ...(Object.hasOwn(candidate.entity, 'identityFacts') ? {
        identityFacts: candidate.entity.identityFacts.map(({ evidence, ...fact }) => ({ ...fact,
          evidenceIds: evidence.map(quote => quoteRef(candidate, quote)) })),
        relationships: candidate.entity.relationships.map(({ evidence, ...fact }) => ({ ...fact,
          evidenceIds: evidence.map(quote => quoteRef(candidate, quote)) }))
      } : {}),
      ...(candidate.entity.subjectKind ? { subjectKind: candidate.entity.subjectKind } : {}),
      aliases: candidate.entity.aliases.map((alias) => ({
        name: alias.name,
        evidenceIds: alias.evidence.map((fact) => quoteRef(candidate, fact))
      })),
      evidenceIds: candidate.entity.evidence.map((fact) => quoteRef(candidate, fact))
    } : { localId: candidate.candidateId, name: candidate.proposedName, aliases: [], evidenceIds: [] },
    proposedName: candidate.proposedName,
    settingTextId: intern(candidate.scriptSetting),
    ...(typeof candidate.visualDescription === 'string' ? {
      visualDescriptionTextId: intern(candidate.visualDescription),
      scriptSettingEvidenceIds: candidate.scriptSettingEvidence.map(fact => quoteRef(candidate, fact))
    } : {}),
    evidenceIds: (candidate.keyEvidence ?? candidate.occurrenceFacts).map((fact) => quoteRef(candidate, fact)),
    ...((includeOccurrences || (!candidate.keyEvidence?.length && !candidate.entity?.evidence.length)) && candidate.keyEvidence ? {
      occurrenceEvidenceIds: candidate.occurrenceFacts.map((fact) => quoteRef(candidate, fact))
    } : {})
  }));
  const events = narrativeEvents.map(({ evidence: quotes, participants, ...event }) => ({
    ...event,
    evidenceIds: quotes.map((quote) => quoteRef(event, quote)),
    participants: participants.map(({ evidence: quotes, ...participant }) => ({
      ...participant, evidenceIds: quotes.map((quote) => quoteRef(event, quote))
    }))
  }));
  return { candidates: records, texts, evidence, ...(events.length ? { narrativeEvents: events } : {}) };
};

export const readEvidenceContext = ({ document, episodeIndex, sceneIndex }) => {
  const episode = document.episodes.find((item) => item.episodeIndex === episodeIndex);
  const scene = episode?.scenes.find((item) => item.sceneIndex === sceneIndex);
  if (!scene) fail('EVIDENCE_SOURCE_INVALID', '证据出处不存在');
  return {
    sourceFingerprint: document.sourceFingerprint, episodeIndex, sceneIndex,
    sourceSpan: scene.sourceSpan,
    text: Buffer.from(document.normalizedText).subarray(
      scene.sourceSpan.startByte, scene.sourceSpan.endByte
    ).toString('utf8')
  };
};
