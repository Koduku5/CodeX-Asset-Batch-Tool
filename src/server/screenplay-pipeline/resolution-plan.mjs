import { jsonSha256 } from './episode-candidate-schema.mjs';
import { compactMatchingInput } from './matching-input.mjs';

// Scheduling estimates, not semantic limits. Oversized indivisible work is still
// dispatched intact; only an actual model capacity failure can stop it.
export const RESOLUTION_REQUEST_TARGET_BYTES = 48_000;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
export const historicalDirectoryId = entityId => `history:${entityId}`;

export function buildAssociationDirectory(candidates, contexts = {}, narrativeEvents = [], eventContexts = {}, snapshot = null) {
  const clues = new Map();
  const directory = candidates.map(candidate => {
    const quotes = [...(candidate.entity?.evidence ?? []),
      ...(candidate.entity?.aliases ?? []).flatMap(alias => alias.evidence ?? []),
      ...(candidate.entity?.identityFacts ?? []).flatMap(fact => fact.evidence ?? []),
      ...(candidate.entity?.relationships ?? []).flatMap(fact => fact.evidence ?? [])];
    const refs = [];
    for (const quote of quotes) {
      const key = jsonSha256({ source: candidate.sourceFingerprint, episodeIndex: candidate.episodeIndex,
        sceneIndex: quote.sceneIndex, sourceSpan: quote.sourceSpan, text: quote.text });
      let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, episodeIndex: candidate.episodeIndex,
          sceneIndex: quote.sceneIndex, text: quote.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clue.candidateIds.includes(candidate.candidateId)) clue.candidateIds.push(candidate.candidateId);
      if (!refs.includes(clue.clueId)) refs.push(clue.clueId);
    }
    return { candidateId: candidate.candidateId, category: candidate.category, episodeIndex: candidate.episodeIndex,
      name: candidate.entity?.name ?? candidate.proposedName,
      aliases: (candidate.entity?.aliases ?? []).filter(alias => alias.evidence?.length).map(alias => alias.name), clueIds: refs };
  });
  for (const [candidateId, supplied] of Object.entries(contexts)) for (const context of supplied) {
    const key = jsonSha256(context); let clue = clues.get(key);
    if (!clue) {
      clue = { clueId: `G${key.slice(0, 24)}`, episodeIndex: context.episodeIndex, sceneIndex: context.sceneIndex,
        text: context.text, candidateIds: [] };
      clues.set(key, clue);
    }
    if (!clue.candidateIds.includes(candidateId)) clue.candidateIds.push(candidateId);
    const item = directory.find(entry => entry.candidateId === candidateId);
    if (item && !item.clueIds.includes(clue.clueId)) item.clueIds.push(clue.clueId);
  }
  const events = narrativeEvents.map(event => {
    const clueIds = [];
    for (const quote of [...event.evidence, ...event.participants.flatMap(participant => participant.evidence)]) {
      const key = jsonSha256({ source: event.sourceFingerprint, episodeIndex: event.episodeIndex,
        sceneIndex: quote.sceneIndex, sourceSpan: quote.sourceSpan, text: quote.text });
      let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, episodeIndex: event.episodeIndex,
          sceneIndex: quote.sceneIndex, text: quote.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clueIds.includes(clue.clueId)) clueIds.push(clue.clueId);
    }
    for (const context of eventContexts[event.eventId] ?? []) {
      const key = jsonSha256(context); let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, episodeIndex: context.episodeIndex,
          sceneIndex: context.sceneIndex, text: context.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clueIds.includes(clue.clueId)) clueIds.push(clue.clueId);
    }
    return { eventId: event.eventId, episodeIndex: event.episodeIndex, summary: event.summary,
      participants: event.participants.map(({ name, role }) => ({ name, role })), clueIds };
  });
  if (new Set([...clues.values()].map(clue => clue.clueId)).size !== clues.size) {
    throw Object.assign(new Error('关联原文短引用冲突，停止以保留准确来源'), { code: 'MATCHING_CLUE_ID_COLLISION' });
  }
  for (const entity of snapshot?.entities ?? []) directory.push({
    candidateId: historicalDirectoryId(entity.entityId), entityId: entity.entityId, kind: 'historical',
    category: entity.category, name: entity.name,
    aliases: (entity.aliases ?? []).map(alias => typeof alias === 'string' ? alias : alias.name), clueIds: []
  });
  if (new Set(directory.map(item => item.candidateId)).size !== directory.length) throw new Error('关联目录身份重复');
  return { directory, clues: [...clues.values()], events };
}

export function coveragePages(index, focusIds = index.directory.filter(item => item.kind !== 'historical').map(item => item.candidateId), targetBytes = RESOLUTION_REQUEST_TARGET_BYTES,
  eventIds = (index.events ?? []).map(event => event.eventId)) {
  const directory = index.directory.map(({ clueIds, ...item }) => item);
  const pages = [];
  for (const candidateId of focusIds) {
    const entry = index.directory.find(item => item.candidateId === candidateId);
    const add = page => {
      const focus = [...page.focus, { candidateId, clueIds: entry.clueIds }];
      const ids = new Set(focus.flatMap(item => item.clueIds));
      return { directory, focus, events: [], clues: index.clues.filter(clue => ids.has(clue.clueId)) };
    };
    const last = pages.at(-1), next = add(last ?? { focus: [] });
    if (last && bytes(next) > targetBytes) pages.push(add({ focus: [] }));
    else if (last) pages[pages.length - 1] = next;
    else pages.push(next);
  }
  for (const eventId of eventIds) {
    const event = index.events.find(item => item.eventId === eventId);
    const add = page => {
      const events = [...page.events, event];
      const ids = new Set([...page.clues.map(clue => clue.clueId), ...event.clueIds]);
      return { ...page, events, clues: index.clues.filter(clue => ids.has(clue.clueId)) };
    };
    const last = pages.at(-1), next = add(last ?? { directory, focus: [], events: [], clues: [] });
    if (last && bytes(next) > targetBytes) pages.push(add({ directory, focus: [], events: [], clues: [] }));
    else if (last) pages[pages.length - 1] = next;
    else pages.push(next);
  }
  return pages;
}

export function planResolutionRequests(tasks, targetBytes = RESOLUTION_REQUEST_TARGET_BYTES, index = { directory: [] }) {
  const measure = members => estimateResolutionRequest(members, index).totalBytes;
  const weighted = tasks.map(task => ({ task, size: measure([task]) }));
  weighted.sort((a, b) => b.size - a.size || a.task.taskId.localeCompare(b.task.taskId));
  const bins = [];
  for (const { task, size } of weighted) {
    const bin = bins.filter(item => measure([...item.tasks, task]) <= targetBytes).sort((a, b) => a.size - b.size)[0];
    if (bin) { bin.tasks.push(task); bin.size = measure(bin.tasks); }
    else bins.push({ tasks: [task], size });
  }
  return bins.map(bin => bin.tasks);
}

export function estimateResolutionRequest(tasks, index) {
  const inputBytes = bytes(compactMatchingInput(compileResolutionPacket(tasks, index)));
  const outputReserveBytes = tasks.reduce((sum, task) => sum + (task.validation.members?.length ?? 0) * 300, 0);
  return { inputBytes, outputReserveBytes, totalBytes: inputBytes + outputReserveBytes,
    method: 'UTF-8 compiled business input plus engineering output reserve (300 bytes per candidate); not tokens' };
}

export function compileResolutionPacket(tasks, index) {
  const texts = {}, evidence = {}, historicalEvidence = {};
  const cases = tasks.map(task => {
    const { texts: localTexts, evidence: localEvidence, historicalEvidence: oldEvidence, ...input } = task.input;
    Object.assign(texts, localTexts); Object.assign(evidence, localEvidence); Object.assign(historicalEvidence, oldEvidence);
    return { taskId: task.taskId, ...input };
  });
  return { directory: index.directory.map(({ clueIds, ...item }) => item), cases, texts, evidence, historicalEvidence };
}
