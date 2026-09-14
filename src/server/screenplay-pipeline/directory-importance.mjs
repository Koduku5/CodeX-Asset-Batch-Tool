import { jsonSha256 } from './episode-candidate-schema.mjs';
import { emptyImportance } from '../../../engine/scripts/lib/asset-importance.mjs';

export const DIRECTORY_IMPORTANCE_RULE = 'protagonist-appearance-v1';
const levels = ['core', 'important', 'general', 'minor'];
const count = facts => ({ episodeCount: new Set(facts.map(f => f.episodeIndex)).size,
  sceneCount: new Set(facts.map(f => `${f.episodeIndex}:${f.sceneIndex}`)).size });

export function calculateDirectoryImportance(directory, protagonists, totalEpisodes) {
  const started = performance.now();
  const complete = directory.committedEpisodes === totalEpisodes;
  const entities = Object.fromEntries(directory.entities.filter(e => !e.redirectTo).map(entity => [entity.entityId,
    count(directory.visuals.filter(v => v.entityId === entity.entityId).flatMap(v => v.occurrenceFacts))]));
  const frequency = new Map(directory.visuals.map(visual => [visual.visualId, count(visual.occurrenceFacts)]));
  const visuals = Object.fromEntries(directory.visuals.map(visual => {
    const counts = frequency.get(visual.visualId);
    const hero = protagonists.selectedEntityIds.includes(visual.entityId);
    const links = protagonists.links.filter(link => link.entityId === visual.entityId
      && protagonists.selectedEntityIds.includes(link.protagonistEntityId));
    const known = links.filter(link => link.relation !== 'unknown' && link.evidenceIds.length);
    const base = hero ? 'core' : known.length ? levels[Math.min(...known.map(link => ({ fixed: 1, occasional: 2, none: 3 })[link.relation]))] : null;
    const population = directory.visuals.filter(item => item.category === visual.category).map(item => frequency.get(item.visualId).episodeCount).sort((a, b) => a - b);
    const threshold = population.length >= 4 ? population[Math.ceil(population.length * .75) - 1] : null;
    const promoted = complete && threshold !== null && counts.episodeCount >= Math.max(2, threshold) && ['general', 'minor'].includes(base);
    const level = promoted ? levels[levels.indexOf(base) - 1] : base;
    const computation = { ruleVersion: DIRECTORY_IMPORTANCE_RULE, directoryRevision: directory.revision,
      protagonistRevision: protagonists.revision, baseLevel: base, adjustment: promoted ? 1 : 0,
      visualEpisodes: counts.episodeCount, visualScenes: counts.sceneCount,
      entityEpisodes: entities[visual.entityId].episodeCount, entityScenes: entities[visual.entityId].sceneCount,
      coveredEpisodes: directory.committedEpisodes, totalEpisodes, complete, threshold,
      relationEvidenceIds: [...new Set(hero ? protagonists.evidenceIds ?? [] : known.flatMap(link => link.evidenceIds))] };
    const reason = !base ? '与当前主角的关系缺少足够依据，保留待核。' : `${hero ? '主角本人' : { important: '明确固定关联', general: '明确偶发关联', minor: '有依据的无关联' }[base]}；本造型出场${counts.episodeCount}集/${counts.sceneCount}场${promoted ? '，达到本类别频率阈值上调一档' : ''}。`;
    return [visual.visualId, { ...emptyImportance(), source: 'program', level,
      status: base && protagonists.status === 'assessed' ? 'assessed' : 'needs_review', reason,
      assessmentId: jsonSha256(computation), computation }];
  }));
  return { ruleVersion: DIRECTORY_IMPORTANCE_RULE, directoryRevision: directory.revision,
    protagonistRevision: protagonists.revision, entities, visuals, elapsedMs: performance.now() - started };
}
