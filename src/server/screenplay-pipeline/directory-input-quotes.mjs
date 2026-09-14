// Input-only, lossless evidence interning. A quote's full object is the key:
// identical words at different source offsets must remain different evidence.
export function compactDirectoryInputQuotes(input) {
  const counts = new Map();
  const isQuote = value => value && typeof value === 'object'
    && Number.isSafeInteger(value.sceneIndex) && typeof value.text === 'string';
  const count = value => {
    if (isQuote(value)) {
      const key = JSON.stringify(value);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    } else if (Array.isArray(value)) value.forEach(count);
    else if (value && typeof value === 'object') Object.values(value).forEach(count);
  };
  count(input);
  const directoryQuotes = [], indices = new Map();
  const visit = value => {
    if (isQuote(value)) {
      const key = JSON.stringify(value);
      if (counts.get(key) < 2) return value;
      if (!indices.has(key)) {
        indices.set(key, directoryQuotes.length);
        directoryQuotes.push(value);
      }
      return { directoryQuoteRef: indices.get(key) };
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  };
  const body = visit(input);
  const compact = { ...body, directoryQuotes };
  return directoryQuotes.length && Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(input)) ? compact : input;
}

export const DIRECTORY_INPUT_QUOTE_RULES = '\n目录输入中 {directoryQuoteRef:N} 引用 directoryQuotes[N] 的完整历史原文对象（含场次和来源位置），原字段职责与限定不变。它仅压缩重复输入；不可把历史依据当作本集出场证据。directoryQuotes 与本集 sourceQuotes、输出 quotePool 分属不同引用空间，输出仍遵守原答卷合同。';
