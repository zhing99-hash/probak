import { statfs } from 'node:fs/promises';

/** A preflight estimate, not a reservation against concurrent disk usage. */
export async function ensureSpace(directory, bytes) {
  const stat = await statfs(directory, { bigint: true });
  const available = stat.bavail * stat.bsize;
  if (available < BigInt(bytes) + 8n * 1024n * 1024n) throw new Error('可用磁盘空间不足；流式处理仍需明文暂存空间');
}
