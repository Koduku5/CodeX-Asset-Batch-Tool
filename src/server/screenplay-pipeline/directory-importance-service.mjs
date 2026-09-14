import Ajv2020 from 'ajv/dist/2020.js';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { calculateDirectoryImportance } from './directory-importance.mjs';
import { readReviewedDirectory } from './directory-reviewed-entities.mjs';
import { protagonistReferenceExchange } from './protagonist-reference-exchange.mjs';
import { assertReviewIsMutable } from './identity-review-guards.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { admitScreenplayCall, assertScreenplayCallActive, withScreenplayCallCommit,
  withScreenplayCallSettlement, recordScreenplayCallIdentity } from './run-control.mjs';

const pathFor = root => join(dirname(screenplayPipelinePaths(root).formalAssets), 'directory-importance.json');
const writeState = async (root, state) => {
  const { stateHash: _hash, ...payload } = state;
  await mkdir(dirname(pathFor(root)), { recursive: true });
  await writeJsonFileAtomic(pathFor(root), { ...payload, stateHash: jsonSha256(payload) });
};
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const string = { type: 'string', minLength: 1 };
export const directoryProtagonistSchema = object({
  status: { type: 'string', enum: ['assessed', 'needs_review'] },
  selectedEntityIds: { type: 'array', items: string }, reason: string,
  evidenceIds: { type: 'array', items: string },
  links: { type: 'array', items: object({ entityId: string, protagonistEntityId: string,
    relation: { type: 'string', enum: ['fixed', 'occasional', 'none', 'unknown'] },
    evidenceIds: { type: 'array', items: string } }) }
});
const validate = new Ajv2020({ strict: true }).compile(directoryProtagonistSchema);
export async function readDirectoryImportance(projectRoot) {
  try {
    const state = JSON.parse(await readFile(pathFor(projectRoot), 'utf8'));
    const { stateHash, ...payload } = state;
    if (stateHash !== jsonSha256(payload)) fail('DIRECTORY_IMPORTANCE_INVALID', '重要性记录摘要无效');
    if (state.version !== 1 || !state.sourceFingerprint || !state.requests || !Array.isArray(state.history)) fail('DIRECTORY_IMPORTANCE_INVALID', '重要性记录结构无效');
    if (state.selection && state.selection.revision !== jsonSha256(Object.fromEntries(Object.entries(state.selection).filter(([key]) => key !== 'revision')))) fail('DIRECTORY_IMPORTANCE_INVALID', '主角版本摘要无效');
    return state;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function directoryProtagonistInput(directory) {
  const evidence = new Map();
  const quoteId = quote => { const id = jsonSha256([directory.sourceFingerprint, quote]); evidence.set(id, { evidenceId: id, ...quote }); return id; };
  const entities = directory.entities.filter(entity => !entity.redirectTo).map(entity => ({ entityId: entity.entityId,
    category: entity.category, name: entity.name, aliases: entity.aliases.map(a => a.name),
    identityFacts: entity.identityFacts.map(({ evidence: quotes, ...fact }) => ({ ...fact, evidenceIds: quotes.map(quoteId) })),
    relationships: entity.relationships.map(({ evidence: quotes, ...fact }) => ({ ...fact, evidenceIds: quotes.map(quoteId) })),
    evidenceIds: entity.evidence.map(quoteId),
    occurrenceEvidenceIds: [...new Set((directory.visuals ?? []).filter(visual => visual.entityId === entity.entityId)
      .flatMap(visual => visual.occurrenceFacts).map(quoteId))] }));
  const events = directory.narrativeEvents.map(event => ({ eventId: event.eventId, summary: event.summary,
    participants: event.participants.map(p => ({ name: p.name, role: p.role })), evidenceIds: event.evidence.map(quoteId) }));
  return { directoryRevision: directory.revision, entities, events, evidence: [...evidence.values()] };
}

export async function assessCompletedDirectory({ project, document, runEpisodeSession, retryOperationId = null }) {
  const results = await readEpisodeCandidateResults(project.projectRoot, document);
  if (results.length !== document.episodes.length) return null;
  const directory = await readReviewedDirectory(project, document, results.at(-1).directory);
  let state = await readDirectoryImportance(project.projectRoot);
  if (retryOperationId) {
    await assertReviewIsMutable(project.projectRoot, document);
    if (state?.selection) state.pendingLinks = directory.entities.filter(entity => !entity.redirectTo && !state.selection.selectedEntityIds.includes(entity.entityId))
      .flatMap(entity => state.selection.selectedEntityIds.filter(id => !state.selection.links.some(link => link.entityId === entity.entityId
        && link.protagonistEntityId === id && link.relation !== 'unknown')).map(id => ({ entityId: entity.entityId, protagonistEntityId: id })));
  }
  if (state && state.sourceFingerprint !== document.sourceFingerprint) fail('DIRECTORY_IMPORTANCE_SOURCE_CHANGED', '重要性来源剧本已变化');
  if (state?.directoryRevision === directory.revision && state.selection && !state.pendingLinks?.length
    && (!retryOperationId || state.selection.status === 'assessed' && state.selection.selectedEntityIds.length)) return state;
  state ??= { version: 1, sourceFingerprint: document.sourceFingerprint, requests: {}, history: [] };
  if (typeof runEpisodeSession !== 'function') fail('DIRECTORY_IMPORTANCE_EXECUTOR_REQUIRED', '主角识别执行器不可用');
  const requestKey = state.pendingLinks?.length ? `links-${state.selection.revision}` : 'protagonists';
  const expectedSelectionRevision = state.selection?.revision;
  const operationId = `${requestKey}-${directory.revision}`;
  const admission = await admitScreenplayCall(project.projectRoot, document, [], { kind: 'review', key: 'protagonists', operationId });
  const commit = action => withScreenplayCallCommit(project.projectRoot, document, [], admission, action);
  return withScreenplayCallSettlement(project.projectRoot, document, [], admission, async () => {
    const input = directoryProtagonistInput(directory);
    if (state.pendingLinks?.length) {
      const selected = state.selection.selectedEntityIds;
      const requested = new Set([...state.pendingLinks.map(link => link.entityId), ...selected]);
      input.entities = input.entities.filter(entity => requested.has(entity.entityId));
      const names = new Set(input.entities.filter(entity => !selected.includes(entity.entityId)).flatMap(entity => [entity.name, ...entity.aliases]));
      // Supply only the already-extracted events mentioning the requested objects.
      // Their quotes provide scene/prop association evidence absent from identity facts.
      input.events = input.events.filter(event => event.participants.some(participant => names.has(participant.name)));
      const cited = new Set(input.entities.flatMap(entity => [...entity.evidenceIds, ...entity.occurrenceEvidenceIds,
        ...entity.identityFacts.flatMap(fact => fact.evidenceIds), ...entity.relationships.flatMap(fact => fact.evidenceIds)]));
      input.events.flatMap(event => event.evidenceIds).forEach(id => cited.add(id));
      input.evidence = input.evidence.filter(quote => cited.has(quote.evidenceId));
      input.requiredSelection = selected;
      input.requestedLinks = state.pendingLinks;
    }
    const began = Date.now();
    const previousRequest = state.requests[requestKey];
    const attempt = previousRequest && (previousRequest.status === 'failed' || retryOperationId && previousRequest.status === 'completed')
      ? previousRequest.attempt + 1 : previousRequest?.attempt ?? 1;
    const continuations = [...(state.manualContinuations ?? [])];
    if (retryOperationId && !continuations.includes(retryOperationId)) continuations.push(retryOperationId);
    if (attempt > 6 + continuations.length) fail('DIRECTORY_IMPORTANCE_RETRY_EXHAUSTED', '主角识别已达技术重试上限，需要人工继续');
    const exchange = protagonistReferenceExchange(input);
    const response = await runEpisodeSession({ phase: 'protagonists', requestKey, projectId: project.projectId,
      sourceFingerprint: document.sourceFingerprint, tasks: [],
      session: state, reviewAttempt: attempt, outputSchema: directoryProtagonistSchema,
      prompt: '只利用已提取的紧凑目录识别一个或多个主角。status 只表示主角选择是否确定；主角明确时为 assessed，个别非主角关联未知不改变主角选择状态。若提供 requiredSelection，必须保留该人工主角选择，仅补 requestedLinks。只使用已提取的身份、关系及 occurrenceEvidenceIds 对应出场原文，不重新提取剧情、不逐资产评分。输入 E/Q 短编号只在本次请求有效，答卷原样引用；reason 使用对象名称。出场原文可以证明持有、使用、居所等具体关联，但同场共现本身不能自动证明固定关系。为每个非主角实体提交它与所选主角的有证据关联：fixed=固定伙伴/亲属/主要对手、契约生物、居所基地或持有/标志性使用；occasional=偶发直接关联；none=有依据的无关联；unknown=缺证或矛盾。引用给定 evidenceId，不能按同名共现推断，不能把未提及关系当作已证实无关联。个别缺证以该 link 的 unknown 保留待核。频率与四档由宿主计算。',
      taskData: exchange.input,
      authorizeDispatch: () => assertScreenplayCallActive(project.projectRoot, document, [], admission, { newWork: true }),
      recordInvocationIdentity: identity => recordScreenplayCallIdentity(project.projectRoot, document, [], admission, identity),
      recordRequest: (key, request) => commit(async () => {
        const latest = await readDirectoryImportance(project.projectRoot);
        state = { ...state, ...latest, manualContinuations: continuations,
          requests: { ...state.requests, ...latest?.requests, [key]: request } };
        await writeState(project.projectRoot, state);
      }) });
    const output = exchange.expand(response.protagonists);
    const ids = new Set(input.entities.map(e => e.entityId));
    const evidenceIds = new Set(input.evidence.map(e => e.evidenceId));
    if (!response.protagonistIdentity?.threadId || !response.protagonistIdentity?.turnId || !validate(output) || input.requiredSelection && jsonSha256([...output.selectedEntityIds].sort()) !== jsonSha256([...input.requiredSelection].sort())
      || new Set(output.selectedEntityIds).size !== output.selectedEntityIds.length
      || output.selectedEntityIds.some(id => !input.entities.some(entity => entity.entityId === id && ['characters', 'extras'].includes(entity.category))) || output.status === 'assessed' && (!output.selectedEntityIds.length || !output.evidenceIds.length)
      || new Set(output.links.map(link => `${link.entityId}:${link.protagonistEntityId}`)).size !== output.links.length
      || output.evidenceIds.some(id => !evidenceIds.has(id)) || output.links.some(link => !ids.has(link.entityId)
        || !output.selectedEntityIds.includes(link.protagonistEntityId) || link.entityId === link.protagonistEntityId
        || link.evidenceIds.some(id => !evidenceIds.has(id)) || link.relation !== 'unknown' && !link.evidenceIds.length)) {
      await commit(async () => {
        state.requests[requestKey] = { ...state.requests[requestKey], attempt, status: 'failed',
          error: { code: 'DIRECTORY_PROTAGONIST_INVALID', message: '主角或关联答卷缺少有效目录引用与来源' } };
        await writeState(project.projectRoot, state);
      });
      fail('DIRECTORY_PROTAGONIST_INVALID', '主角或关联答卷缺少有效目录引用与来源');
    }
    return commit(async () => {
      const latest = await readDirectoryImportance(project.projectRoot);
      const selectionData = { ...output, source: 'automatic', directoryRevision: directory.revision,
        durationMs: Date.now() - began, identity: response.protagonistIdentity };
      const automatic = { ...selectionData, revision: jsonSha256(selectionData) };
      let selection = latest?.selection?.source === 'manual' ? latest.selection : automatic;
      const selectionUnchanged = latest?.selection?.revision === expectedSelectionRevision;
      if (input.requiredSelection && selectionUnchanged) {
        const { revision: _revision, ...manual } = latest.selection;
        const keys = new Set(output.links.map(link => `${link.entityId}:${link.protagonistEntityId}`));
        const updated = { ...manual, links: [...manual.links.filter(link => !keys.has(`${link.entityId}:${link.protagonistEntityId}`)), ...output.links] };
        selection = { ...updated, revision: jsonSha256(updated) };
      }
      state = { ...state, ...latest, directoryRevision: directory.revision, automatic: latest?.automatic ?? automatic, selection,
        pendingLinks: input.requiredSelection && !selectionUnchanged ? latest.pendingLinks : [], evidence: [...new Map([...(latest?.evidence ?? []), ...input.evidence].map(quote => [quote.evidenceId, quote])).values()], history: [...(latest?.history ?? []), automatic],
        assessment: calculateDirectoryImportance(directory, selection, document.episodes.length) };
      await writeState(project.projectRoot, state);
      return state;
    });
  });
}

export async function setDirectoryProtagonists({ projectRoot, projectId, document, selectedEntityIds, expectedRevision, operationId }) {
  const state = await readDirectoryImportance(projectRoot);
  if (!state?.selection || state.sourceFingerprint !== document.sourceFingerprint) fail('DIRECTORY_IMPORTANCE_NOT_READY', '主角自动识别尚未完成');
  const prior = state.history.find(item => item.operationId === operationId);
  if (prior) {
    if (jsonSha256(prior.selectedEntityIds) !== jsonSha256(selectedEntityIds)) fail('DIRECTORY_IMPORTANCE_OPERATION_CONFLICT', '同一操作编号已用于不同主角选择');
    return state;
  }
  if (state.selection.revision !== expectedRevision) fail('DIRECTORY_IMPORTANCE_STALE', '主角选择版本已变化，请刷新');
  const results = await readEpisodeCandidateResults(projectRoot, document);
  const directory = results.length ? await readReviewedDirectory({ projectRoot, projectId }, document, results.at(-1).directory) : null;
  if (!directory || directory.revision !== state.directoryRevision || !Array.isArray(selectedEntityIds)
    || !selectedEntityIds.length || new Set(selectedEntityIds).size !== selectedEntityIds.length
    || selectedEntityIds.some(id => !directory.entities.some(entity => entity.entityId === id && !entity.redirectTo
      && ['characters', 'extras'].includes(entity.category)))) fail('DIRECTORY_PROTAGONIST_INVALID', '主角必须选择当前目录中的一个或多个人物');
  const data = { source: 'manual', operationId, status: 'assessed', selectedEntityIds,
    reason: '人工确认主角', directoryRevision: directory.revision,
    evidenceIds: [], links: state.selection.links };
  const selection = { ...data, revision: jsonSha256(data) };
  const changed = { ...state, selection, history: [...state.history, selection],
    pendingLinks: directory.entities.filter(entity => !entity.redirectTo && !selectedEntityIds.includes(entity.entityId))
      .flatMap(entity => selectedEntityIds.filter(id => !selection.links.some(link => link.entityId === entity.entityId && link.protagonistEntityId === id))
        .map(id => ({ entityId: entity.entityId, protagonistEntityId: id }))),
    assessment: calculateDirectoryImportance(directory, selection, document.episodes.length) };
  await writeState(projectRoot, changed);
  return changed;
}
