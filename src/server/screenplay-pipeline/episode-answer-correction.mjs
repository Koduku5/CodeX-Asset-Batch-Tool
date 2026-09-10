import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import { episodeEvidenceTransport } from './episode-evidence-transport.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const hash = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

// A correction changes only explicitly addressed slots of one dispatch-frozen
// answer. The caller still validates the assembled domain answer and sources.
export function episodeAnswerCorrection(domainSchema, baseline) {
  const field = domainSchema.properties.entities ? 'entities' : 'narrativeEvents';
  if (domainSchema.properties.sourceDispositions || baseline && Object.hasOwn(baseline, 'sourceDispositions')) {
    fail('EPISODE_CORRECTION_BASELINE_INVALID', '候选修订必须使用完整答卷和来源处置合同');
  }
  const frozen = structuredClone(baseline);
  const ajv = new Ajv2020({ allErrors: true, coerceTypes: false, useDefaults: false,
    removeAdditional: false, strict: true });
  const validateBaseline = ajv.compile(domainSchema);
  if (!validateBaseline(frozen) || !Array.isArray(frozen[field])) {
    fail('EPISODE_CORRECTION_BASELINE_INVALID', '局部纠错缺少有效的冻结分类答卷');
  }
  const baselineSha256 = hash(frozen);
  const transport = episodeEvidenceTransport(domainSchema);
  const item = transport.schema.properties[field].items;
  const index = { type: 'integer', minimum: 1 };
  const limit = domainSchema.properties[field].maxItems ?? 1000;
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', ...object({
    baselineSha256: { type: 'string', const: baselineSha256 },
    replacements: { type: 'array', maxItems: limit, items: object({ index, value: item }) },
    additions: { type: 'array', maxItems: limit, items: item },
    removals: { type: 'array', maxItems: limit, items: object({ index,
      reason: { type: 'string', minLength: 1, maxLength: 2000, pattern: '\\S' } }) },
    quoteTable: transport.schema.properties.quoteTable
  }) };
  const validate = ajv.compile(schema);
  return {
    schema,
    baselineSha256,
    get baseline() { return transport.project(structuredClone(frozen)); },
    restore(answer) {
      if (answer?.baselineSha256 !== baselineSha256) {
        fail('EPISODE_CORRECTION_BASELINE_MISMATCH', '局部纠错与本次派发的冻结答卷不一致');
      }
      if (!validate(answer)) fail('EPISODE_CORRECTION_INVALID', '局部纠错不符合分类纠错协议');
      const addressed = new Set();
      for (const operation of [...answer.replacements, ...answer.removals]) {
        if (operation.index > frozen[field].length || addressed.has(operation.index)) {
          fail('EPISODE_CORRECTION_SLOT_INVALID', '局部纠错位置越界、重复或同时替换和删除');
        }
        addressed.add(operation.index);
      }
      // This table belongs to changed entries only. Never borrow a similarly
      // numbered quote from the baseline or mutate its preserved source uses.
      const values = answer.replacements.map(operation => operation.value).concat(answer.additions);
      const restored = transport.restore({ [field]: values, quoteTable: answer.quoteTable })[field];
      const removed = new Set(answer.removals.map(operation => operation.index));
      const output = structuredClone(frozen);
      answer.replacements.forEach((operation, position) => { output[field][operation.index - 1] = restored[position]; });
      output[field].push(...restored.slice(answer.replacements.length));
      const positions = new Map();
      for (let offset = 0; offset < output[field].length; offset += 1) {
        if (!removed.has(offset + 1)) positions.set(offset + 1, positions.size + 1);
      }
      output[field] = output[field].filter((_, offset) => !removed.has(offset + 1));
      if (field === 'entities') for (const entity of output.entities) for (const fact of entity.relationships ?? []) {
        if (fact.targetEntityIndex === null) continue;
        if (removed.has(fact.targetEntityIndex)) {
          fail('EPISODE_CORRECTION_TARGET_REMOVED', '被删除人物仍被关系引用，必须明确修正该关系');
        }
        if (!positions.has(fact.targetEntityIndex)) {
          fail('EPISODE_CORRECTION_SLOT_INVALID', '人物关系必须引用冻结答卷位置或其后新增位置');
        }
        fact.targetEntityIndex = positions.get(fact.targetEntityIndex);
      }
      return output;
    }
  };
}
