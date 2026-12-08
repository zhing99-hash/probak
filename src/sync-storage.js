import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson } from './sync-files.js';
import { validateSyncState, UUID, allowedProjectFile, diffFiles } from './sync-model.js';

export const STATE_FILE = '.awbackup-sync.json';
export const LOCK_FILE = '.awbackup-sync.lock';
export const HISTORY_DIR = '.awbackup-sync-history';

export async function readState(root) { return validateSyncState(await readJson(path.join(root, STATE_FILE), 64 * 1024 * 1024), root); }
export async function saveState(root, state, exclusive = false) { validateSyncState(state, root); await writeJson(path.join(root, STATE_FILE), state, { exclusive }); }

export async function readLock(root) {
  try {
    const value = await readJson(path.join(root, LOCK_FILE), 4096);
    if (!UUID.test(value.runId) || !Number.isSafeInteger(value.pid) || value.pid <= 0 || value.root !== root) throw new Error('同步锁格式无效');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function noPending(root) {
  const lock = await readLock(root);
  if (lock) throw new Error(`存在未结束同步任务 ${lock.runId}；请先检查 sync-status / sync-recover`);
}

/** SQLite supplies an OS-released local mutex even if a recovery process crashes. */
export async function withWorkspaceMutex(root, state, callback) {
  const { DatabaseSync } = await import('node:sqlite');
  const file = path.join(root, '.awbackup-sync-mutex.sqlite');
  let created = false;
  try { const reservation = await open(file, 'wx', 0o600); await reservation.close(); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('本地同步互斥文件类型无效');
  if (created) {
    const initial = new DatabaseSync(file, { allowExtension: false, defensive: true });
    try {
      initial.exec('CREATE TABLE awb_mutex(workspace_id TEXT NOT NULL, bound_path TEXT NOT NULL)');
      initial.prepare('INSERT INTO awb_mutex VALUES(?, ?)').run(state.workspaceId, root);
    } finally { initial.close(); }
  }
  const check = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: 0, defensive: true });
  try {
    const rows = check.prepare('SELECT workspace_id, bound_path FROM awb_mutex').all();
    if (rows.length !== 1 || rows[0].workspace_id !== state.workspaceId || rows[0].bound_path !== root) throw new Error('同步互斥文件归属无效');
  } finally { check.close(); }
  const guard = new DatabaseSync(file, { allowExtension: false, timeout: 0, defensive: true });
  let acquired = false;
  try {
    try { guard.exec('BEGIN IMMEDIATE'); acquired = true; }
    catch { throw new Error('另一个同步或恢复进程正在操作此工作目录'); }
    return await callback();
  } finally { try { if (acquired) guard.exec('ROLLBACK'); } finally { guard.close(); } }
}

export async function withSyncLock(root, kind, callback, { runId = randomUUID() } = {}) {
  if (!UUID.test(runId)) throw new Error('任务 UUID 无效');
  if (kind !== 'init') return withWorkspaceMutex(root, await readState(root), () => ownedSyncLock(root, kind, callback, runId));
  return ownedSyncLock(root, kind, callback, runId);
}

async function ownedSyncLock(root, kind, callback, runId) {
  const lock = { runId, pid: process.pid, root, kind, createdAt: new Date().toISOString() };
  const context = { ...lock, keep: false };
  await writeJson(path.join(root, LOCK_FILE), lock, { exclusive: true });
  try { return await callback(context); }
  finally {
    if (!context.keep) {
      const current = await readLock(root);
      if (current?.runId === lock.runId) await unlink(path.join(root, LOCK_FILE));
    }
  }
}

export async function historyRoot(root, state, { create = false } = {}) {
  const directory = path.join(root, HISTORY_DIR);
  let created = false;
  try { if (create) { await mkdir(directory, { mode: 0o700 }); created = true; } }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('同步历史目录不安全');
  const owner = { workspaceId: state.workspaceId, root };
  if (created) await writeJson(path.join(directory, '.owner.json'), owner, { exclusive: true });
  const actual = await readJson(path.join(directory, '.owner.json'), 4096);
  if (actual.workspaceId !== state.workspaceId || actual.root !== root) throw new Error('同步历史目录归属不匹配');
  return directory;
}

export async function createJournal(root, state, context, details) {
  const parent = await historyRoot(root, state, { create: true });
  const directory = path.join(parent, context.runId);
  await mkdir(directory, { mode: 0o700 });
  const journal = { format: 'assistant-project-journal-v1', runId: context.runId, root, workspaceId: state.workspaceId,
    kind: context.kind, status: 'prepared', createdAt: new Date().toISOString(), previousState: state, ...details };
  await writeJson(path.join(directory, 'journal.json'), journal, { exclusive: true });
  return { journal, directory };
}

export async function saveJournal(directory, journal) { await writeJson(path.join(directory, 'journal.json'), journal); }

export async function loadJournal(root, runId, state) {
  if (!UUID.test(runId)) throw new Error('任务 UUID 无效');
  const parent = await historyRoot(root, state);
  const directory = path.join(parent, runId);
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('任务目录无效');
  const journal = await readJson(path.join(directory, 'journal.json'), 64 * 1024 * 1024);
  if (journal.format !== 'assistant-project-journal-v1' || journal.runId !== runId || journal.root !== root || journal.workspaceId !== state.workspaceId ||
      !['import', 'export'].includes(journal.kind) || !['prepared', 'applying', 'package-ready', 'committed', 'rolled-back', 'rolling-back', 'needs-recovery'].includes(journal.status)) throw new Error('同步日志无效');
  validateSyncState(journal.previousState, root);
  if (journal.nextState) validateSyncState(journal.nextState, root);
  if (journal.previousState.workspaceId !== state.workspaceId || journal.previousState.groupId !== state.groupId ||
      journal.nextState && (journal.nextState.workspaceId !== state.workspaceId || journal.nextState.groupId !== state.groupId || journal.nextState.deviceId !== state.deviceId)) throw new Error('日志归属不匹配');
  if (journal.kind === 'import') {
    if (!Array.isArray(journal.changes) || journal.changes.length > 200000 || !journal.nextState) throw new Error('同步变更日志无效');
    for (const change of journal.changes) {
      if (!allowedProjectFile(change.path) || !change.before && !change.after) throw new Error('同步日志路径无效');
    }
    if (JSON.stringify(journal.changes) !== JSON.stringify(diffFiles(journal.previousState.baseline.files, journal.nextState.baseline.files))) throw new Error('日志变更与基线不匹配');
    const paths = new Set(journal.changes.map((change) => change.path));
    if (journal.rollbackPaths !== undefined && (!Array.isArray(journal.rollbackPaths) || new Set(journal.rollbackPaths).size !== journal.rollbackPaths.length ||
        journal.rollbackPaths.some((value) => !paths.has(value)))) throw new Error('撤销范围与日志不匹配');
  }
  return { journal, directory };
}

export async function journalFile(directory, side, relative, { create = false } = {}) {
  if (!['before', 'after'].includes(side) || !allowedProjectFile(relative)) throw new Error('事务文件路径无效');
  let current = directory;
  for (const part of [side, ...relative.split('/').slice(0, -1)]) {
    current = path.join(current, part);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      if (!create || error.code !== 'ENOENT') throw error;
      await mkdir(current, { mode: 0o700 }); stat = await lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('事务副本路径含链接或类型错误');
  }
  const file = path.join(directory, side, ...relative.split('/'));
  try { const stat = await lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('事务副本不是普通文件'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return file;
}
