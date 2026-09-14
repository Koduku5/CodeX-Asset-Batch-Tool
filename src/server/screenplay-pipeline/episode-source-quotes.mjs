import Ajv2020 from 'ajv/dist/2020.js';
import { fail } from './contracts.mjs';
import { quoteExchangeSchema, expandQuoteExchange } from './episode-quote-exchange.mjs';

const isQuoteSchema = schema => schema?.type === 'object'
  && schema.properties?.sceneIndex && schema.properties?.text
  && Object.keys(schema.properties).length === 2;

// The source index and the compact answer pool have deliberately different
// namespaces.  The prompt tells the model to put a sourceQuotes.id in
// quotePool and to use the resulting quotePool position in evidence fields.
// In practice a completed answer can occasionally use the source id directly
// in one of those fields (for example 43 when quotePool has 11 entries). That
// is unambiguous when the same source id is present in the answer pool. Repair
// that transport mistake locally so a valid, source-backed answer is not
// discarded and regenerated after a long model turn. References which cannot
// be resolved remain invalid and still fail closed below.
const normalizeSourcePoolReferences = (output, schema, sourceQuotes) => {
  const pool = output.quotePool;
  const sourceIdToPoolIndex = new Map();
  pool.forEach((value, index) => {
    if (Number.isSafeInteger(value) && sourceQuotes[value]) sourceIdToPoolIndex.set(value, index);
  });
  const visit = (value, currentSchema) => {
    if (isQuoteSchema(currentSchema)) {
      if (Number.isSafeInteger(value) && value >= pool.length) {
        const mapped = sourceIdToPoolIndex.get(value);
        if (mapped !== undefined) return mapped;
      }
      return value;
    }
    if (currentSchema?.anyOf) {
      const branch = currentSchema.anyOf.find(item => {
        if (isQuoteSchema(item)) return Number.isSafeInteger(value) || (value && typeof value === 'object');
        if (item?.type === 'null') return value === null;
        if (item?.type === 'string') return typeof value === 'string';
        if (item?.type === 'integer') return Number.isInteger(value);
        if (item?.type === 'number') return typeof value === 'number';
        if (item?.type === 'boolean') return typeof value === 'boolean';
        if (item?.type === 'array') return Array.isArray(value);
        if (item?.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
        if (Array.isArray(item?.type)) return item.type.includes(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
        return true;
      });
      return branch ? visit(value, branch) : value;
    }
    if (Array.isArray(value)) return value.map(item => visit(item, currentSchema?.items));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key, visit(item, currentSchema?.properties?.[key])
      ]));
    }
    return value;
  };
  const { quotePool: _quotePool, ...body } = output;
  return { ...visit(body, schema), quotePool: pool };
};

// The frozen episode remains authoritative. Only uniquely locatable complete
// lines get a cheap source ID; shorter/multiline evidence retains exact excerpts.
export function buildEpisodeSourceQuotes(episode) {
  if (!episode?.sourceSpan || !Array.isArray(episode.scenes) || typeof episode.text !== 'string') return [];
  const bytes = Buffer.from(episode.text, 'utf8');
  const quotes = [];
  for (const scene of episode.scenes) {
    const text = bytes.subarray(scene.sourceSpan.startByte - episode.sourceSpan.startByte,
      scene.sourceSpan.endByte - episode.sourceSpan.startByte).toString('utf8');
    for (const line of text.split(/\r?\n/u).map(value => value.trim()).filter(Boolean)) {
      const position = text.indexOf(line);
      if (line.length > 16384 || text.indexOf(line, position + 1) !== -1) continue;
      quotes.push({ id: quotes.length, sceneIndex: scene.sceneIndex, text: line });
    }
  }
  return quotes;
}

export function sourceQuoteExchangeSchema(schema, sourceQuotes) {
  const result = quoteExchangeSchema(schema);
  if (sourceQuotes.length) result.properties.quotePool.items = { anyOf: [
    { type: 'integer', minimum: 0, maximum: sourceQuotes.length - 1 }, result.properties.quotePool.items
  ] };
  return result;
}

export function expandSourceQuoteExchange(output, schema, sourceQuotes) {
  const validate = new Ajv2020({ strict: true }).compile(sourceQuoteExchangeSchema(schema, sourceQuotes));
  if (!validate(output)) fail('EPISODE_SOURCE_QUOTE_INVALID', '原文编号或引用答卷不符合本次来源索引');
  const normalized = normalizeSourcePoolReferences(output, schema, sourceQuotes);
  const quotePool = normalized.quotePool.map(value => {
    if (!Number.isInteger(value)) return value;
    const { sceneIndex, text } = sourceQuotes[value];
    return { sceneIndex, text };
  });
  return expandQuoteExchange({ ...normalized, quotePool }, schema);
}

export const SOURCE_QUOTE_RULES = '\n程序已在输入 sourceQuotes 给出本集逐字原文编号。本次输出 quotePool 每项优先直接填 sourceQuotes.id 整数，不重新抄写对应原文；各 evidence、occurrenceFacts、appliesTo 字段必须填输出 quotePool 的位置索引，不能直接填 sourceQuotes.id。两个索引含义不同，按字段归属引用。同一句同时支持不同用途可共用输出池位置。确需句内精确片段、跨行连续引文或来源索引未列出的上下文时，该池项可改填 {sceneIndex,text}，必须逐字且在该场唯一可定位。不得为了用整行编号而扩大造型适用范围、跨主体混用或省略出场；必要时使用精确片段。空结果和目录查询保持 quotePool=[]。';
