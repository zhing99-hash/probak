import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snapshotSqlite } from '../src/sqlite-snapshot.js';
import { collectSnapshot, digest } from '../src/snapshot.js';
import { summarizeCodex } from '../src/codex.js';
import { writePackage, readPackage, encodePackage, decodePackage, validateSnapshot } from '../src/package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';

const PASSWORD = 'codex-test-password-123';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-codex-'));
  const project = path.join(base, 'project');
  const home = path.join(base, '.codex');
  await mkdir(project);
  await mkdir(path.join(home, 'sessions'), { recursive: true });
  await mkdir(path.join(home, 'skills', 'sample'), { recursive: true });
  await writeFile(path.join(project, 'README.md'), '# fixture');
  await writeFile(path.join(home, 'sessions', 'one.jsonl'), [
    { type: 'session_meta', payload: { id: 'fixture-session', cwd: project } },
    { type: 'event_msg', payload: { message: 'private dialogue content' } }
  ].map((item) => JSON.stringify(item)).join('\n') + '\n');
  await writeFile(path.join(home, 'skills', 'sample', 'SKILL.md'), '# Test Skill');
  await writeFile(path.join(home, 'config.toml'), 'api_key = "secret"');
  await writeFile(path.join(home, 'auth.json'), '{"token":"secret"}');
  await writeFile(path.join(home, 'logs_2.sqlite'), 'not selected');
  const dbPath = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT); INSERT INTO threads VALUES ('committed-in-wal', 'old-path');");
  t.after(async () => {
    db.close();
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-codex-'));
    await rm(resolved, { recursive: true, force: true });
  });
  return { base, project, home, dbPath, db };
}

test('SQLite 在线快照包含未 checkpoint 的已提交 WAL 内容且不改写主库和 WAL', async (t) => {
  const f = await fixture(t);
  const source = await readFile(f.dbPath);
  const wal = await readFile(`${f.dbPath}-wal`);
  assert.ok(wal.length > 0);
  const { content } = await snapshotSqlite(f.dbPath);
  assert.deepEqual(await readFile(f.dbPath), source);
  assert.deepEqual(await readFile(`${f.dbPath}-wal`), wal);
  const restored = path.join(f.base, 'standalone.sqlite');
  await writeFile(restored, content);
  const db = new DatabaseSync(restored, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT id FROM threads').get().id, 'committed-in-wal');
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { db.close(); }
});

test('Codex 白名单、加密往返和隔离恢复保留会话、技能与独立数据库', async (t) => {
  const f = await fixture(t);
  const output = path.join(f.base, 'codex.awbackup');
  const snapshot = await collectSnapshot({ project: f.project, codexHome: f.home, output, quiescent: true });
  assert.equal(snapshot.format, 'assistant-workspace-snapshot-v2');
  assert.equal(snapshot.entries.find((entry) => entry.path === 'state_5.sqlite').capture, 'sqlite-online-backup-v1');
  for (const name of ['config.toml', 'auth.json', 'logs_2.sqlite', 'state_5.sqlite-wal', 'state_5.sqlite-shm']) {
    assert.ok(snapshot.excluded.some((entry) => entry.path === name));
    assert.ok(!snapshot.entries.some((entry) => entry.path === name));
  }
  await writePackage(output, snapshot, PASSWORD);
  assert.ok(!(await readFile(output)).includes(Buffer.from('private dialogue content')));
  const parsed = await readPackage(output, PASSWORD);
  const summary = summarizeCodex(parsed);
  assert.equal(summary.transcriptFiles, 1);
  assert.equal(summary.readableJsonlFiles, 1);
  assert.equal(summary.metadataRecords, 1);
  assert.equal(summary.databaseSnapshots, 1);
  assert.equal(summary.nativeResume, '未验证');
  assert.ok(!JSON.stringify(summary).includes('private dialogue content'));
  const target = path.join(f.base, 'restored');
  await restoreSnapshot(parsed, target, { apply: true });
  assert.equal((await verifyRestored(parsed, target)).status, '文件校验通过');
  const db = new DatabaseSync(path.join(target, 'codex', 'state_5.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT id FROM threads').get().id, 'committed-in-wal'); }
  finally { db.close(); }
  assert.ok((await readFile(path.join(target, 'MIGRATION.md'), 'utf8')).includes('codex/'));
  assert.deepEqual((await readdir(path.join(target, 'codex'))).sort(), ['sessions', 'skills', 'state_5.sqlite']);
});

test('归档报告标识损坏 JSONL，但不把可解析归档标记为原生可继续', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.home, 'sessions', 'broken.jsonl'), '{"type":"event_msg"}\n{bad\n');
  const snapshot = await collectSnapshot({ project: f.project, codexHome: f.home, quiescent: true });
  const report = summarizeCodex(snapshot);
  assert.equal(report.readableJsonlFiles, 1);
  assert.equal(report.malformedOrEmptyFiles, 1);
  assert.equal(report.nativeResume, '未验证');
});

test('不复制缺失或未选主库对应的 WAL 文件，不跟随 Codex 内的目录链接', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.base, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'secret'), 'external-secret');
  await symlink(outside, path.join(f.home, 'attachments'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(f.home, 'state_99.sqlite-wal'), 'orphan-wal');
  const snapshot = await collectSnapshot({ project: f.project, codexHome: f.home, quiescent: true });
  assert.ok(snapshot.excluded.some((x) => x.path === 'attachments'));
  assert.ok(snapshot.excluded.some((x) => x.path === 'state_99.sqlite-wal'));
  assert.ok(!JSON.stringify(snapshot).includes('external-secret'));
});

test('非 SQLite 的白名单数据库和数据库符号链接拒绝快照', async (t) => {
  const f = await fixture(t);
  const invalid = path.join(f.base, 'invalid.sqlite');
  await writeFile(invalid, 'invalid');
  await assert.rejects(snapshotSqlite(invalid));
  // Directory junction also verifies the regular-file guard on Windows without symlink privileges.
  const linked = path.join(f.base, 'linked.sqlite');
  await symlink(f.home, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(snapshotSqlite(linked), /普通文件/);
});

test('v1 项目包仍可读取，Codex 及快照标记不允许冒充 v1', async (t) => {
  const f = await fixture(t);
  const snapshot = await collectSnapshot({ project: f.project, quiescent: true });
  snapshot.format = 'assistant-workspace-snapshot-v1';
  const parsed = await decodePackage(await encodePackage(snapshot, PASSWORD), PASSWORD);
  assert.equal(parsed.format, 'assistant-workspace-snapshot-v1');
  snapshot.datasets.push({ id: 'codex', source: f.home });
  assert.throws(() => validateSnapshot(snapshot));
  snapshot.datasets.pop();
  snapshot.entries.find((entry) => entry.kind === 'file').capture = 'sqlite-online-backup-v1';
  assert.throws(() => validateSnapshot(snapshot));
});

test('CLI Codex 归档报告不输出对话正文', async (t) => {
  const f = await fixture(t);
  const output = path.join(f.base, 'cli.awbackup');
  function run(args) {
    return spawnSync(process.execPath, [CLI, ...args, '--password-stdin'], { input: `${PASSWORD}\n`, encoding: 'utf8' });
  }
  const backup = run(['backup', '--project', f.project, '--codex-home', f.home, '--output', output, '--quiescent']);
  assert.equal(backup.status, 0, backup.stderr);
  const report = run(['codex-report', '--package', output]);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).databaseSnapshots, 1);
  assert.ok(!report.stdout.includes('private dialogue content'));
  assert.equal(digest(await readFile(path.join(f.project, 'README.md'))), digest(Buffer.from('# fixture')));
});
