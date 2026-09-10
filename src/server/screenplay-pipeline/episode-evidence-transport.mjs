const invalid = message => { throw Object.assign(new Error(message), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' }); };
const quoteNode = node => node?.type === 'object' && Object.keys(node.properties ?? {}).length === 2
  && node.properties.sceneIndex && node.properties.text;

// Only the representation changes. The domain schema still owns every evidence
// purpose and validates the fully restored answer before candidate publication.
export function episodeEvidenceTransport(domainSchema) {
  const compile = node => {
    if (quoteNode(node)) return { type: 'string', minLength: 1 };
    const result = structuredClone(node);
    if (node.properties) result.properties = Object.fromEntries(Object.entries(node.properties).map(([key, child]) => [key, compile(child)]));
    if (node.items) result.items = compile(node.items);
    return result;
  };
  const schema = compile(domainSchema);
  schema.properties ??= {};
  schema.properties.quoteTable = { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['id', 'sceneIndex', 'text'], properties: { id: { type: 'string', minLength: 1 },
      sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string', minLength: 1 } } } };
  schema.required = [...(schema.required ?? []), 'quoteTable'];
  const transform = (node, value, quote) => {
    if (quoteNode(node)) return quote(value);
    if (Array.isArray(value) && node.items) return value.map(item => transform(node.items, item, quote));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      node.properties?.[key] ? transform(node.properties[key], item, quote) : structuredClone(item)]));
  };
  return {
    schema,
    project(answer) {
      const table = new Map();
      const result = transform(domainSchema, answer, quote => {
        const key = JSON.stringify([quote.sceneIndex, quote.text]);
        if (!table.has(key)) table.set(key, { id: `Q${table.size + 1}`, sceneIndex: quote.sceneIndex, text: quote.text });
        return table.get(key).id;
      });
      return { ...result, quoteTable: [...table.values()] };
    },
    restore(answer) {
      if (!answer || !Array.isArray(answer.quoteTable)) invalid('子答卷缺少原文证据表');
      const table = new Map();
      for (const entry of answer.quoteTable) {
        if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || table.has(entry.id)
          || !Number.isSafeInteger(entry.sceneIndex) || entry.sceneIndex < 1 || typeof entry.text !== 'string' || !entry.text.trim()
          || Object.keys(entry).some(key => !['id', 'sceneIndex', 'text'].includes(key))) invalid('子答卷证据表条目无效或编号重复');
        table.set(entry.id, { sceneIndex: entry.sceneIndex, text: entry.text });
      }
      const { quoteTable, ...body } = answer;
      return transform(domainSchema, body, id => {
        if (typeof id !== 'string') invalid('子答卷引用了未知原文证据');
        if (table.has(id)) return structuredClone(table.get(id));
        // Several IDs may encode the exact same source. They are equivalent,
        // not competing evidence; a different scene remains ambiguous.
        const matches = [...new Map([...table.values()].filter(quote => quote.text === id)
          .map(quote => [quote.sceneIndex, quote])).values()];
        if (matches.length !== 1) invalid(matches.length > 1 ? '子答卷原文证据对应多个条目，必须使用唯一编号' : '子答卷引用了未知原文证据');
        return structuredClone(matches[0]);
      });
    }
  };
}
