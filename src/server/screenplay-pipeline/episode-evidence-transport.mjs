const invalid = message => { throw Object.assign(new Error(message), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' }); };
const quoteNode = node => node?.type === 'object' && Object.keys(node.properties ?? {}).length === 2
  && node.properties.sceneIndex && node.properties.text;
const settingPurposes = Object.freeze({ scriptSetting: 'scriptSettingEvidence', visualDescription: 'evidence' });
const generatedFields = ['scriptSetting', 'visualDescription', 'scriptSettingEvidence'];
const visualNode = node => node?.type === 'object'
  && Object.entries(settingPurposes).every(([field, purpose]) => node.properties?.[field] && node.properties?.[purpose]);
const appendMissing = (quotes, quote) => {
  if (!quotes.some(existing => existing.sceneIndex === quote.sceneIndex && existing.text === quote.text)) quotes.push(structuredClone(quote));
};
export const EPISODE_ANSWER_TRANSPORT_VERSION = 3;

// The model binds an exact phrase, its full context and its purpose once. The
// host derives parallel domain fields; domain validation still owns source truth.
export function episodeEvidenceTransport(domainSchema) {
  const compile = node => {
    if (quoteNode(node)) return { type: 'string', minLength: 1 };
    const result = structuredClone(node);
    if (node.properties) result.properties = Object.fromEntries(Object.entries(node.properties).map(([key, child]) => [key, compile(child)]));
    if (node.items) result.items = compile(node.items);
    if (visualNode(node)) {
      for (const field of generatedFields) delete result.properties[field];
      result.properties.sourceSelections = { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['contextRef', 'text', 'purpose'], properties: {
          contextRef: { type: 'string', minLength: 1 }, text: { type: 'string', maxLength: 4000 },
          purpose: { type: 'string', enum: ['setting', 'visual', 'both'] }
        } } };
      result.required = [...node.required.filter(field => !generatedFields.includes(field)), 'sourceSelections'];
    }
    return result;
  };
  const schema = compile(domainSchema);
  schema.properties ??= {};
  schema.properties.quoteTable = { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['id', 'sceneIndex', 'text'], properties: { id: { type: 'string', minLength: 1 },
      sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string', minLength: 1 } } } };
  schema.required = [...(schema.required ?? []), 'quoteTable'];
  const transform = (node, value, quote, visual) => {
    if (quoteNode(node)) return quote(value);
    if (Array.isArray(value) && node.items) return value.map(item => transform(node.items, item, quote, visual));
    if (!value || typeof value !== 'object') return value;
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      node.properties?.[key] ? transform(node.properties[key], item, quote, visual) : structuredClone(item)]));
    return visualNode(node) ? visual(value, result) : result;
  };
  return {
    schema,
    project(answer) {
      const table = new Map();
      const intern = quote => {
        const key = JSON.stringify([quote.sceneIndex, quote.text]);
        if (!table.has(key)) table.set(key, { id: `Q${table.size + 1}`, sceneIndex: quote.sceneIndex, text: quote.text });
        return table.get(key).id;
      };
      const result = transform(domainSchema, answer, intern, (original, encoded) => {
        if (!Array.isArray(original.scriptSettingEvidence)) invalid('保留答卷缺少剧本设定完整依据');
        // Context-only records preserve extra setting evidence, its order and
        // duplicate source uses independently of the selected passage order.
        const selections = original.scriptSettingEvidence.map(context => ({ contextRef: intern(context), text: '', purpose: 'setting' }));
        for (const [field, evidenceField] of Object.entries(settingPurposes)) {
          if (typeof original[field] !== 'string' || !Array.isArray(original[evidenceField])) invalid(`保留答卷的 ${field} 或完整依据无效`);
          for (const text of original[field].split(/\r?\n/u).map(text => text.trim()).filter(Boolean)) {
            const context = original[evidenceField].find(quote => typeof quote?.text === 'string' && quote.text.includes(text));
            if (!context) invalid(`${field} 的所选原文缺少对应用途依据：${JSON.stringify(text)}`);
            selections.push({ contextRef: intern(context), text, purpose: field === 'scriptSetting' ? 'setting' : 'visual' });
          }
        }
        for (const field of generatedFields) delete encoded[field];
        return { ...encoded, sourceSelections: selections };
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
      const resolve = id => {
        if (typeof id !== 'string') invalid('子答卷引用了未知原文证据');
        if (table.has(id)) return structuredClone(table.get(id));
        // Ordinary evidence tolerates exact source aliases; selections always
        // use an explicit context ID and cannot guess between source scenes.
        const matches = [...new Map([...table.values()].filter(quote => quote.text === id)
          .map(quote => [quote.sceneIndex, quote])).values()];
        if (matches.length !== 1) invalid(matches.length > 1 ? '子答卷原文证据对应多个条目，必须使用唯一编号' : '子答卷引用了未知原文证据');
        return structuredClone(matches[0]);
      };
      return transform(domainSchema, body, resolve, (raw, restored) => {
        if (generatedFields.some(field => Object.hasOwn(raw, field)) || !Array.isArray(raw.sourceSelections)) {
          invalid('当前答卷必须用 sourceSelections 绑定原文片段、完整上下文与用途，不能提交旧的平行设定字段');
        }
        if (!Array.isArray(restored.evidence)) invalid('造型必须保留额外视觉证据数组');
        const settings = [], visuals = [], contexts = [];
        for (const selection of raw.sourceSelections) {
          if (!selection || typeof selection !== 'object' || Array.isArray(selection)
            || Object.keys(selection).length !== 3 || Object.keys(selection).some(key => !['contextRef', 'text', 'purpose'].includes(key))
            || typeof selection.contextRef !== 'string' || !table.has(selection.contextRef)
            || typeof selection.text !== 'string' || selection.text.length > 4000
            || !['setting', 'visual', 'both'].includes(selection.purpose)) invalid('来源选择必须指定有效完整上下文编号、准确片段与用途');
          const context = table.get(selection.contextRef);
          if (!context.text.includes(selection.text)) invalid(`来源选择必须是其完整上下文中的连续原文：${JSON.stringify(selection.text)}`);
          if (selection.purpose !== 'visual') {
            if (selection.text === '') contexts.push(structuredClone(context));
            else { appendMissing(contexts, context); settings.push(selection.text); }
          }
          if (selection.purpose !== 'setting') {
            appendMissing(restored.evidence, context);
            if (selection.text !== '') visuals.push(selection.text);
          }
        }
        delete restored.sourceSelections;
        return { ...restored, scriptSetting: settings.join('\n'), visualDescription: visuals.join('\n'), scriptSettingEvidence: contexts };
      });
    }
  };
}
