import { jsonSha256 } from './episode-candidate-schema.mjs';
import { locateKeyEvidence } from './key-evidence.mjs';
import { fail } from './contracts.mjs';

const taskFor = category => ['characters', 'extras'].includes(category) ? 'people'
  : ['scenes', 'props'].includes(category) ? 'scene_props' : category;
const purposes = ['occurrence', 'visual', 'script_setting', 'identity', 'alias', 'identity_fact', 'relationship', 'retrieval_hint', 'narrative'];
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const array = items => ({ type: 'array', items });
const quoteSchema = object({ sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string', minLength: 1 } });

export function episodeRepairOutputSchema(schema, bindings) {
  if (bindings === null) return schema;
  const result = structuredClone(schema);
  result.properties.sourceDispositions = array(object({
    sourceRef: { type: 'string', enum: bindings.length ? bindings.map(binding => binding.sourceRef) : ['no-source'] },
    disposition: { type: 'string', enum: ['assigned', 'withdrawn'] }, reason: { type: 'string', minLength: 1 },
    assignments: array(object({ targetIndex: { type: 'integer', minimum: 1 }, visualIndex: { type: 'integer', minimum: 0 },
      purpose: { type: 'string', enum: purposes }, quote: quoteSchema }))
  }));
  result.required.push('sourceDispositions');
  return result;
}

export function buildEpisodeRepairSourceBindings(result, revisionId = null) {
  const groups = { people: [], scene_props: [], creatures: [], narrative: [] };
  const add = (category, candidateId, purpose, quote) => {
    const body = { candidateId, revisionId, purpose, quote };
    const sourceRef = `S${jsonSha256(body).slice(0, 24)}`;
    if (!groups[category].some(binding => binding.sourceRef === sourceRef)) groups[category].push({ sourceRef, ...body });
  };
  for (const candidate of result.candidates) {
    const category = taskFor(candidate.category), id = candidate.candidateId;
    for (const [purpose, quotes] of [
      ['occurrence', candidate.occurrenceFacts], ['visual', candidate.keyEvidence], ['script_setting', candidate.scriptSettingEvidence],
      ['identity', candidate.entity?.evidence], ['alias', candidate.entity?.aliases?.flatMap(alias => alias.evidence)],
      ['identity_fact', candidate.entity?.identityFacts?.flatMap(fact => fact.evidence)],
      ['relationship', candidate.entity?.relationships?.flatMap(fact => fact.evidence)],
      ['retrieval_hint', candidate.entity?.retrievalHints?.flatMap(hint => hint.evidence)]
    ]) for (const quote of quotes ?? []) add(category, id, purpose, quote);
  }
  for (const event of result.checkpoints.find(checkpoint => checkpoint.category === 'narrative')?.narrativeEvents ?? []) {
    for (const quote of [...event.evidence, ...event.participants.flatMap(participant => participant.evidence ?? [])]) {
      add('narrative', event.eventId, 'narrative', quote);
    }
  }
  return groups;
}

const targetQuotes = (output, assignment) => {
  if (assignment.purpose === 'narrative') {
    const event = output.narrativeEvents?.[assignment.targetIndex - 1];
    return event ? [...event.evidence, ...event.participants.flatMap(participant => participant.evidence ?? [])] : [];
  }
  const entity = output.entities?.[assignment.targetIndex - 1];
  if (!entity) return [];
  const visual = entity.visualForms?.[assignment.visualIndex - 1];
  switch (assignment.purpose) {
    case 'occurrence': return visual?.occurrenceFacts ?? [];
    case 'visual': return visual?.evidence ?? [];
    case 'script_setting': return visual?.scriptSettingEvidence ?? [];
    case 'identity': return entity.evidence ?? [];
    case 'alias': return entity.aliases.flatMap(alias => alias.evidence);
    case 'identity_fact': return (entity.identityFacts ?? []).flatMap(fact => fact.evidence);
    case 'relationship': return (entity.relationships ?? []).flatMap(fact => fact.evidence);
    case 'retrieval_hint': return (entity.retrievalHints ?? []).flatMap(hint => hint.evidence);
    default: return [];
  }
};
export function validateEpisodeRepairSourceDispositions({ output, bindings, episode, document }) {
  const dispositions = output.sourceDispositions;
  const invalid = message => fail('EPISODE_REPAIR_SOURCE_DISPOSITION_INVALID', message);
  if (!Array.isArray(dispositions) || dispositions.length !== bindings.length
    || new Set(dispositions.map(item => item.sourceRef)).size !== bindings.length) invalid('修订必须逐项处理全部旧候选来源用途');
  const assignmentsByQuote = new Map();
  for (const disposition of dispositions) {
    const binding = bindings.find(item => item.sourceRef === disposition.sourceRef);
    if (!binding || !disposition.reason?.trim() || !Array.isArray(disposition.assignments)) invalid('修订来源处置缺少原引用或具体理由');
    if (disposition.disposition === 'withdrawn') {
      if (disposition.assignments.length) invalid('已撤销来源用途不得同时指派给新候选');
      continue;
    }
    if (disposition.disposition !== 'assigned' || !disposition.assignments.length) invalid('保留来源用途必须指向修订后的具体候选与用途');
    for (const assignment of disposition.assignments) {
      const located = locateKeyEvidence({ quote: assignment.quote, episode, document });
      if (located.sceneIndex !== binding.quote.sceneIndex || located.sourceSpan.startByte < binding.quote.sourceSpan.startByte
        || located.sourceSpan.endByte > binding.quote.sourceSpan.endByte) invalid('修订来源映射必须精确引用旧来源内的原文片段');
      if (!targetQuotes(output, assignment).some(quote => quote.sceneIndex === located.sceneIndex && quote.text === located.text)) {
        invalid('来源映射所指用途必须实际包含该条准确原文，不能只声明转移');
      }
      const targets = assignment.purpose === 'narrative' ? output.narrativeEvents : output.entities;
      const duplicateTargets = (targets ?? []).filter((_, index) => {
        const visualIndexes = ['occurrence', 'visual', 'script_setting'].includes(assignment.purpose)
          ? (targets[index].visualForms ?? []).map((_, visualIndex) => visualIndex + 1) : [0];
        return visualIndexes.some(visualIndex => targetQuotes(output, { ...assignment, targetIndex: index + 1, visualIndex })
          .some(quote => quote.sceneIndex === located.sceneIndex && quote.text === located.text));
      });
      if (duplicateTargets.length > 1) invalid('同一旧来源宽句不能复制到多个新实体，请把各实体依据拆成准确片段');
      const key = `${assignment.purpose}:${located.sourceSpan.startByte}:${located.sourceSpan.endByte}`;
      const previous = assignmentsByQuote.get(key);
      if (previous !== undefined && previous !== assignment.targetIndex) invalid('同一来源宽句不能以相同用途无差别复制给多个修订实体，请分别提供准确片段');
      assignmentsByQuote.set(key, assignment.targetIndex);
    }
  }
  return structuredClone(dispositions);
}
