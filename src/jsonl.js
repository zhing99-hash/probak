export const MAX_JSONL_LINE = 8 * 1024 * 1024;

/** Yield bounded byte lines; copy chunks because the underlying range reader reuses buffers. */
export async function* jsonlLines(chunks) {
  let parts = [], bytes = 0;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const stop = end < 0 ? chunk.length : end;
      bytes += stop - offset;
      if (bytes > MAX_JSONL_LINE) throw new Error('原生准备暂不支持超过 8 MiB 的 JSONL 单行；原始归档仍可使用');
      parts.push(Buffer.from(chunk.subarray(offset, stop)));
      if (end >= 0) { yield { bytes: Buffer.concat(parts, bytes), newline: true }; parts = []; bytes = 0; }
      offset = end < 0 ? chunk.length : end + 1;
    }
  }
  if (bytes) yield { bytes: Buffer.concat(parts, bytes), newline: false };
}
