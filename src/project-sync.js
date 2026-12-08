import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { verifyRestored } from './restore.js';
import { collectSnapshot } from './snapshot.js';
import { writeStreamPackage } from './stream-package.js';
import { withPrivateTemp } from './temp.js';
import { STREAM_LIMITS } from './limits.js';
import { ensureSpace } from './space.js';
import { stableFile } from './file-io.js';
import { SYNC_SCOPE, projectFiles, projectDigest, diffFiles, nextState, validateLineage, validateSyncState, fileKey } from './sync-model.js';
import { workspaceRoot, scanProject, safeProjectPath, fileMatches, replaceProjectFile } from './sync-files.js';
import { LOCK_FILE, readState, saveState, readLock, noPending, withSyncLock, withWorkspaceMutex, createJournal, saveJournal, loadJournal, journalFile } from './sync-storage.js';

const quiet = (value) => { if (!value) throw new Error('请关闭所有项目写入程序，并使用 --quiescent 确认'); };
const baselineMatches = (state, other) => state.baseline.id === other.baseline.id && state.baseline.digest === other.baseline.digest;

export async function initializeSync(prepared, { workspace, quiescent }) {
  quiet(quiescent);
  const root = await workspaceRoot(workspace);
  await noPending(root);
  return withSyncLock(root, 'init', async () => {
    await verifyRestored(prepared.snapshot, root);
    const files = projectFiles(prepared.snapshot);
    const state = { format: 'assistant-project-sync-v1', scope: SYNC_SCOPE, workspaceId: randomUUID(), deviceId: randomUUID(), boundPath: root,
      groupId: prepared.snapshot.sync?.groupId || prepared.snapshot.id, ancestors: prepared.snapshot.sync?.ancestors || [],
      baseline: { id: prepared.snapshot.id, digest: projectDigest(files), files } };
    validateSyncState(state, root);
    await saveState(root, state, true);
    return { status: '项目轮换基线已建立', workspace: root, groupId: state.groupId, baseline: state.baseline.id, scope: SYNC_SCOPE };
  });
}

export async function syncStatus({ workspace }) {
  const root = await workspaceRoot(workspace);
  const lock = await readLock(root);
  if (lock) return { status: '存在未结束任务，停止新的同步写入', runId: lock.runId, pid: lock.pid, kind: lock.kind };
  const state = await readState(root), current = await scanProject(root);
  const changes = diffFiles(state.baseline.files, current.files);
  return { status: changes.length ? '本机有未导出修改' : '项目文件与本机基线一致', workspace: root, groupId: state.groupId,
    baseline: state.baseline.id, localChanges: changes, preservedExcluded: current.excluded, scope: SYNC_SCOPE };
}

async function buildPlan(snapshot, root, state) {
  if (!snapshot.sync) throw new Error('传入包没有项目轮换元数据；请使用 sync-export');
  validateLineage(snapshot.sync, snapshot.id);
  if (snapshot.sync.groupId !== state.groupId) throw new Error('传入包属于不同同步组，不能覆盖本项目');
  const files = projectFiles(snapshot), digest = projectDigest(files), current = await scanProject(root);
  const local = diffFiles(state.baseline.files, current.files);
  const changes = diffFiles(state.baseline.files, files);
  const reasons = [];
  let status = 'ready';
  if (snapshot.id === state.baseline.id) {
    if (digest !== state.baseline.digest) reasons.push('相同快照 ID 对应不同内容，拒绝使用');
    else status = 'duplicate';
  } else if (state.ancestors.some((ancestor) => ancestor.id === snapshot.id)) reasons.push('传入包早于本机基线，禁止旧包覆盖');
  else {
    const ancestor = snapshot.sync.ancestors.find((ancestor) => ancestor.id === state.baseline.id);
    if (!ancestor || ancestor.digest !== state.baseline.digest) reasons.push('传入包未继承本机基线或基线内容不一致，可能已发生分叉');
    if (local.length) reasons.push('本机有未导出修改；不自动合并或覆盖');
    for (const change of changes) {
      try { await safeProjectPath(root, change.path); }
      catch { reasons.push('存在文件/目录类型替换或链接路径；需使用新目录恢复'); break; }
    }
  }
  if (reasons.length) status = 'blocked';
  return { status, groupId: state.groupId, baseline: state.baseline.id, incoming: snapshot.id, scope: SYNC_SCOPE,
    changes: status === 'duplicate' ? [] : changes, localChanges: local, reasons, preservedExcluded: current.excluded,
    deletions: status === 'duplicate' ? 0 : changes.filter((change) => change.action === 'delete').length,
    directoryPolicy: '仅同步纳入范围的普通文件；不删除目录，不同步空目录或仅大小写改名', currentDigest: current.digest };
}

export async function syncPlan(prepared, { workspace }) {
  const root = await workspaceRoot(workspace);
  await noPending(root);
  return buildPlan(prepared.snapshot, root, await readState(root));
}

async function restoreBefore(root, directory, journal, onlyPaths) {
  const changes = onlyPaths ? journal.changes.filter((change) => onlyPaths.has(change.path)) : journal.changes;
  // Check every affected file first so conflicts do not cause a partial rollback.
  for (const change of changes) {
    const before = await fileMatches(root, change.path, change.before);
    const after = await fileMatches(root, change.path, change.after);
    if (!before && !after) throw new Error('检测到同步之后的额外修改，不能自动撤销；副本仍保留');
    if (!before && change.before) {
      const source = await journalFile(directory, 'before', change.path);
      const metadata = await stableFile(source, { maxBytes: STREAM_LIMITS.fileBytes });
      if (metadata.size !== change.before.size || metadata.sha256 !== change.before.sha256) throw new Error('恢复副本损坏，不能自动撤销');
    }
  }
  for (const change of [...changes].reverse()) {
    if (await fileMatches(root, change.path, change.before)) continue;
    const source = change.before ? await journalFile(directory, 'before', change.path) : null;
    await replaceProjectFile(root, change.path, change.after, change.before, source, directory);
  }
  await saveState(root, journal.previousState);
  journal.status = 'rolled-back';
  await saveJournal(directory, journal);
}

export async function exportSync({ workspace, output, quiescent, onStep }, password) {
  quiet(quiescent);
  if (!output) throw new Error('请指定导出包位置');
  const root = await workspaceRoot(workspace);
  await noPending(root);
  return withSyncLock(root, 'export', async (context) => {
    const state = await readState(root);
    if (state.ancestors.length >= 1024) throw new Error('轮换链已达上限；需从完整备份重新建立同步组');
    const transaction = await createJournal(root, state, context, { output: path.resolve(output) });
    const { journal, directory } = transaction;
    try {
      return await withPrivateTemp(async (stagingRoot) => {
        const snapshot = await collectSnapshot({ project: path.join(root, 'project'), output, quiescent: true, stagingRoot });
        snapshot.sync = { format: 'assistant-project-lineage-v1', scope: SYNC_SCOPE, groupId: state.groupId, deviceId: state.deviceId,
          ancestors: [...state.ancestors, { id: state.baseline.id, digest: state.baseline.digest }] };
        snapshot.capabilities.sync = '项目文件轮换；不含助手运行数据';
        journal.nextState = nextState(state, snapshot);
        await saveJournal(directory, journal);
        await onStep?.('prepared', context.runId);
        const published = await writeStreamPackage(output, snapshot, stagingRoot, password);
        journal.status = 'package-ready'; await saveJournal(directory, journal);
        await onStep?.('package-ready', context.runId);
        await saveState(root, journal.nextState);
        await onStep?.('state-saved', context.runId);
        journal.status = 'committed'; await saveJournal(directory, journal);
        return { status: '项目轮换包已导出并推进本机基线', output: published, runId: context.runId, snapshotId: snapshot.id,
          groupId: state.groupId, scope: SYNC_SCOPE, note: '仅成功完成的包可交接；导出后继续修改会被识别为本机变化。' };
      });
    } catch (error) {
      try { await saveState(root, state); journal.status = 'rolled-back'; await saveJournal(directory, journal); }
      catch { context.keep = true; }
      throw new Error(`项目导出未完成；可能已产生包文件，请勿交接，源项目未改写。任务 ${context.runId}。原因: ${error.message}`);
    }
  });
}

export async function importSync(prepared, { workspace, apply, allowDelete = false, quiescent, onStep, expectedPlan }) {
  if (!apply) throw new Error('请先查看 sync-plan，再使用 --apply');
  quiet(quiescent);
  const root = await workspaceRoot(workspace);
  await noPending(root);
  return withSyncLock(root, 'import', async (context) => {
    const state = await readState(root), plan = await buildPlan(prepared.snapshot, root, state);
    if (expectedPlan && JSON.stringify(plan) !== JSON.stringify(expectedPlan)) throw new Error('项目状态在预览后变化，请重新预览；未写入项目');
    if (plan.status === 'blocked') throw new Error('同步被阻止：' + plan.reasons.join('；'));
    if (plan.status === 'duplicate') return { ...plan, note: '重复包未写入项目，本机修改保持不变' };
    if (plan.deletions && !allowDelete) throw new Error('计划包含文件删除；审阅后使用 --allow-delete 明确确认');
    const next = nextState(state, prepared.snapshot);
    await ensureSpace(root, plan.changes.reduce((sum, change) => sum + (change.before?.size || 0) + (change.after?.size || 0), 0) * 2 + 64 * 1024 * 1024);
    const { journal, directory } = await createJournal(root, state, context, { nextState: next, changes: plan.changes });
    const written = new Set();
    const incomingFiles = new Map(prepared.snapshot.entries.filter((entry) => entry.dataset === 'project' && entry.kind === 'file').map((entry) => [fileKey(entry.path), entry]));
    try {
      for (const change of journal.changes) {
        if (change.before) {
          const source = await safeProjectPath(root, change.path);
          const target = await journalFile(directory, 'before', change.path, { create: true });
          const metadata = await stableFile(source, { destination: target, maxBytes: STREAM_LIMITS.fileBytes });
          if (metadata.size !== change.before.size || metadata.sha256 !== change.before.sha256) throw new Error('保存恢复副本时发现文件变化');
        }
        if (change.after) {
          const target = await journalFile(directory, 'after', change.path, { create: true });
          const entry = incomingFiles.get(fileKey(change.after.path));
          if (!prepared.writeEntry) throw new Error('项目同步导入要求流式包');
          await prepared.writeEntry(entry, target);
        }
      }
      if ((await scanProject(root)).digest !== plan.currentDigest) throw new Error('准备事务期间项目发生变化');
      await onStep?.('prepared', context.runId);
      journal.status = 'applying'; await saveJournal(directory, journal);
      for (const change of journal.changes) {
        const source = change.after ? await journalFile(directory, 'after', change.path) : null;
        await replaceProjectFile(root, change.path, change.before, change.after, source, directory);
        written.add(change.path);
        await onStep?.('file-written', context.runId);
      }
      if ((await scanProject(root)).digest !== next.baseline.digest) throw new Error('提交后项目校验不通过');
      await saveState(root, next);
      await onStep?.('state-saved', context.runId);
      journal.status = 'committed'; await saveJournal(directory, journal);
      return { status: '项目文件已同步并校验', runId: context.runId, snapshotId: prepared.snapshot.id,
        changes: plan.changes, preservedExcluded: plan.preservedExcluded, scope: SYNC_SCOPE, history: directory };
    } catch (error) {
      journal.rollbackPaths = [...written];
      try {
        journal.status = 'rolling-back'; await saveJournal(directory, journal);
        await restoreBefore(root, directory, journal, written);
      } catch { journal.status = 'needs-recovery'; context.keep = true; await saveJournal(directory, journal).catch(() => {}); }
      throw new Error(`同步失败；${context.keep ? '自动撤销受阻，保留副本并停止后续写入，请用 sync-recover 检查' : '已撤销本次写入'}。任务 ${context.runId}。原因: ${error.message}`);
    }
  });
}

export async function rollbackSync({ workspace, runId, apply, quiescent }) {
  if (!apply) throw new Error('回滚需使用 --apply，并确保没有后续工作');
  quiet(quiescent);
  const root = await workspaceRoot(workspace);
  await noPending(root);
  return withSyncLock(root, 'rollback', async (context) => {
    const state = await readState(root), { journal, directory } = await loadJournal(root, runId, state);
    if (journal.kind !== 'import' || journal.status !== 'committed' || !baselineMatches(state, journal.nextState)) throw new Error('只允许回滚当前基线对应的最近导入');
    if ((await scanProject(root)).digest !== state.baseline.digest) throw new Error('导入后已有新修改，不能覆盖；请先另行保存工作');
    journal.rollbackPaths = journal.changes.map((change) => change.path);
    journal.status = 'rolling-back'; await saveJournal(directory, journal);
    try { await restoreBefore(root, directory, journal); }
    catch (error) { context.keep = true; throw new Error(`回滚未完成，请使用 sync-recover。原因: ${error.message}`); }
    return { status: '本次项目导入已回滚，副本仍保留', runId, baseline: journal.previousState.baseline.id };
  }, { runId });
}

export async function recoverSync({ workspace, runId, apply, quiescent }) {
  if (!apply) throw new Error('恢复中断任务需使用 --apply');
  quiet(quiescent);
  const root = await workspaceRoot(workspace);
  return withWorkspaceMutex(root, await readState(root), async () => {
  const lock = await readLock(root);
  if (!lock || lock.runId !== runId) throw new Error('未找到匹配的待恢复同步锁');
  try { process.kill(lock.pid, 0); throw new Error('锁持有进程仍存在或 PID 已复用，不能接管'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  const state = await readState(root), { journal, directory } = await loadJournal(root, runId, state);
  if (!baselineMatches(state, journal.previousState) && (!journal.nextState || !baselineMatches(state, journal.nextState))) throw new Error('当前基线与日志不匹配，停止恢复');
  if (journal.status === 'committed') {
    if (!journal.nextState || !baselineMatches(state, journal.nextState)) throw new Error('已提交日志与当前基线不符');
  } else if (journal.status === 'rolled-back') {
    if (!baselineMatches(state, journal.previousState)) throw new Error('已撤销日志与当前基线不符');
  } else if (journal.status !== 'rolled-back') {
    if (journal.kind === 'import') {
      if (journal.status === 'prepared' && !baselineMatches(state, journal.previousState)) throw new Error('未开始写入的任务出现了异常基线，停止恢复');
      const paths = journal.status === 'prepared' ? new Set() : journal.rollbackPaths ? new Set(journal.rollbackPaths) : undefined;
      await restoreBefore(root, directory, journal, paths);
    }
    else {
      await saveState(root, journal.previousState);
      journal.status = 'rolled-back'; await saveJournal(directory, journal);
    }
  }
  const current = await readLock(root);
  if (current?.runId !== runId || current.pid !== lock.pid) throw new Error('恢复期间锁归属变化，未清除锁');
  await unlink(path.join(root, LOCK_FILE));
  return { status: journal.status === 'committed' ? '已提交任务的残留锁已清除，项目未改写' : '中断任务已撤销，历史副本保留', runId, scope: SYNC_SCOPE };
  });
}
