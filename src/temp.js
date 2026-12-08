import { mkdtemp, realpath, chmod, rm, readdir, readFile, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isInside } from './policy.js';

export async function withPrivateTemp(callback) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(path.join(parent, 'awb-stream-'));
  try {
    await chmod(directory, 0o700);
    await writeFile(path.join(directory, '.owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    return await callback(directory);
  } finally {
    const resolved = path.resolve(directory);
    if (resolved === parent || !isInside(parent, resolved) || !path.basename(resolved).startsWith('awb-stream-')) throw new Error('临时目录清理边界无效');
    await rm(resolved, { recursive: true, force: true });
  }
}

/** Never delete directories belonging to another or interrupted process automatically. */
export async function listTempWorkspaces() {
  const parent = await realpath(tmpdir());
  const result = [];
  for (const item of await readdir(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || item.isSymbolicLink() || !/^awb-stream-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
    const directory = path.join(parent, item.name);
    let owner;
    try {
      const file = path.join(directory, '.owner.json');
      const stat = await lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 512) owner = JSON.parse(await readFile(file, 'utf8'));
    } catch { /* Missing or unreadable metadata is reported as unknown. */ }
    let status = '无法确认；勿直接删除';
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0); status = '进程仍存在；勿直接删除'; }
      catch (error) { if (error.code === 'ESRCH') status = '进程已结束；可能是中断残留'; }
    }
    result.push({ path: directory, status, createdAt: typeof owner?.createdAt === 'string' ? owner.createdAt : null });
  }
  return result;
}
