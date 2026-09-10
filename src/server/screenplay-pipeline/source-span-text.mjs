// Keep only the most recently read source. The private bytes are never exposed
// or mutated; switching source text replaces them, so old projects cannot grow
// an unbounded cache or contaminate another screenplay's evidence.
let cachedText;
let cachedBytes;

export const sourceSpanText = (normalizedText, { startByte, endByte }) => {
  if (typeof normalizedText !== 'string') throw new TypeError('Screenplay source must be text');
  if (cachedText !== normalizedText) {
    const bytes = Buffer.from(normalizedText, 'utf8');
    cachedText = normalizedText;
    cachedBytes = bytes;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(cachedBytes.subarray(startByte, endByte));
};
