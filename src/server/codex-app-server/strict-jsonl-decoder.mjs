import { TextDecoder } from 'node:util';

import { createTransportError } from './errors.mjs';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const streamChunkBytes = (chunk) => {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError('App Server stream emitted a non-byte chunk');
};

export class StrictJsonlObjectDecoder {
  constructor({ maxLineBytes, onObject }) {
    this.maxLineBytes = maxLineBytes;
    this.onObject = onObject;
    this.decoder = this.createDecoder();
    this.text = '';
    this.lineBytes = 0;
  }

  createDecoder() {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  }

  addSegment(bytes) {
    this.lineBytes += bytes.byteLength;
    if (this.lineBytes > this.maxLineBytes) {
      throw createTransportError(
        'APP_SERVER_JSONL_LINE_TOO_LARGE',
        'Codex App Server emitted a JSONL line larger than the safety limit',
        {},
        { details: { maxLineBytes: this.maxLineBytes } }
      );
    }
    try {
      this.text += this.decoder.decode(bytes, { stream: true });
    } catch (cause) {
      throw createTransportError(
        'APP_SERVER_INVALID_UTF8',
        'Codex App Server stdout contained invalid UTF-8',
        {},
        { cause }
      );
    }
  }

  completeLine() {
    try {
      this.text += this.decoder.decode();
    } catch (cause) {
      throw createTransportError(
        'APP_SERVER_INVALID_UTF8',
        'Codex App Server stdout contained invalid UTF-8',
        {},
        { cause }
      );
    }
    const line = this.text.endsWith('\r') ? this.text.slice(0, -1) : this.text;
    this.decoder = this.createDecoder();
    this.text = '';
    this.lineBytes = 0;
    if (line.length === 0) {
      throw createTransportError(
        'APP_SERVER_EMPTY_JSONL_LINE',
        'Codex App Server stdout contained an empty JSONL line'
      );
    }
    let value;
    try {
      value = JSON.parse(line);
    } catch (cause) {
      throw createTransportError(
        'APP_SERVER_MALFORMED_JSON',
        'Codex App Server stdout contained malformed JSON',
        {},
        { cause }
      );
    }
    if (!isRecord(value)) {
      throw createTransportError(
        'APP_SERVER_JSONL_OBJECT_REQUIRED',
        'Codex App Server JSONL messages must be objects'
      );
    }
    this.onObject(value);
  }

  push(chunk) {
    const bytes = streamChunkBytes(chunk);
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x0a) continue;
      this.addSegment(bytes.subarray(start, index));
      this.completeLine();
      start = index + 1;
    }
    if (start < bytes.length) this.addSegment(bytes.subarray(start));
  }

  finish() {
    if (this.lineBytes === 0 && this.text.length === 0) {
      try {
        this.decoder.decode();
      } catch (cause) {
        throw createTransportError(
          'APP_SERVER_INVALID_UTF8',
          'Codex App Server stdout contained invalid UTF-8',
          {},
          { cause }
        );
      }
      return;
    }
    this.completeLine();
  }
}
