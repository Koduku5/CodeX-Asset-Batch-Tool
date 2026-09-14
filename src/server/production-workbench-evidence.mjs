import { emptyImportance } from '../../engine/scripts/lib/asset-importance.mjs';
import { isDistinctiveAlias } from '../../engine/scripts/lib/person-fact-display.mjs';
import { narrativeBinding } from './screenplay-pipeline/narrative-project.mjs';

const unique = (values) => [...new Map(values.map((value) => [
  `${value.episodeIndex}:${value.sceneIndex}:${value.sourceSpan.startByte}:${value.sourceSpan.endByte}`, value
])).values()].sort((left, right) => left.episodeIndex - right.episodeIndex
  || left.sourceSpan.startByte - right.sourceSpan.startByte);

// Keep only the current source encoding. Every quote still checks its current
// text, fingerprint and scene bounds; changing the source replaces the bytes.
let encodedSourceText = null;
let encodedSourceBytes = null;
const sourceBytes = (text) => {
  if (text !== encodedSourceText) {
    encodedSourceBytes = Buffer.from(text, 'utf8');
    encodedSourceText = text;
  }
  return encodedSourceBytes;
};

// Narrative catalogs validate their envelope on read. Recheck each quote
// against the current normalized source before presenting it as evidence.
export function workbenchQuote(document, quote, episodeIndex = quote.episodeIndex) {
  const episode = document?.episodes.find((item) => item.episodeIndex === episodeIndex);
  const scene = episode?.scenes.find((item) => item.sceneIndex === quote.sceneIndex);
  const span = quote.sourceSpan;
  if (!scene || !span || !Number.isSafeInteger(span.startByte) || !Number.isSafeInteger(span.endByte)
    || span.startByte < scene.sourceSpan.startByte || span.endByte > scene.sourceSpan.endByte
    || span.startByte >= span.endByte || quote.sourceFingerprint && quote.sourceFingerprint !== document.sourceFingerprint
    || sourceBytes(document.normalizedText).subarray(span.startByte, span.endByte).toString('utf8') !== quote.text) return null;
  return { episodeIndex, sceneIndex: scene.sceneIndex, text: quote.text, sourceSpan: { ...span },
    sourceFingerprint: document.sourceFingerprint,
    location: `第 ${episodeIndex} 集 · ${scene.originalLabel?.trim() || `本集第 ${episode.scenes.indexOf(scene) + 1} 场`}` };
}

// Identity review must show extraction evidence, never production guidance or
// the entity assignment which the user is still being asked to confirm.
export function workbenchIdentityEvidence(candidate, document) {
  const checked = (quotes = []) => unique(quotes.map((quote) =>
    workbenchQuote(document, quote, candidate.episodeIndex)).filter(Boolean));
  const aliases = (candidate.entity?.aliases ?? []).map((alias) => ({
    name: alias.name, evidence: checked(alias.evidence)
  })).filter((alias) => isDistinctiveAlias(alias.name) && alias.evidence.length);
  const identityEvidence = unique([...checked(candidate.entity?.evidence), ...aliases.flatMap((alias) => alias.evidence)]);
  return {
    observedName: candidate.entity?.name ?? candidate.proposedName,
    aliases,
    identityEvidence,
    identityEvidenceUnavailableReason: identityEvidence.length ? null : '原记录尚无可核验的身份与称呼依据，可展开出场事实查看已有原文。'
  };
}

export function workbenchEvidence({ asset, candidates, document, catalog, unavailableReason = null }) {
  if (unavailableReason) return { aliases: [], occurrences: [], scriptEvidence: [], importanceEvidence: [],
    importance: { ...(asset.importance ?? emptyImportance()), stale: Boolean(asset.importance) },
    evidenceUnavailableReason: unavailableReason };
  const occurrences = unique(candidates.flatMap((candidate) => candidate.occurrenceFacts
    .map((quote) => workbenchQuote(document, quote, candidate.episodeIndex))).filter(Boolean));
  const separatedEvidence = candidates.length > 0 && candidates.every(candidate => typeof candidate.visualDescription === 'string');
  const visualDescription = separatedEvidence
    ? [...new Set(candidates.flatMap(candidate => candidate.visualDescription.split('\n')).filter(Boolean))].join('\n') : undefined;
  const scriptSettingEvidence = unique(candidates.flatMap(candidate => (candidate.scriptSettingEvidence ?? [])
    .map(quote => workbenchQuote(document, quote, candidate.episodeIndex))).filter(Boolean));
  const scriptEvidence = unique(candidates.flatMap((candidate) => [...(separatedEvidence ? [] : candidate.entity?.evidence ?? []), ...(candidate.keyEvidence ?? [])]
    .map((quote) => workbenchQuote(document, quote, candidate.episodeIndex))).filter(Boolean));
  const aliasesByName = new Map();
  for (const candidate of candidates) for (const alias of workbenchIdentityEvidence(candidate, document).aliases) {
    const previous = aliasesByName.get(alias.name);
    aliasesByName.set(alias.name, { name: alias.name, evidence: unique([...(previous?.evidence ?? []), ...alias.evidence]) });
  }
  const record = catalog?.assets[narrativeBinding(asset.candidateIds)];
  const currentSource = catalog?.sourceFingerprint === document.sourceFingerprint;
  const importance = { ...(asset.importance ?? record?.importance ?? emptyImportance()) };
  const relationshipChanged = Boolean(asset.importanceStale);
  const matchesAssessment = !asset.importance || asset.importance.assessmentId === record?.importance.assessmentId;
  const quotes = currentSource && matchesAssessment && !relationshipChanged ? (catalog?.evidence ?? [])
    .filter((quote) => record?.evidenceIds.includes(quote.evidenceId)) : [];
  const checked = quotes.map((quote) => workbenchQuote(document, quote));
  const valid = checked.every(Boolean);
  importance.stale ||= Boolean((record && !currentSource) || !matchesAssessment || !valid || relationshipChanged);
  return { aliases: [...aliasesByName.values()], occurrences, scriptEvidence, scriptSettingEvidence,
    ...(separatedEvidence ? { visualDescription } : {}), importance, importanceEvidence: valid ? unique(checked) : [],
    evidenceUnavailableReason: relationshipChanged ? '实体或造型关系已经修改，原重要性结论需重新核实。'
      : !valid ? '重要性依据与当前原文位置不一致，暂不显示这些片段。'
      : record && !currentSource ? '重要性评估属于其他剧本版本，暂不显示旧依据。'
        : !occurrences.length ? '当前条目没有可核验的出场事实。' : null };
}
