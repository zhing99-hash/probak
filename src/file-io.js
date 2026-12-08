import { open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ensureSpace } from './space.js';

export const CHUNK_BYTES = 1024 * 1024;
const signature = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

export async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('无法继续写入文件');
    offset += bytesWritten;
  }
}

export async function readExact(handle, bytes, position) {
  const buffer = Buffer.alloc(bytes);
  let offset = 0;
  while (offset < bytes) {
    const { bytesRead } = await handle.read(buffer, offset, bytes - offset, position + offset);
    if (!bytesRead) throw new Error('文件截断或读取期间发生变化');
    offset += bytesRead;
  }
  return buffer;
}

export async function* readRange(handle, start, bytes) {
  const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, bytes));
  let offset = 0;
  while (offset < bytes) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes - offset), start + offset);
    if (!bytesRead) throw new Error('文件截断或读取期间发生变化');
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Copy/hash with bounded buffers and before/after identity checks. */
export async function stableFile(file, { destination, maxBytes, rejectSqlite = false } = {}) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('源文件类型变化或包含链接');
  if (before.size > maxBytes) throw new Error('单文件超过当前包格式上限');
  const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let output;
  try {
    const opened = await input.stat();
    if (signature(opened) !== signature(before) || !opened.isFile()) throw new Error('源文件正在变化');
    if (rejectSqlite && opened.size >= 16 && (await readExact(input, 16, 0)).equals(Buffer.from('SQLite format 3\0'))) throw new Error('检测到未适配的 SQLite 数据库；备份已停止');
    if (destination) {
      await ensureSpace(path.dirname(destination), opened.size);
      output = await open(destination, 'wx', 0o600);
    }
    const hash = createHash('sha256');
    for await (const chunk of readRange(input, 0, opened.size)) {
      hash.update(chunk);
      if (output) await writeAll(output, chunk);
    }
    if (signature(await input.stat()) !== signature(opened) || signature(await lstat(file)) !== signature(opened)) throw new Error('文件正在变化，请关闭写入程序后重试');
    if (output) await output.sync();
    return { size: opened.size, sha256: hash.digest('hex') };
  } finally {
    try { await input.close(); } finally { await output?.close(); }
  }
}
