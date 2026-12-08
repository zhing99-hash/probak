import { lstat, mkdir, realpath, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateSnapshot } from './package.js';
import { migrationDocument } from './snapshot.js';
import { stableFile } from './file-io.js';
import { ensureSpace } from './space.js';

async function absent(target) {
  try { await lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('目标已存在；当前版本只恢复到全新的目录，不覆盖或合并');
}

export async function restorePlan(snapshot, target) {
  validateSnapshot(snapshot);
  if (!target) throw new Error('请指定新的目标目录');
  const resolved = path.resolve(target);
  const parent = await realpath(path.dirname(resolved));
  const destination = path.join(parent, path.basename(resolved));
  await absent(destination);
  await ensureSpace(parent, snapshot.totalBytes + 16 * 1024 * 1024);
  return {
    snapshotId: snapshot.id, target: destination,
    files: snapshot.entries.filter((entry) => entry.kind === 'file').length,
    bytes: snapshot.totalBytes, datasets: snapshot.datasets.map((root) => root.id),
    mode: '仅创建新目录；不安装技能、不改写助手数据、不执行脚本',
    excluded: snapshot.excluded.length,
    limitations: ['未提供覆盖、会话导入、多机同步或自动回滚。中断后的不完整目录会保留，并在状态文件中记录。']
  };
}

async function exclusiveWrite(file, content) {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(content); await handle.sync(); }
  finally { await handle.close(); }
}

export async function restoreSnapshot(snapshot, target, { apply = false, writeEntry } = {}) {
  const plan = await restorePlan(snapshot, target);
  if (!apply) throw new Error('请先查看 restore-plan；使用 --apply 执行新目录恢复');
  if (snapshot.format === 'assistant-workspace-snapshot-v3' && !writeEntry) throw new Error('流式快照需要已认证的数据源');
  // mkdir without recursive is the ownership reservation. Existing directories are never reused.
  await mkdir(plan.target, { mode: 0o700 });
  const statusFile = path.join(plan.target, '.awbackup-restore.json');
  const status = { runId: randomUUID(), snapshotId: snapshot.id, status: 'incomplete' };
  await exclusiveWrite(statusFile, JSON.stringify(status, null, 2));
  try {
    for (const dataset of plan.datasets) await mkdir(path.join(plan.target, dataset), { mode: 0o700 });
    const directories = snapshot.entries.filter((entry) => entry.kind === 'directory').sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    for (const entry of directories) await mkdir(path.join(plan.target, entry.dataset, ...entry.path.split('/')), { mode: 0o700 });
    for (const entry of snapshot.entries.filter((entry) => entry.kind === 'file')) {
      const file = path.join(plan.target, entry.dataset, ...entry.path.split('/'));
      if (writeEntry) await writeEntry(entry, file);
      else await exclusiveWrite(file, Buffer.from(entry.content, 'base64'));
    }
    await exclusiveWrite(path.join(plan.target, 'MIGRATION.md'), migrationDocument(snapshot));
    await exclusiveWrite(path.join(plan.target, 'MANIFEST.json'), JSON.stringify({ ...snapshot, entries: snapshot.entries.map(({ content, ...metadata }) => metadata) }, null, 2));
    await verifyRestored(snapshot, plan.target, { requireComplete: false });
    const handle = await open(statusFile, 'r+');
    try { await handle.truncate(0); await handle.writeFile(JSON.stringify({ ...status, status: 'complete' }, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    return { ...plan, status: '已恢复并校验', report: path.join(plan.target, 'MIGRATION.md') };
  } catch (error) {
    throw new Error(`恢复未完成，原始数据未覆盖；请保留或检查目标目录，不要作为完整恢复使用。原因: ${error.message}`);
  }
}

export async function verifyRestored(snapshot, target, { requireComplete = true } = {}) {
  validateSnapshot(snapshot);
  const root = path.resolve(target);
  // Verify every path component before reading. No scripts or hooks are executed.
  async function regular(file, directory = false) {
    const stat = await lstat(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) throw new Error('恢复路径类型变化或含链接');
  }
  await regular(root, true);
  if (requireComplete) {
    await regular(path.join(root, '.awbackup-restore.json'));
    const handle = await open(path.join(root, '.awbackup-restore.json'), 'r');
    try {
      const stat = await handle.stat();
      if (stat.size > 1024) throw new Error('恢复状态无效');
      const state = JSON.parse(await handle.readFile('utf8'));
      if (state.status !== 'complete' || state.snapshotId !== snapshot.id) throw new Error('恢复尚未完成或快照不匹配');
    } finally { await handle.close(); }
  }
  for (const dataset of snapshot.datasets) await regular(path.join(root, dataset.id), true);
  const expected = new Set(snapshot.entries.map((entry) => `${entry.dataset}/${entry.path}`));
  async function checkNames(directory, relative) {
    for (const name of await readdir(directory)) {
      const rel = `${relative}/${name}`;
      if (!expected.has(rel)) throw new Error('恢复目录出现未纳入快照的文件');
      const file = path.join(directory, name);
      const stat = await lstat(file);
      if (stat.isSymbolicLink()) throw new Error('恢复目录出现链接');
      if (stat.isDirectory()) await checkNames(file, rel);
    }
  }
  for (const dataset of snapshot.datasets) await checkNames(path.join(root, dataset.id), dataset.id);
  const directories = snapshot.entries.filter((entry) => entry.kind === 'directory').sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  for (const entry of directories) await regular(path.join(root, entry.dataset, ...entry.path.split('/')), true);
  for (const entry of snapshot.entries.filter((entry) => entry.kind === 'file')) {
    const file = path.join(root, entry.dataset, ...entry.path.split('/'));
    await regular(file);
    const metadata = await stableFile(file, { maxBytes: entry.size });
    if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('恢复文件内容校验失败');
  }
  return { status: '文件校验通过', snapshotId: snapshot.id, files: snapshot.entries.filter((entry) => entry.kind === 'file').length };
}
