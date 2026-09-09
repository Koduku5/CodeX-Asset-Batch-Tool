// Lossless transport encoding. Evidence keeps its own source identity; shared
// fragments represent text only, never an entity, fact or new source location.
const readableSharedRanges = (block, bytes, quotes) => {
  const pieces = bytes.toString('utf8').match(/[^\n。！？!?；;]*(?:[。！？!?；;]+[”’」』）)]*[ \t\r\n]*|\n|$)/gu).filter(Boolean);
  const sentences = [];
  for (const piece of pieces) {
    if (!piece.trim() && sentences.length) sentences[sentences.length - 1] += piece;
    else if (sentences.length === 1 && !sentences[0].trim()) sentences[0] += piece;
    else sentences.push(piece);
  }
  const ranges = [];
  let position = block.start;
  for (const text of sentences) {
    const end = position + Buffer.byteLength(text);
    const owners = quotes.filter(quote => quote.start <= position && quote.end >= end).map(quote => quote.id);
    const ownership = JSON.stringify(owners), previous = ranges.at(-1);
    if (owners.length >= 2 && text.trim()) {
      if (previous?.end === position && previous.ownership === ownership) {
        previous.end = end; previous.text += text;
      } else ranges.push({ start: position, end, text, ownership });
    }
    position = end;
  }
  return ranges;
};

export const compileMatchingSourceFragments = input => {
  const groups = new Map();
  for (const quote of Object.values(input.evidence ?? {})) {
    const text = input.texts?.[quote.textId], span = quote.sourceSpan;
    if (typeof quote.sourceFingerprint !== 'string' || !quote.sourceFingerprint
      || !Number.isSafeInteger(quote.episodeIndex) || !Number.isSafeInteger(quote.sceneIndex)
      || typeof text !== 'string' || !span || !Number.isSafeInteger(span.startByte)
      || !Number.isSafeInteger(span.endByte) || span.startByte < 0 || span.endByte <= span.startByte
      || Buffer.byteLength(text) !== span.endByte - span.startByte) continue;
    const key = JSON.stringify([quote.sourceFingerprint, quote.episodeIndex, quote.sceneIndex]);
    const group = groups.get(key) ?? [];
    group.push({ id: quote.textId, start: span.startByte, end: span.endByte, bytes: Buffer.from(text) });
    groups.set(key, group);
  }
  const texts = { ...input.texts }, sourceFragments = {};
  for (const group of groups.values()) {
    group.sort((a, b) => a.start - b.start || b.end - a.end || a.id.localeCompare(b.id));
    const blocks = [];
    for (const quote of group) {
      const block = blocks.at(-1);
      if (!block || quote.start > block.end) blocks.push({ start: quote.start, end: quote.end, quotes: [quote] });
      else { block.quotes.push(quote); block.end = Math.max(block.end, quote.end); }
    }
    for (const block of blocks) {
      const usable = [...new Map(block.quotes.filter(quote => typeof texts[quote.id] === 'string')
        .map(quote => [quote.id, quote])).values()];
      if (new Set(usable.map(quote => quote.id)).size < 2) continue;
      let bytes = block.quotes[0].bytes;
      for (const quote of block.quotes.slice(1)) {
        const offset = quote.start - block.start;
        const overlap = Math.min(bytes.length - offset, quote.bytes.length);
        if (!bytes.subarray(offset, offset + overlap).equals(quote.bytes.subarray(0, overlap))) {
          throw Object.assign(new Error('同一来源位置的消解引文不一致'), {
            code: 'MATCHING_SOURCE_CONFLICT', outcomeUnknown: false
          });
        }
        if (overlap < quote.bytes.length) bytes = Buffer.concat([bytes, quote.bytes.subarray(overlap)]);
      }
      const naturalBoundary = position => position === block.start || position === block.end
        || /[\r\n。！？!?；;]/u.test(bytes.subarray(0, position - block.start).toString('utf8').at(-1) ?? '')
        || /^[\r\n]/u.test(bytes.subarray(position - block.start).toString('utf8'));
      const readable = usable.filter(quote => naturalBoundary(quote.start) && naturalBoundary(quote.end));
      if (readable.length < 2) continue;
      const fragments = {}, replacements = {};
      const count = Object.keys(sourceFragments).length;
      const ranges = readableSharedRanges(block, bytes, readable).map((range, index) => {
        const id = `F${count + index + 1}`;
        fragments[id] = range.text;
        return { ...range, id };
      });
      if (!ranges.length) continue;
      for (const quote of readable) {
        const parts = []; let position = quote.start;
        for (const range of ranges.filter(range => range.start >= quote.start && range.end <= quote.end)) {
          if (position < range.start) parts.push({ text: bytes.subarray(position - block.start, range.start - block.start).toString('utf8') });
          parts.push(range.id); position = range.end;
        }
        if (position < quote.end) parts.push({ text: bytes.subarray(position - block.start, quote.end - block.start).toString('utf8') });
        // Sentence edges remain literal prose, never character-offset commands.
        // A whitespace-only edge is clearer as its original complete excerpt.
        if (parts.some(part => typeof part === 'string') && parts.every(part => typeof part === 'string' || part.text.trim())) {
          replacements[quote.id] = parts;
        }
      }
      const originals = Object.fromEntries(Object.keys(replacements).map(id => [id, texts[id]]));
      // Do not introduce more reference overhead than the text it replaces.
      if (Buffer.byteLength(JSON.stringify({ texts: replacements, sourceFragments: fragments }))
        >= Buffer.byteLength(JSON.stringify({ texts: originals }))) continue;
      Object.assign(texts, replacements);
      Object.assign(sourceFragments, fragments);
    }
  }
  return Object.keys(sourceFragments).length ? { ...input, texts, sourceFragments } : input;
};
