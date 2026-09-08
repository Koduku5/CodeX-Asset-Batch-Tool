import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { screenplayPipelinePaths, fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { transactionalCommitJson } from '../../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { projectOwnerPath } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { emptyImportance, validateImportance } from '../../../engine/scripts/lib/asset-importance.mjs';
import { assessNarrativeEntity, NARRATIVE_RULE_VERSION } from './narrative-assessment.mjs';
import { narrativeParticipantCandidates } from './episode-narrative.mjs';

export const narrativeRoot = (projectRoot) => join(dirname(screenplayPipelinePaths(projectRoot).formalAssets), 'narrative');
export const narrativeBinding = (candidateIds) => jsonSha256([...candidateIds].sort());
export async function readNarrativeJson(path) {
  try { return await readBoundedImmutableJson(path, { errorCode: 'NARRATIVE_STATE_INVALID', label: '剧情评估记录' }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function readNarrativeCatalog(projectRoot) {
  const target = join(narrativeRoot(projectRoot), 'current.json');
  await assertSafeTargetChain(projectRoot, target, '剧情评估记录');
  const catalog = await readNarrativeJson(target);
  if (!catalog) return null;
  if (catalog.version !== 1 || !/^[a-f0-9]{64}$/u.test(catalog.sourceFingerprint ?? '')
    || !/^[a-f0-9]{64}$/u.test(catalog.inputHash ?? '') || !catalog.assets || Array.isArray(catalog.assets)
    || !['evidence', 'events', 'links', 'failures', 'coveredEpisodes'].every((key) => Array.isArray(catalog[key]))) {
    fail('NARRATIVE_STATE_INVALID', '剧情评估目录结构无效');
  }
  const evidence = new Set();
  for (const quote of catalog.evidence) {
    if (!quote.evidenceId || evidence.has(quote.evidenceId) || quote.sourceFingerprint !== catalog.sourceFingerprint
      || typeof quote.text !== 'string' || !quote.text || typeof quote.location !== 'string') {
      fail('NARRATIVE_STATE_INVALID', '剧情依据来源无效或重复');
    }
    evidence.add(quote.evidenceId);
  }
  for (const [binding, asset] of Object.entries(catalog.assets)) {
    validateImportance(asset.importance);
    if (!Array.isArray(asset.candidateIds) || narrativeBinding(asset.candidateIds) !== binding
      || !Array.isArray(asset.evidenceIds) || asset.evidenceIds.some((id) => !evidence.has(id))) {
      fail('NARRATIVE_STATE_INVALID', '剧情评估的资产归属或依据无效');
    }
  }
  return catalog;
}
export async function commitNarrativeCatalog(projectRoot, catalog) {
  const root = narrativeRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '剧情评估记录');
  await mkdir(root, { recursive: true });
  await transactionalCommitJson(projectOwnerPath(projectRoot, 'screenplay'), 'narrative-assessment',
    new Map([[join(root, 'current.json'), catalog]]));
}
export function buildNarrativeInput(document, candidateResults, operations) {
  const evidence = new Map();
  const addEvidence = (quote, episodeIndex) => {
    const episode = document.episodes.find((episode) => episode.episodeIndex === episodeIndex);
    const scene = episode?.scenes.find((item) => item.sceneIndex === quote.sceneIndex);
    const span = quote.sourceSpan;
    if (!scene || !span || span.startByte < scene.sourceSpan.startByte || span.endByte > scene.sourceSpan.endByte
      || Buffer.from(document.normalizedText).subarray(span.startByte, span.endByte).toString('utf8') !== quote.text) {
      fail('NARRATIVE_EVIDENCE_INVALID', '剧情证据与当前原文不一致');
    }
    const evidenceId = jsonSha256({ source: document.sourceFingerprint, episodeIndex, ...quote });
    const label = scene.originalLabel?.trim().slice(0, 450) || `本集第 ${episode.scenes.indexOf(scene) + 1} 场`;
    evidence.set(evidenceId, { evidenceId, ...quote, episodeIndex,
      sourceFingerprint: document.sourceFingerprint, location: `第 ${episodeIndex} 集 · ${label}` });
    return evidenceId;
  };
  const candidates = candidateResults.flatMap((result) => result.candidates);
  const owner = new Map();
  for (const op of operations) for (const id of op.candidateIds) owner.set(id, op);
  const localToEntities = new Map();
  for (const candidate of candidates) {
    const op = owner.get(candidate.candidateId);
    if (!op) continue;
    const id = candidate.entity?.localId;
    const entities = localToEntities.get(id) ?? new Set(); entities.add(op.identityCandidateId); localToEntities.set(id, entities);
  }
  const eventIds = new Set();
  const events = candidateResults.flatMap((result) => result.checkpoints.flatMap((checkpoint) =>
    (checkpoint.narrativeEvents ?? []).map((event) => {
      if (event.sourceFingerprint !== document.sourceFingerprint) fail('NARRATIVE_SOURCE_MISMATCH', '剧情事件来源已变化');
      if (!event.eventId || eventIds.has(event.eventId)) fail('NARRATIVE_EVENT_INVALID', '剧情事件 ID 缺失或重复');
      eventIds.add(event.eventId);
      const participants = event.participants.map((participant) => {
        if (typeof participant.name === 'string') {
          const matches = narrativeParticipantCandidates(participant, event, candidates);
          return { name: participant.name, role: participant.role, entityId: null,
            possibleEntityIds: [...new Set(matches.map((candidate) => owner.get(candidate.candidateId)?.identityCandidateId).filter(Boolean))],
            evidenceIds: participant.evidence.map((quote) => addEvidence(quote, event.episodeIndex)) };
        }
        const owners = localToEntities.get(participant.localId);
        return { ...participant, entityId: owners?.size === 1 ? [...owners][0] : null };
      });
      const entityIds = [...new Set(participants.map((participant) => participant.entityId).filter(Boolean))];
      const possibleEntityIds = [...new Set(participants.flatMap((participant) => participant.possibleEntityIds ?? []))];
      return { eventId: event.eventId, summary: event.summary, episodeIndex: event.episodeIndex, entityIds, participants,
        ...(possibleEntityIds.length ? { possibleEntityIds } : {}),
        evidenceIds: [...new Set([...event.evidence.map((quote) => addEvidence(quote, event.episodeIndex)),
          ...participants.flatMap((participant) => participant.evidenceIds ?? [])])] };
    })));
  const forms = operations.map((op) => ({
    formId: narrativeBinding(op.candidateIds), entityId: op.identityCandidateId, candidateIds: op.candidateIds,
    identityPending: (op.reviewReasons ?? []).some((reason) => ['identity', 'visual_form'].includes(reason))
      || candidates.some((candidate) => op.candidateIds.includes(candidate.candidateId)
        && localToEntities.get(candidate.entity?.localId)?.size > 1),
    name: candidates.find((candidate) => candidate.candidateId === op.referenceCandidateId)?.proposedName ?? '',
    evidenceIds: [...new Set(candidates.filter((candidate) => op.candidateIds.includes(candidate.candidateId))
      .flatMap((candidate) => [...candidate.occurrenceFacts, ...(candidate.keyEvidence ?? [])]
        .map((quote) => addEvidence(quote, candidate.episodeIndex))))]
  }));
  const sceneDirectory = document.episodes.flatMap((episode) => episode.scenes.map((scene) => ({
    sceneId: `${episode.episodeIndex}:${scene.sceneIndex}`, episodeIndex: episode.episodeIndex,
    sceneIndex: scene.sceneIndex, label: scene.originalLabel ?? ''
  })));
  const readScenes = async (ids) => ids.map((id) => {
    const row = sceneDirectory.find((scene) => scene.sceneId === id);
    if (!row) fail('NARRATIVE_SCENE_INVALID', '场景不属于当前剧本');
    const scene = document.episodes.find((episode) => episode.episodeIndex === row.episodeIndex).scenes
      .find((item) => item.sceneIndex === row.sceneIndex);
    const evidenceId = addEvidence({ sceneIndex: row.sceneIndex, sourceSpan: scene.sourceSpan,
      text: Buffer.from(document.normalizedText).subarray(scene.sourceSpan.startByte, scene.sourceSpan.endByte).toString('utf8') }, row.episodeIndex);
    return evidence.get(evidenceId);
  });
  return { forms, events, evidence, sceneDirectory, readScenes };
}

export async function runProjectNarrative({ projectRoot, document, candidateResults, operations, runTurn,
  assertActive = async () => {}, retryFailed = false, publish = true }) {
  const input = buildNarrativeInput(document, candidateResults, operations);
  const previous = await readNarrativeCatalog(projectRoot);
  const inputHash = jsonSha256({ source: document.sourceFingerprint, forms: input.forms, events: input.events,
    evidence: [...input.evidence.values()], version: NARRATIVE_RULE_VERSION });
  if (!retryFailed && previous?.inputHash === inputHash) return previous;
  const root = narrativeRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '剧情评估记录');
  await mkdir(join(root, 'checkpoints'), { recursive: true });
  const results = [];
  for (const entityId of new Set(input.forms.map((form) => form.entityId))) {
    const forms = input.forms.filter((form) => form.entityId === entityId);
    if (!input.events.length) {
      results.push({ entityId, assessments: forms.map((form) => ({ formId: form.formId, importance: emptyImportance(), evidenceIds: [] })), links: [], failures: [], coveredEpisodes: [] });
      continue;
    }
    const result = await assessNarrativeEntity({ sourceFingerprint: document.sourceFingerprint, entityId, forms,
      events: input.events, evidence: [...input.evidence.values()], sceneDirectory: input.sceneDirectory,
      readScenes: input.readScenes, runTurn, assertActive,
      readCheckpoint: (key) => readNarrativeJson(join(root, 'checkpoints', `${key}.json`)),
      writeCheckpoint: (key, value) => writeJsonFileAtomic(join(root, 'checkpoints', `${key}.json`), value)
    });
    for (const assessment of result.assessments) {
      if (forms.find((form) => form.formId === assessment.formId)?.identityPending && assessment.importance.status === 'assessed') {
        assessment.importance.status = 'needs_review';
      }
    }
    results.push(result);
  }
  const assets = Object.fromEntries(results.flatMap((result) => result.assessments.map((assessment) => {
    const form = input.forms.find((item) => item.formId === assessment.formId);
    return [assessment.formId, { ...assessment, entityId: result.entityId, candidateIds: form.candidateIds,
      importance: assessment.importance
    }];
  })));
  const catalog = { version: 1, sourceFingerprint: document.sourceFingerprint, inputHash,
    assets, evidence: [...input.evidence.values()], events: input.events,
    links: results.flatMap((result) => result.links), failures: results.flatMap((result) => result.failures),
    coveredEpisodes: [...new Set(candidateResults.map((episode) => episode.episodeIndex))].sort((a, b) => a - b) };
  await assertActive();
  if (publish) await commitNarrativeCatalog(projectRoot, catalog);
  return catalog;
}

export async function attachNarrativeImportance(projectRoot, assets, sealedAssets, sourceFingerprint) {
  const catalog = await readNarrativeCatalog(projectRoot);
  return assets.map((asset) => {
    const seal = sealedAssets.find((item) => item.assetId === asset.assetId);
    const record = seal && catalog?.assets[narrativeBinding(seal.candidateIds)];
    return { ...asset, importance: record ? { ...record.importance,
      stale: record.importance.stale || Boolean(sourceFingerprint && catalog.sourceFingerprint !== sourceFingerprint) } : asset.importance ?? emptyImportance() };
  });
}
