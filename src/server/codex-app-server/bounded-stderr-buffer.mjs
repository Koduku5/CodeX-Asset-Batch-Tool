import { streamChunkBytes } from './strict-jsonl-decoder.mjs';

export class BoundedStderrBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.tail = Buffer.alloc(0);
  }

  append(chunk) {
    if (this.maxBytes === 0) return Buffer.alloc(0);
    const bytes = streamChunkBytes(chunk);
    if (bytes.byteLength >= this.maxBytes) {
      this.tail = Buffer.from(bytes.subarray(bytes.byteLength - this.maxBytes));
    } else {
      const retained = this.tail.byteLength + bytes.byteLength <= this.maxBytes
        ? this.tail
        : this.tail.subarray(this.tail.byteLength - (this.maxBytes - bytes.byteLength));
      this.tail = Buffer.concat([retained, bytes], retained.byteLength + bytes.byteLength);
    }
    return bytes;
  }

  toString() {
    return this.tail.toString('utf8');
  }
}
