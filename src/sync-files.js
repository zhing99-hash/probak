import { lstat, realpath, readdir, mkdir, open, link, unlink, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { shouldExcludePath } from './policy.js';
import { allowedProjectFile, projectDigest } from './sync-model.js';
import { STREAM_LIMITS } from './limits.js';
import { stableFile, readExact, writeAll } from './file-io.js';

export async function workspaceRoot(value) {
  if (!value) throw new Error('请指定工具恢复出的工作目录');
  const resolved = path.resolve(value), stat = await lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('工作目录必须是非链接目录');
  return realpath(resolved);
}

export async function readJson(file, maxBytes = 16 * 1024 * 1024) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) throw new Error('同步控制文件类型或大小无效');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) throw new Error('同步控制文件变化');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readExact(handle, stat.size, 0)));
  } finally { await handle.close(); }
}

export async function writeJson(file, value, { exclusive = false } = {}) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2));
  if (bytes.length > 64 * 1024 * 1024) throw new Error('同步控制文件过大');
  const temporary = exclusive ? file : path.join(path.dirname(file), `.sync-meta-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  let complete = false;
  try {
    try { await writeAll(handle, bytes); await handle.sync(); }
    finally { await handle.close(); }
    if (!exclusive) await rename(temporary, file);
    complete = true;
  } finally { if (!exclusive || !complete) await unlink(temporary).catch(() => {}); }
}

export async function safeProjectPath(root, relative, { createParents = false } = {}) {
  if (!allowedProjectFile(relative)) throw new Error('不能同步排除策略之外的数据');
  let current = path.join(root, 'project');
  const rootStat = await lstat(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('项目根目录类型无效');
  const parts = relative.split('/');
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!createParents) return path.join(root, 'project', ...parts);
      await mkdir(current, { mode: 0o700 }); stat = await lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('文件/目录类型变化或路径含链接，不能原地同步');
  }
  const file = path.join(root, 'project', ...parts);
  try { const stat = await lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('目标不是普通文件；不能进行类型替换'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return file;
}

export async function scanProject(root) {
  const project = path.join(root, 'project');
  const first = await lstat(project);
  if (!first.isDirectory() || first.isSymbolicLink()) throw new Error('项目根目录无效');
  const files = [], excluded = [];
  let visited = 0, bytes = 0;
  async function visit(file, relative) {
    if (++visited > STREAM_LIMITS.entries * 2) throw new Error('项目扫描超出同步上限');
    const stat = await lstat(file), name = path.basename(file);
    if (stat.isSymbolicLink() || shouldExcludePath(relative, stat.isDirectory())) { excluded.push(relative); return; }
    if (stat.isDirectory()) {
      if (['.codex', '.workbuddy', '.dsh'].includes(name.toLowerCase())) throw new Error('项目中包含助手运行数据，不能按项目文件同步');
      const names = (await readdir(file)).sort();
      for (const child of names) await visit(path.join(file, child), relative ? `${relative}/${child}` : child);
      if (JSON.stringify((await readdir(file)).sort()) !== JSON.stringify(names)) throw new Error('扫描期间项目目录变化');
    } else if (stat.isFile()) {
      if (!allowedProjectFile(relative)) throw new Error('项目含未适配的文件或 Git worktree 引用');
      const metadata = await stableFile(file, { maxBytes: STREAM_LIMITS.fileBytes });
      bytes += metadata.size;
      if (bytes > STREAM_LIMITS.totalBytes || files.length >= STREAM_LIMITS.entries) throw new Error('项目超过同步上限');
      files.push({ path: relative, ...metadata });
    } else throw new Error('项目含非常规文件');
  }
  const names = (await readdir(project)).sort();
  for (const name of names) await visit(path.join(project, name), name);
  if (JSON.stringify((await readdir(project)).sort()) !== JSON.stringify(names)) throw new Error('项目根目录正在变化');
  return { files, digest: projectDigest(files), excluded };
}

export async function fileMatches(root, relative, expected) {
  const file = await safeProjectPath(root, relative);
  try {
    const actual = await stableFile(file, { maxBytes: STREAM_LIMITS.fileBytes });
    return expected !== null && actual.size === expected.size && actual.sha256 === expected.sha256;
  } catch (error) { if (error.code === 'ENOENT') return expected === null; throw error; }
}

export async function replaceProjectFile(root, relative, expected, desired, source, journalDirectory) {
  if (!await fileMatches(root, relative, expected)) throw new Error('写入前检测到项目文件变化，停止同步');
  const destination = await safeProjectPath(root, relative, { createParents: desired !== null });
  if (desired === null) { await unlink(destination); return; }
  const temporary = path.join(journalDirectory, `.write-${randomUUID()}.tmp`);
  try {
    const metadata = await stableFile(source, { destination: temporary, maxBytes: STREAM_LIMITS.fileBytes });
    if (metadata.size !== desired.size || metadata.sha256 !== desired.sha256) throw new Error('事务副本损坏，未写入项目');
    if (!await fileMatches(root, relative, expected)) throw new Error('提交前项目文件变化，停止同步');
    if (expected === null) await link(temporary, destination);
    else await rename(temporary, destination);
  } finally { await unlink(temporary).catch(() => {}); }
}
