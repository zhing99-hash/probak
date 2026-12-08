import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWorkbuddyFixture } from '../scripts/workbuddy-fixture.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { collectSnapshot } from '../src/snapshot.js';
import { validateSnapshot } from '../src/package.js';
import { summarizeWorkbuddy } from '../src/workbuddy.js';
import { checkEnvironment } from '../src/environment-check.js';
import { executeDesktopRequest } from '../src/desktop-service.js';
import { databaseSignature } from '../src/sqlite-snapshot.js';

const PASSWORD = 'workbuddy-fixture-password-123';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-workbuddy-'));
  const f = await createWorkbuddyFixture(base);
  t.after(async () => {
    f.close(); assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('awb-workbuddy-'));
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return { ...f, base, output: path.join(base, 'workbuddy.awbackup') };
}
const options = (f) => ({ project: f.project, workbuddyHome: f.home, workbuddyVersion: '5.12.3', output: f.output, quiescent: true });

test('WorkBuddy 加密归档包含提交 WAL、会话、项目产物与技能，独立恢复保留原始关联', async (t) => {
  const f = await setup(t), originalDb = await readFile(f.database), originalWal = await readFile(f.database + '-wal');
  assert.ok(originalWal.length > 0);
  const { snapshot } = await createStreamBackup(options(f), PASSWORD);
  assert.deepEqual(await readFile(f.database), originalDb); assert.deepEqual(await readFile(f.database + '-wal'), originalWal);
  assert.equal(snapshot.workbuddy.sourceVersion, '5.12.3'); assert.equal(snapshot.workbuddy.versionEvidence, 'user-declared');
  assert.equal(snapshot.workbuddy.database.unrecognizedTables, 1);
  for (const name of ['settings.json', 'keyblob', 'storage', 'workbuddy.db-wal', 'workbuddy.db-shm']) {
    assert.ok(snapshot.excluded.some((entry) => entry.dataset === 'workbuddy' && entry.path === name), name);
    assert.ok(!snapshot.entries.some((entry) => entry.dataset === 'workbuddy' && entry.path === name), name);
  }
  const encrypted = await readFile(f.output);
  assert.ok(!encrypted.includes(Buffer.from('synthetic-private-dialogue'))); assert.ok(!encrypted.includes(Buffer.from('fixture-account')));
  const target = path.join(f.base, 'new-container');
  await withOpenedPackage(f.output, PASSWORD, async (prepared) => {
    await restoreSnapshot(prepared.snapshot, target, { apply: true, writeEntry: prepared.writeEntry });
    assert.equal((await verifyRestored(prepared.snapshot, target)).status, '文件校验通过');
    const report = summarizeWorkbuddy(prepared.snapshot);
    assert.equal(report.nativeResume, 'unverified'); assert.equal(report.transcriptCandidates, 1); assert.equal(report.databaseSnapshots, 1);
    assert.ok(!JSON.stringify(report).includes('fixture-account')); assert.ok(!JSON.stringify(report).includes('synthetic-private-dialogue'));
    const environment = await checkEnvironment(prepared.snapshot, { targetSkills: path.join(target, 'workbuddy', 'skills') });
    assert.match(environment.skills.find((item) => item.dataset === 'workbuddy').status, /范围内一致/);
  });
  const restored = new DatabaseSync(path.join(target, 'workbuddy', 'workbuddy.db'), { readOnly: true });
  try {
    const session = restored.prepare('SELECT cwd, user_id FROM sessions').get();
    assert.equal(session.cwd, f.project); assert.equal(session.user_id, 'fixture-account');
    assert.equal(restored.prepare('SELECT data FROM future_unknown_table').get().data, 'synthetic opaque data');
    assert.equal(restored.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(restored.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { restored.close(); }
  assert.equal(await readFile(path.join(target, 'workbuddy', 'workspace', 'fixture-output', '产物.txt'), 'utf8'), 'synthetic generated project output');
  assert.deepEqual(await readFile(path.join(target, 'workbuddy', 'blobs', 'fixture-attachment.bin')), Buffer.from([0, 1, 127, 255]));
  assert.equal(await readFile(path.join(target, 'project', '未提交.txt'), 'utf8'), 'unfinished project work');
  const migration = await readFile(path.join(target, 'MIGRATION.md'), 'utf8');
  assert.match(migration, /workbuddy\//); assert.match(migration, /自动化定义/); assert.match(migration, /未读取 settings.json/);
});

test('WorkBuddy 版本声明、流式入口、主库和最低结构门禁在发布前拒绝', async (t) => {
  const f = await setup(t);
  await assert.rejects(createStreamBackup({ ...options(f), workbuddyVersion: undefined }, PASSWORD), /5.12.3/);
  await assert.rejects(createStreamBackup({ ...options(f), workbuddyVersion: '5.13.0' }, PASSWORD), /其他版本/);
  await assert.rejects(createStreamBackup({ ...options(f), workbuddyHome: undefined }, PASSWORD), /同时选择/);
  await assert.rejects(collectSnapshot(options(f)), /流式/);
  await assert.rejects(createStreamBackup({ ...options(f), quiescent: false }, PASSWORD), /关闭/);
  const missing = path.join(f.base, 'empty-home'); await mkdir(missing);
  await assert.rejects(createStreamBackup({ ...options(f), workbuddyHome: missing }, PASSWORD), /ENOENT/);
  f.close(); await writeFile(f.database, 'not a database');
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /database|数据库/);
  await rm(f.database); const malformed = new DatabaseSync(f.database);
  malformed.exec('CREATE TABLE sessions(id TEXT); CREATE TABLE workspaces(path TEXT)'); malformed.close();
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /索引结构/);
  assert.ok(!(await readdir(f.base)).some((name) => name.endsWith('.awbackup') || name.includes('.partial')));
});

test('关闭的 WAL 索引首次读取产生空 WAL 不误报，后续真实提交仍改变签名', async (t) => {
  const f = await setup(t); f.close();
  await assert.rejects(readFile(f.database + '-wal'), /ENOENT/);
  const before = await databaseSignature(f.database), bytes = await readFile(f.database);
  await createStreamBackup(options(f), PASSWORD);
  assert.equal(await databaseSignature(f.database), before);
  assert.deepEqual(await readFile(f.database), bytes);
  const writer = new DatabaseSync(f.database);
  try {
    writer.exec("INSERT INTO future_unknown_table VALUES ('new real commit')");
    assert.notEqual(await databaseSignature(f.database), before);
    assert.ok((await readFile(f.database + '-wal')).length > 0);
  } finally { writer.close(); }
});

test('WorkBuddy 不跟随技能链接，拒绝嵌套未适配数据库与重叠目录', async (t) => {
  const f = await setup(t), outside = path.join(f.base, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'secret'), 'outside-secret');
  await symlink(outside, path.join(f.home, 'skills', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const { snapshot } = await createStreamBackup(options(f), PASSWORD);
  assert.ok(snapshot.excluded.some((entry) => entry.dataset === 'workbuddy' && entry.path === 'skills/linked'));
  assert.ok(!JSON.stringify(snapshot).includes('outside-secret'));
  await assert.rejects(createStreamBackup({ ...options(f), project: f.home, output: path.join(f.base, 'overlap.awbackup') }, PASSWORD), /重叠/);
  await writeFile(path.join(f.home, 'workspace', 'live.db'), 'database');
  await assert.rejects(createStreamBackup({ ...options(f), output: path.join(f.base, 'nested.awbackup') }, PASSWORD), /未适配/);
});

test('WorkBuddy 清单拒绝旧格式伪装、缺失快照标记、凭据根文件与错误能力声明', async (t) => {
  const f = await setup(t), { snapshot } = await createStreamBackup(options(f), PASSWORD);
  const change = (mutate) => { const copy = structuredClone(snapshot); mutate(copy); return copy; };
  assert.throws(() => validateSnapshot(change((s) => { s.format = 'assistant-workspace-snapshot-v2'; })), /清单/);
  assert.throws(() => validateSnapshot(change((s) => { delete s.workbuddy; })), /WorkBuddy/);
  assert.throws(() => validateSnapshot(change((s) => { s.workbuddy.nativeResume = 'verified'; })), /WorkBuddy/);
  assert.throws(() => validateSnapshot(change((s) => { s.workbuddy.database.unrecognizedTables = 999; })), /WorkBuddy/);
  assert.throws(() => validateSnapshot(change((s) => { delete s.entries.find((x) => x.dataset === 'workbuddy' && x.path === 'workbuddy.db').capture; })), /清单/);
  assert.throws(() => validateSnapshot(change((s) => { s.entries.find((x) => x.dataset === 'workbuddy' && x.path === 'workbuddy.db').path = 'auth.json'; })), /清单/);
  assert.throws(() => validateSnapshot(change((s) => { s.datasets = s.datasets.filter((x) => x.id !== 'workbuddy'); s.entries = s.entries.filter((x) => x.dataset !== 'workbuddy'); })), /清单/);
});

test('SQLite 共享内存链接在打开 WorkBuddy 主库前拒绝，外部内容保持不变', async (t) => {
  const f = await setup(t); f.close();
  const externalRoot = path.join(f.base, 'outside-shm'); await mkdir(externalRoot);
  const outside = path.join(externalRoot, 'marker'); await writeFile(outside, 'must remain unchanged');
  // Windows junctions exercise reparse-point rejection without requiring file-symlink privileges.
  await symlink(process.platform === 'win32' ? externalRoot : outside, f.database + '-shm', process.platform === 'win32' ? 'junction' : undefined);
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /共享内存/);
  assert.equal(await readFile(outside, 'utf8'), 'must remain unchanged');
  assert.ok(!(await readdir(f.base)).some((name) => name.endsWith('.awbackup')));
});

test('WorkBuddy CLI 备份、报告、预览、新目录恢复和校验贯通', async (t) => {
  const f = await setup(t), target = path.join(f.base, 'cli-恢复');
  const invoke = (args) => spawnSync(process.execPath, [CLI, ...args, '--password-stdin'], { input: PASSWORD + '\n', encoding: 'utf8', timeout: 30000, windowsHide: true });
  let result = invoke(['backup', '--project', f.project, '--workbuddy-home', f.home, '--workbuddy-version', '5.12.3', '--output', f.output, '--quiescent']);
  assert.equal(result.status, 0, result.stderr);
  result = invoke(['workbuddy-report', '--package', f.output]); assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).nativeResume, 'unverified'); assert.ok(!result.stdout.includes('synthetic-private-dialogue'));
  result = invoke(['restore-plan', '--package', f.output, '--target', target]); assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).datasets.includes('workbuddy'));
  result = invoke(['restore', '--package', f.output, '--target', target, '--apply']); assert.equal(result.status, 0, result.stderr);
  result = invoke(['verify', '--package', f.output, '--target', target]); assert.equal(result.status, 0, result.stderr);
});

test('桌面服务可备份、报告并按绑定预览隔离恢复 WorkBuddy 包', async (t) => {
  const f = await setup(t), target = path.join(f.base, 'desktop-target');
  const backup = await executeDesktopRequest({ operation: 'backup', ...options(f), password: PASSWORD, confirmPassword: PASSWORD });
  assert.equal(backup.ok, true);
  const selection = { packageFile: f.output, password: PASSWORD };
  const report = await executeDesktopRequest({ ...selection, operation: 'workbuddy-report' });
  assert.match(report.summary, /尚未原生导入/); assert.match(report.summary, /未知表：1/);
  const preview = await executeDesktopRequest({ ...selection, operation: 'restore-preview', target });
  const restored = await executeDesktopRequest({ ...selection, operation: 'restore', target, previewToken: preview.previewToken, approved: true, quiescent: true });
  assert.match(restored.summary, /已恢复并校验/);
});
