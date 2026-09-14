import Ajv2020 from 'ajv/dist/2020.js';
import { fail } from './contracts.mjs';

const isQuoteSchema = schema => schema?.type === 'object'
  && schema.properties?.sceneIndex && schema.properties?.text
  && Object.keys(schema.properties).length === 2;

// Only the model transport uses references. Canonical validation and stored
// asset facts continue to receive the original sceneIndex/text objects.
export function quoteExchangeSchema(schema) {
  const visit = value => {
    if (isQuoteSchema(value)) return { type: 'integer', minimum: 0 };
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  };
  const result = visit(schema);
  result.properties.quotePool = { type: 'array', maxItems: 4000, items: {
    type: 'object', additionalProperties: false, required: ['sceneIndex', 'text'],
    properties: { sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string', minLength: 1, maxLength: 16384 } }
  } };
  result.required.push('quotePool');
  return result;
}

export function expandQuoteExchange(output, originalSchema) {
  const ajv = new Ajv2020({ strict: true });
  const validate = ajv.compile(quoteExchangeSchema(originalSchema));
  const branchValidators = new Map();
  if (!validate(output)) fail('EPISODE_QUOTE_EXCHANGE_INVALID', '原文引用答卷不符合交换约定');
  const { quotePool, ...body } = output;
  const visit = (value, schema) => {
    if (isQuoteSchema(schema)) {
      if (!Number.isSafeInteger(value) || !quotePool[value]) fail('EPISODE_QUOTE_REFERENCE_INVALID', '原文引用编号不存在');
      return structuredClone(quotePool[value]);
    }
    if (schema?.anyOf) {
      // Select against the transport schema so object/null and mixed patch
      // alternatives retain the correct field shape.
      const branch = schema.anyOf.find(item => {
        if (!branchValidators.has(item)) {
          const wrapper = quoteExchangeSchema({ type: 'object', properties: { value: item }, required: ['value'], additionalProperties: false });
          branchValidators.set(item, ajv.compile(wrapper));
        }
        return branchValidators.get(item)({ value, quotePool });
      });
      if (!branch) fail('EPISODE_QUOTE_EXCHANGE_INVALID', '原文引用分支无效');
      return visit(value, branch);
    }
    if (Array.isArray(value)) return value.map(item => visit(item, schema?.items));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, schema?.properties?.[key])]));
    return value;
  };
  return visit(body, originalSchema);
}

export function compactReviewQuotes(results) {
  const quotePool = [], indices = new Map();
  const visit = value => {
    if (value && typeof value === 'object' && Number.isSafeInteger(value.sceneIndex)
      && typeof value.text === 'string' && Object.keys(value).length === 2) {
      const key = JSON.stringify([value.sceneIndex, value.text]);
      if (!indices.has(key)) { indices.set(key, quotePool.length); quotePool.push(structuredClone(value)); }
      return { quoteRef: indices.get(key) };
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  };
  return { results: visit(results), quotePool };
}

export const QUOTE_EXCHANGE_RULES = '\n原文引用采用 quotePool：同一 sceneIndex/text 只写一次，其余 evidence、occurrenceFacts、appliesTo 等原引用位置填从0开始的整数索引。每个索引必须存在；不同用途和范围保留各自索引列表，不合并职责、不删出场。quotePool.text 必须是该场可定位的连续原文。空答卷或目录请求使用空 quotePool。';
