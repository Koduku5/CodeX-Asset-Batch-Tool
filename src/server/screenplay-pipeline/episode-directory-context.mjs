import { fail } from './contracts.mjs';
import { isDistinctiveAlias } from '../../../engine/scripts/lib/person-fact-display.mjs';
import { compactDirectoryInputQuotes } from './directory-input-quotes.mjs';

const PAGE_SIZE = 40;
const INDEX_PAGE_SIZE = 200;
const MAX_PAGE_BYTES = 96 * 1024;
const CATEGORY_GROUPS = Object.freeze({
  people: ['characters', 'extras'],
  // scene_props is retained only for v15 and older receipts. Current v16
  // scheduling dispatches the two lanes below independently.
  scene_props: ['scenes', 'props'],
  scenes: ['scenes'],
  props: ['props'],
  creatures: ['creatures'],
  // Legacy category names remain readable while the v16 lane uses the
  // grouped/current names above. Narrative has no asset directory entries.
  characters: ['characters'],
  extras: ['extras'],
  narrative: []
});

const categoriesFor = category => {
  if (category === null || category === undefined) return null;
  const categories = CATEGORY_GROUPS[category];
  if (!categories) fail('EPISODE_DIRECTORY_QUERY_INVALID', '目录查询分类无效');
  return categories;
};

const aliasNames = entity => [...new Set((entity?.aliases ?? [])
  .map(alias => typeof alias === 'string' ? alias : alias?.name)
  .filter(isDistinctiveAlias))];

export function prefetchEpisodeDirectory(directory, episode, category = null) {
  const text = episode?.text ?? '';
  const categories = categoriesFor(category);
  // Retrieval priority only, not an extraction whitelist. Inventory text on a
  // displayed panel often has longer exact names than the objects used in
  // action lines. Keep all entries queryable and the entire episode intact.
  const actionLines = category === 'props' ? text.split(/\r?\n/u).filter(line => /^\s*[△▲]/u.test(line)) : [];
  // Prefer the most specific direct hits.  The old implementation took the
  // first eight entities in directory order, which meant a long-lived props
  // directory often prefetched generic early entries (for example "宝箱")
  // while the episode was actually using later entries such as a reward
  // panel.  The model then had to spend one or more extra turns asking for
  // the details that the host could have sent in the first request.
  const matches = (directory?.entities ?? []).filter(entity => !entity.redirectTo
    && (!categories || categories.includes(entity.category)))
    .map(entity => {
      const terms = [{ value: entity.name, kind: 2 }, ...aliasNames(entity).map(value => ({ value, kind: 1 }))]
        .filter(item => item.value?.length >= 2);
      const hits = terms.map(item => ({ ...item, at: text.indexOf(item.value),
        action: actionLines.some(line => line.includes(item.value)) ? 1 : 0 })).filter(item => item.at >= 0);
      if (!hits.length) return null;
      const best = hits.sort((left, right) => right.action - left.action || right.kind - left.kind
        || right.value.length - left.value.length || left.at - right.at)[0];
      return { entity, at: best.at, action: best.action, kind: best.kind, length: best.value.length };
    }).filter(Boolean)
    .sort((left, right) => right.action - left.action || right.kind - left.kind || right.length - left.length || left.at - right.at);
  const entityIds = matches.slice(0, 8).map(match => match.entity.entityId);
  if (!entityIds.length) return [];
  try { return [readEpisodeDirectoryPage(directory, { entityIds, category })]; }
  catch (error) { if (error.code !== 'EPISODE_DIRECTORY_CAPACITY') throw error; }
  // If all direct hits do not fit even after lossless compression, pack
  // individually bounded pages against the actual input budget;
  // don't repeatedly drop the last name (often a short protagonist name).
  const pages = [];
  for (const entityId of entityIds) {
    let page;
    try { page = readEpisodeDirectoryPage(directory, { entityIds: [entityId], category }); }
    catch (error) {
      if (error.code !== 'EPISODE_DIRECTORY_CAPACITY') throw error;
      continue;
    }
    const input = compactDirectoryInputQuotes({ readPages: [...pages, page] });
    if (Buffer.byteLength(JSON.stringify(input)) <= MAX_PAGE_BYTES) pages.push(page);
  }
  return pages;
}

// A directory request can take several turns.  Keep the complete facts in
// the first requested-entity page, but do not send the same detail twice when
// the model asks for an entity that was already prefetched.  Previously every
// page was appended verbatim, so a props or people lane accumulated the first
// index page, the prefetch page, and each repeated detail page in every later
// request.
export function compactEpisodeDirectoryReadPages(pages = []) {
  const seenDetails = new Set();
  const seenIndexPages = new Set();
  return pages.flatMap(page => {
    if (!page || page.coverage !== 'requested_entities') {
      if (!page || page.coverage !== 'index_page') return page ? [page] : [];
      // Index pages never contain fact bodies.  Keep the identifiers and
      // lookup labels, but drop transport metadata and counters that only
      // repeat information already present on the current directory page.
      const compacted = {
        coverage: 'index_page',
        revision: page.revision ?? null,
        totalEntities: page.totalEntities,
        nextCursor: page.nextCursor ?? null,
        truncated: page.truncated === true,
        entities: (page.entities ?? []).map(entity => ({
          entityId: entity.entityId, category: entity.category, name: entity.name,
          aliases: entity.aliases ?? []
        })),
        visuals: (page.visuals ?? []).map(visual => ({
          entityId: visual.entityId, visualId: visual.visualId, label: visual.label,
          ...(visual.frozenSource ? { frozenSource: visual.frozenSource } : {})
        }))
      };
      // A directory query response can include the same index page that was
      // already sent on the previous turn.  It is immutable for this
      // revision, so carry it once instead of multiplying input tokens.
      const key = JSON.stringify(compacted);
      if (seenIndexPages.has(key)) return [];
      seenIndexPages.add(key);
      return [compacted];
    }
    const entities = (page.entities ?? []).filter(entity => {
      if (seenDetails.has(entity.entityId)) return false;
      seenDetails.add(entity.entityId);
      return true;
    });
    if (!entities.length) return [];
    const entityIds = new Set(entities.map(entity => entity.entityId));
    return [{ ...page, entities,
      visuals: (page.visuals ?? []).filter(visual => entityIds.has(visual.entityId)) }];
  });
}

// The current response page participates in deduplication too. Keep it intact
// (including its cursor and counters), and carry only distinct earlier pages.
export function assembleEpisodeDirectoryInput(page, pages = []) {
  const readPages = compactEpisodeDirectoryReadPages([page, ...pages]).slice(1);
  return compactDirectoryInputQuotes({ directory: page, readPages });
}

// A page says what has not been read. Absence from a page is never an identity verdict.
export function readEpisodeDirectoryPage(directory, { cursor = null, entityIds = [], category = null } = {}) {
  const categories = categoriesFor(category);
  const all = (directory?.entities ?? []).filter(entity => !entity.redirectTo
    && (!categories || categories.includes(entity.category)));
  if (cursor !== null && !/^(0|[1-9][0-9]*)$/.test(cursor)
    || !Array.isArray(entityIds) || entityIds.length > PAGE_SIZE
    || new Set(entityIds).size !== entityIds.length || entityIds.some(id => typeof id !== 'string')) {
    fail('EPISODE_DIRECTORY_QUERY_INVALID', '目录查询游标或实体引用无效');
  }
  const offset = cursor === null ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset > all.length) fail('EPISODE_DIRECTORY_QUERY_INVALID', '目录查询越界');
  const wanted = new Set(entityIds);
  const selected = entityIds.length ? all.filter(entity => wanted.has(entity.entityId)) : all.slice(offset, offset + INDEX_PAGE_SIZE);
  if (entityIds.length && selected.length !== entityIds.length) fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '目录查询引用不存在');
  const buildPage = selected => {
    const nextCursor = !entityIds.length && offset + selected.length < all.length ? String(offset + selected.length) : null;
    const detailPage = entityIds.length > 0;
    return { revision: directory?.revision ?? null, totalEntities: all.length,
    coverage: entityIds.length ? 'requested_entities' : 'index_page', nextCursor,
    truncated: nextCursor !== null,
    entities: selected.map(entity => ({ entityId: entity.entityId, category: entity.category, name: entity.name,
      source: entity.seriesEntityId ? 'frozen_series' : 'current_season',
      aliases: aliasNames(entity),
      ...(!detailPage ? { identityFactCount: entity.identityFacts.length, relationshipCount: entity.relationships.length } : {}),
      ...(detailPage ? { identityFacts: entity.identityFacts, relationships: entity.relationships, evidence: entity.evidence,
        candidateIds: (directory.bindings ?? []).filter(b => b.entityId === entity.entityId).map(b => b.candidateId) } : {}) })),
    visuals: (directory?.visuals ?? []).filter(visual => selected.some(entity => entity.entityId === visual.entityId))
      .map(visual => ({ entityId: visual.entityId, visualId: visual.visualId, label: visual.label,
        ...(visual.seriesVisual ? { frozenSource: visual.seriesVisual } : {}),
        ...(entityIds.length ? { visualDescription: visual.visualDescription, evidence: visual.evidence } : {}) })) };
  };
  let page = buildPage(selected);
  if (!entityIds.length && Buffer.byteLength(JSON.stringify(page)) > MAX_PAGE_BYTES) {
    // Pack complete entries, never truncate fields or silently drop unread IDs.
    let low = 1, high = selected.length - 1, fitting = null;
    while (low <= high) {
      const size = Math.floor((low + high) / 2), candidate = buildPage(selected.slice(0, size));
      if (Buffer.byteLength(JSON.stringify(candidate)) <= MAX_PAGE_BYTES) { fitting = candidate; low = size + 1; }
      else high = size - 1;
    }
    if (fitting) page = fitting;
  }
  // Detail evidence is interned losslessly before transport. Judge that same
  // representation here; a raw-size rejection would prevent the host from
  // reaching compression at all as historical evidence accumulates.
  const budgetPage = entityIds.length ? compactDirectoryInputQuotes(page) : page;
  if (Buffer.byteLength(JSON.stringify(budgetPage)) > MAX_PAGE_BYTES) {
    fail('EPISODE_DIRECTORY_CAPACITY', '目录页超过输入预算，须缩小查询范围，不能使用截断资料');
  }
  return page;
}

export function episodeDirectoryExchangeSchema(outputSchema) {
  const schema = structuredClone(outputSchema);
  schema.properties.directoryRequest = { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
    required: ['cursor', 'entityIds'], properties: {
      cursor: { type: ['string', 'null'] }, entityIds: { type: 'array', maxItems: PAGE_SIZE, items: { type: 'string', minLength: 1 } }
    } }] };
  schema.required.push('directoryRequest');
  return schema;
}
