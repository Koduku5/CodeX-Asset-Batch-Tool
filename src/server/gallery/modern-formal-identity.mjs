import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readIdentityJson } from '../asset-identity-storage.mjs';
import { IdentitySealStore } from '../screenplay-pipeline/identity-seal-store.mjs';
import { IdentityReviewDraftStore } from '../screenplay-pipeline/identity-review-store.mjs';
import { readScreenplayPipelineState } from '../screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResults } from '../screenplay-pipeline/episode-candidate-store.mjs';
import { fail } from './errors.mjs';

const stableStyleId = (...parts) => `style-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;

export const reviewedFormalReference = (identity, frozenSnapshot) => {
  if (identity?.decision !== 'new' || !identity.entityId) return {};
  if (identity.referenceVisualId) {
    const reference = (frozenSnapshot?.visuals ?? []).find((item) => item.visualId === identity.referenceVisualId
      && item.version === identity.referenceVisualVersion && item.entityId === identity.entityId && !item.retired);
    return reference ? { referenceVisualId: reference.visualId, referenceVisualVersion: reference.version, referenceUnresolved: false }
      : { referenceVisualId: null, referenceUnresolved: true };
  }
  const defaults = (frozenSnapshot?.visuals ?? []).filter((item) =>
    item.entityId === identity.entityId && item.isDefault === true && !item.retired);
  return { referenceVisualId: defaults.length === 1 ? defaults[0].visualId : null,
    referenceUnresolved: defaults.length !== 1 };
};

// Modern reviewed seals are authoritative without the legacy engine's usage
// export. Project their stable identities; public numbering is only a binding.
export async function readModernFormalIdentity(context, cacheRoot, {
  afterRead = async () => {}, readSeal = () => new IdentitySealStore(context.projectRoot).readCurrent()
} = {}) {
  const seal = await readSeal();
  await afterRead('identity-seal');
  if (!seal) return null;
  const draft = await new IdentityReviewDraftStore(context.projectRoot).readRevisionSnapshot(seal.sourceDraft);
  await afterRead('identity-review');
  const { document } = await readScreenplayPipelineState(context.projectRoot, context.id);
  await afterRead('screenplay-state');
  const candidates = (await readEpisodeCandidateResults(context.projectRoot, document)).flatMap((result) => result.candidates);
  await afterRead('episode-candidates');
  const byCandidate = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const matchingRoot = join(cacheRoot, 'asset-matching');
  const read = async (name) => (await readIdentityJson(context.projectRoot, join(matchingRoot, name))).value;
  const frozen = await read('series-review-snapshot.json') ?? await read('series-snapshot.json');
  await afterRead('series-review');
  const seasonUsage = await read('season-usage.json');
  await afterRead('season-usage');
  return { version: 1, settings: frozen?.settings, assets: seal.assets.map((asset) => {
    const reviewed = draft.assets.find((item) => item.draftAssetId === asset.draftAssetId);
    const identity = reviewed?.identity;
    const candidate = byCandidate.get(identity?.identityCandidateId ?? asset.candidateIds[0]);
    if (!reviewed || !candidate) fail('GALLERY_IDENTITY_INVALID', '正式资产缺少其已确认的来源身份', { status: 409 });
    const usage = seasonUsage?.assets.find((item) => item.assetId === asset.assetId);
    const visual = identity?.decision === 'reuse' ? frozen?.snapshot?.visuals.find((item) =>
      item.visualId === identity.visualId && item.version === identity.visualVersion) : null;
    const firstSeason = visual ? [...(frozen.snapshot.seasons ?? [])].filter((season) =>
      season.assets.some((item) => item.visualId === visual.visualId)).sort((a, b) => a.seasonNumber - b.seasonNumber)[0] : null;
    const originProject = visual?.sourceProjectId ?? firstSeason?.projectId;
    const originId = visual?.sourceAssetId ?? firstSeason?.assets.find((item) => item.visualId === visual.visualId)?.assetId;
    const originSeason = visual?.sourceSeasonNumber ?? firstSeason?.seasonNumber;
    const creationSource = visual?.galleryStyle?.creationSource ?? (originProject ? {
      projectId: originProject, seasonNumber: originSeason,
      galleryStyleId: stableStyleId(originProject, visual.visualId, visual.entityId)
    } : null);
    const firstFormalBinding = visual?.galleryStyle?.firstFormalBinding ?? (originProject && originId ? {
      projectId: originProject, seasonNumber: originSeason, assetId: originId, assetType: asset.category
    } : null);
    return { ...asset, internalAssetId: asset.draftAssetId,
      internalEntityId: identity?.identityCandidateId ?? asset.draftAssetId,
      historicalEntityId: usage?.entityId || identity?.entityId || null,
      visualId: usage?.visualId || identity?.visualId || null,
      entityName: candidate.entity?.name ?? candidate.proposedName,
      decision: identity?.decision ?? 'new', isDefault: false,
      ...reviewedFormalReference(identity, frozen?.snapshot),
      ...(creationSource ? { creationSource } : {}), ...(firstFormalBinding ? { firstFormalBinding } : {}) };
  }) };
}
