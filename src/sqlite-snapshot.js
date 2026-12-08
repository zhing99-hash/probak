import { lstat, readFile, open } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS } from './limits.js';
import { withPrivateTemp } from './temp.js';
import { ensureSpace } from './space.js';

export async function databaseSignature(file) {
  const result = [];
  for (const name of [file, `${file}-wal`]) {
    try {
      const stat = await lstat(name);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('数据库或 WAL 路径不是普通文件');
      // Opening a closed WAL-mode database read-only can itself create a zero-byte WAL.
      // It contains no frames, so treat it like absence; every nonempty WAL stays strict.
      result.push(name !== file && stat.size === 0 ? null : [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    } catch (error) { if (error.code !== 'ENOENT') throw error; result.push(null); }
  }
  if (!result[0]) throw new Error('数据库不存在');
  return JSON.stringify(result);
}

/** Create one consistent, standalone database; never copy a live main file alone. */
export async function snapshotSqliteFile(file, destination, { maxBytes = LIMITS.fileBytes, timeout = 120000 } = {}) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  const signature = await databaseSignature(file);
  try {
    const sharedMemory = await lstat(`${file}-shm`);
    if (!sharedMemory.isFile() || sharedMemory.isSymbolicLink()) throw new Error('数据库共享内存路径不是普通文件；未打开数据库');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const stat = await lstat(file);
  if (stat.size > maxBytes) throw new Error('数据库超过当前单文件上限');
  // Only operate on a newly reserved file inside the caller-owned staging directory.
  const reservation = await open(destination, 'wx', 0o600);
  await reservation.close();
  let source, target;
  try {
    source = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: 1000, defensive: true });
    source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const pageSize = source.prepare('PRAGMA page_size').get().page_size;
    const pages = source.prepare('PRAGMA page_count').get().page_count;
    if (pageSize * pages > maxBytes) throw new Error('数据库快照超过当前单文件上限');
    await ensureSpace(path.dirname(destination), pageSize * pages);
    const started = Date.now();
    await backup(source, destination, { rate: 256, progress: ({ totalPages }) => {
      if (totalPages * pageSize > maxBytes || Date.now() - started > timeout) throw new Error('数据库变化过快、过大或快照超时');
    } });
    source.close(); source = undefined;
    target = new DatabaseSync(destination, { allowExtension: false, timeout: 1000, defensive: true });
    target.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE');
    const integrity = target.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0].quick_check !== 'ok') throw new Error('数据库快照完整性检查失败');
    target.close(); target = undefined;
    if ((await databaseSignature(file)) !== signature) throw new Error('数据库在归档期间变化，请关闭助手后重试');
    const size = (await lstat(destination)).size;
    if (size > maxBytes) throw new Error('数据库快照超过当前上限');
    return { signature, size };
  } finally {
    try { source?.close(); } finally { target?.close(); }
  }
}

/** Compatibility helper for old small in-memory snapshots. */
export async function snapshotSqlite(file) {
  return withPrivateTemp(async (directory) => {
    const destination = path.join(directory, 'snapshot.sqlite');
    const { signature } = await snapshotSqliteFile(file, destination);
    return { content: await readFile(destination), signature };
  });
}
