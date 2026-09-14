import Ajv2020 from 'ajv/dist/2020.js';
import { createHash } from 'node:crypto';
import { BUNDLED_SCREENPLAY_PROMPT_ROOT, readScreenplayAgentPrompt } from './agent-prompt-resource.mjs';
import { IMPORTANCE_LEVELS, IMPORTANCE_TAGS, emptyImportance } from '../../../engine/scripts/lib/asset-importance.mjs';
import { packNarrativeInput } from './narrative-input.mjs';
import { isInputCapacityFailure } from './context-capacity-failure.mjs';
import { createNarrativeRequests } from './narrative-requests.mjs';

export const NARRATIVE_RULE_VERSION = 7;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const string = { type: 'string' };
const strings = { type: 'array', items: string };
const object = (properties) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
export const narrativeEventOutputSchema = object({
  summary: string,
  participants: { type: 'array', items: object({ entityIndex: { type: 'integer', minimum: 1 }, role: string }) },
  evidence: { type: 'array', minItems: 1, items: object({ sceneIndex: { type: 'integer', minimum: 1 }, text: string }) }
});
export const importanceAssessmentSchema = object({
  assessments: { type: 'array', items: object({
    formId: string, status: { type: 'string', enum: ['assessed', 'needs_review'] },
    level: { anyOf: [{ type: 'string', enum: IMPORTANCE_LEVELS }, { type: 'null' }] }, reason: string,
    tags: { type: 'array', items: { type: 'string', enum: IMPORTANCE_TAGS } }, focus: string, evidenceIds: strings
  }) },
  links: { type: 'array', items: object({
    fromEventId: string, toEventId: string,
    type: { type: 'string', enum: ['cause', 'setup_payoff', 'identity_reveal', 'emotional', 'context'] },
    reason: string, evidenceIds: strings
  }) },
  requestedSceneIds: strings
});
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(importanceAssessmentSchema);

export function validateNarrativeAssessment(output, input) {
  if (!validate(output)) throw new Error(`重要性回执结构无效：${JSON.stringify(validate.errors)}`);
  const forms = new Set(input.forms.map((form) => form.formId));
  const evidence = new Map(input.evidence.map((item) => [item.evidenceId, item]));
  const events = new Map(input.events.map((event) => [event.eventId, event]));
  const sceneIds = new Set(input.sceneDirectory.map((scene) => scene.sceneId));
  const seen = new Set();
  for (const assessment of output.assessments) {
    if (!forms.has(assessment.formId) || seen.has(assessment.formId)) throw new Error('重要性形态引用无效或重复');
    seen.add(assessment.formId);
    if (assessment.status === 'assessed' && (!assessment.level || !assessment.reason.trim() || !assessment.evidenceIds.length)) {
      throw new Error('已评估结果必须有等级、理由和原文证据');
    }
    if (new Set(assessment.tags).size !== assessment.tags.length) throw new Error('重要性标签重复');
    if (assessment.evidenceIds.some((id) => !evidence.has(id))) throw new Error('重要性证据不属于本次输入');
    const form = input.forms.find((item) => item.formId === assessment.formId);
    if (assessment.status === 'assessed' && !assessment.evidenceIds.some((id) => form.evidenceIds.includes(id))) {
      throw new Error(`重要性 ${assessment.formId} 缺少当前形态的直接原文证据；至少引用本项 evidenceIds 之一：${form.evidenceIds.join(', ')}`);
    }
  }
  if (seen.size !== forms.size) throw new Error('重要性回执遗漏视觉形态');
  for (const link of output.links) {
    const from = events.get(link.fromEventId); const to = events.get(link.toEventId);
    if (!from || !to || from.eventId === to.eventId || !link.reason.trim()
      || link.evidenceIds.some((id) => !evidence.has(id))
      || !from.evidenceIds.some((id) => link.evidenceIds.includes(id))
      || !to.evidenceIds.some((id) => link.evidenceIds.includes(id))) throw new Error('剧情关联缺少两端原文依据');
  }
  if (output.requestedSceneIds.some((id) => !sceneIds.has(id))) throw new Error('请求场景不属于当前剧本');
  return output;
}

const requireCompletedAssessment = output => {
  if (output.requestedSceneIds.length || output.assessments.some(item => item.status !== 'assessed')) {
    throw Object.assign(new Error('重要性评估尚未完成：每项必须给出等级、理由及原文证据，补证后不得留下未解决的原文请求'), {
      code: 'NARRATIVE_ASSESSMENT_INCOMPLETE'
    });
  }
  return output;
};

export async function assessNarrativeForms({ sourceFingerprint, forms, events, evidence,
  sceneDirectory, readScenes, runTurn, readCheckpoint = null, writeCheckpoint = null,
  assertActive = async () => {}, onProgress = async () => {}, prompt = null, maximumConcurrentTasks = 1,
  control = {}, runtimeConfig = null }) {
  if (!Number.isSafeInteger(maximumConcurrentTasks) || maximumConcurrentTasks < 1 || maximumConcurrentTasks > 12) throw new TypeError('重要性并发必须在 1–12 之间');
  const memory = new Map();
  readCheckpoint ??= async key => structuredClone(memory.get(key) ?? null);
  writeCheckpoint ??= async (key, value) => { memory.set(key, structuredClone(value)); };
  prompt ??= await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'importance' });
  const results = [];
  const evidenceById = new Map(evidence.map((item) => [item.evidenceId, item]));
  let requests = 0, completedForms = 0;
  const scope = hash({ version: NARRATIVE_RULE_VERSION, sourceFingerprint, forms, events, evidence });
  const transport = createNarrativeRequests({ scope, readCheckpoint, writeCheckpoint, runTurn,
    control: { ...control, assertCanStart: assertActive }, onRequest: async () => { requests++; await report(); } });
  const report = async (state = 'running') => {
    await assertActive();
    await onProgress({ state, completedForms, totalForms: forms.length, requests });
  };
  const expand = async (ids) => {
    const rows = await readScenes(ids);
    for (const row of rows) evidenceById.set(row.evidenceId, row);
    return rows;
  };
  const assess = async (batch) => {
    const wanted = new Set(events.flatMap(event => event.evidenceIds).concat(batch.flatMap(form => form.evidenceIds)));
    const input = { sourceFingerprint, forms: batch, events,
      evidence: evidence.filter(quote => wanted.has(quote.evidenceId)), sceneDirectory };
    const key = hash({ version: NARRATIVE_RULE_VERSION, input, prompt, runtimeConfig });
    const supplement = async (sceneIds) => ({ ...input,
      evidence: [...new Map([...input.evidence, ...await expand(sceneIds)].map(quote => [quote.evidenceId, quote])).values()] });
    const ask = async (material, final = false) => {
      const packed = packNarrativeInput(material);
      return transport.ask({ forms: batch, key, invocation: { prompt, ...packed.payload,
        assessmentPhase: final ? 'after_context' : 'initial', runtimeConfig, outputSchema: importanceAssessmentSchema },
        validate: response => {
          if (response?.toolCalls?.length) throw new Error('重要性评估返回了未授权工具调用');
          const output = response.output ?? response;
          validateNarrativeAssessment(output, packed.payload);
          const restored = validateNarrativeAssessment(packed.restore(output), material);
          return final || !restored.requestedSceneIds.length ? requireCompletedAssessment(restored) : restored;
        } });
    };
    try {
      const cached = await readCheckpoint(key);
      if (cached?.split) return [batch.slice(0, cached.split), batch.slice(cached.split)];
      let output;
      if (cached) {
        output = requireCompletedAssessment(validateNarrativeAssessment(cached.output, await supplement(cached.sceneIds ?? [])));
      } else {
        output = await ask(input);
        const sceneIds = [...new Set(output.requestedSceneIds)];
        if (sceneIds.length) output = await ask(await supplement(sceneIds), true);
        await assertActive();
        await writeCheckpoint(key, { output, sceneIds });
      }
      results.push(output);
      completedForms += batch.length;
      await report();
    } catch (error) {
      await assertActive();
      // Only a confirmed model or local transport capacity rejection permits splitting. Every child
      // retains the entire plot, so late revelations and unnamed consequences survive.
      if (!isInputCapacityFailure(error) || batch.length < 2) {
        throw error;
      }
      const middle = Math.ceil(batch.length / 2);
      await writeCheckpoint(key, { split: middle, capacityFailure: { code: error.code, message: error.message } });
      return [batch.slice(0, middle), batch.slice(middle)];
    }
  };
  await report();
  let queue = forms.length ? [forms] : [];
  while (queue.length) {
    const priority = await Promise.all(queue.map(async batch => ({ batch, failed: await transport.hasFailure(batch) })));
    priority.sort((a, b) => Number(b.failed) - Number(a.failed));
    queue = priority.map(item => item.batch);
    const current = queue.splice(0, maximumConcurrentTasks);
    const settled = await Promise.allSettled(current.map(batch => assess(batch).catch(error => { transport.gate.stop(error); throw error; })));
    const failure = settled.find(item => item.status === 'rejected' && item.reason.outcomeUnknown)
      ?? settled.find(item => item.status === 'rejected' && item.reason.code !== 'MATCHING_PEER_BLOCKED')
      ?? settled.find(item => item.status === 'rejected');
    if (failure) throw failure.reason;
    queue.push(...settled.flatMap(item => item.value ?? []));
  }
  const assessments = forms.map((form) => {
    const value = results.flatMap(result => result.assessments).find(item => item.formId === form.formId);
    const summary = emptyImportance();
    const refs = [...new Set(value.evidenceIds)];
    return { formId: form.formId, evidenceIds: refs, importance: { ...summary,
      level: value.level, status: value.status, reason: value.reason.slice(0, 4000),
      tags: value.tags, focus: value.focus.slice(0, 4000),
      assessmentId: hash({ sourceFingerprint, form, value }),
      evidenceLocations: [...new Set(refs.map((id) => evidenceById.get(id)?.location).filter(Boolean))]
    } };
  });
  await report('completed');
  return { sourceFingerprint, assessments,
    links: [...new Map(results.flatMap(result => result.links).map(link => [hash(link), link])).values()],
    coveredEpisodes: [...new Set(events.map(event => event.episodeIndex))], failures: [] };
}
