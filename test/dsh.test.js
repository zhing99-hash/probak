import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, symlink, copyFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDshFixture } from '../scripts/dsh-fixture.js';
import { createWorkbuddyFixture } from '../scripts/workbuddy-fixture.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { collectSnapshot } from '../src/snapshot.js';
import { validateSnapshot } from '../src/package.js';
import { summarizeDsh } from '../src/dsh.js';
import { executeDesktopRequest } from '../src/desktop-service.js';
import { checkEnvironment } from '../src/environment-check.js';

const PASSWORD = 'dsh-synthetic-password-123';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-dsh-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir())); assert.ok(path.basename(base).startsWith('awb-dsh-'));
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return { base, ...await createDshFixture(base), output: path.join(base, 'dsh.awbackup') };
}
const options = (f) => ({ project: f.project, skills: f.skills, dshHome: f.home, dshVersion: '0.2.2-rc.5', output: f.output, quiescent: true });
const restoredFile = (f, target, file) => path.join(target, 'dsh', path.relative(f.home, file));

test('DSH 多代原始与 Zstd 日志、附件对象及敏感别名原样加密往返', async (t) => {
  const f = await setup(t), before = await readFile(f.compressed);
  const { snapshot } = await createStreamBackup(options(f), PASSWORD);
  assert.deepEqual(await readFile(f.compressed), before);
  assert.equal(snapshot.dsh.sourceVersion, '0.2.2-rc.5'); assert.equal(snapshot.dsh.versionEvidence, 'user-declared');
  assert.ok(!JSON.stringify(snapshot).includes('fixture-profile-secret')); assert.ok(!JSON.stringify(snapshot).includes('fixture-root-credential-secret'));
  for (const name of ['profiles', 'storages', '.credentials.yaml']) {
    assert.ok(snapshot.excluded.some((x) => x.dataset === 'dsh' && x.path === name));
    assert.ok(!snapshot.entries.some((x) => x.dataset === 'dsh' && x.path === name));
  }
  assert.ok(snapshot.excluded.some((x) => x.path.endsWith('/session.lock')));
  assert.ok(snapshot.excluded.some((x) => x.path.endsWith('/session.v0.jsonl')));
  const encrypted = await readFile(f.output);
  for (const hidden of ['fixture-private-history', 'fixture-sensitive-attached-value', 'fixture-profile-secret']) assert.ok(!encrypted.includes(Buffer.from(hidden)));
  const target = path.join(f.base, '新恢复目录');
  await withOpenedPackage(f.output, PASSWORD, async (prepared) => {
    const report = summarizeDsh(prepared.snapshot);
    assert.equal(report.rawLogs, 2); assert.equal(report.compressedLogs, 1); assert.equal(report.sessionDirectories, 1);
    assert.deepEqual(report.generations, [0, 1, 3]); assert.equal(report.attachmentObjects, 3); assert.equal(report.attachmentAliases, 3);
    assert.equal(report.nativeResume, 'unverified'); assert.ok(!JSON.stringify(report).includes('fixture-session'));
    await restoreSnapshot(prepared.snapshot, target, { apply: true, writeEntry: prepared.writeEntry });
    assert.equal((await verifyRestored(prepared.snapshot, target)).status, '文件校验通过');
    const environment = await checkEnvironment(prepared.snapshot, { targetSkills: path.join(target, 'skills') });
    assert.match(environment.skills[0].status, /范围内一致/);
  });
  assert.deepEqual(await readFile(restoredFile(f, target, f.compressed)), before);
  assert.deepEqual(zstdDecompressSync(await readFile(restoredFile(f, target, f.compressed))), f.logicalBytes);
  for (const item of f.objects) for (const file of [item.file, ...item.aliases]) assert.deepEqual(await readFile(restoredFile(f, target, file)), item.bytes);
  assert.equal(await readFile(path.join(target, 'project', '未提交.txt'), 'utf8'), 'synthetic project output');
  const migration = await readFile(path.join(target, 'MIGRATION.md'), 'utf8');
  assert.match(migration, /dsh\//); assert.match(migration, /DSH profiles/); assert.match(migration, /原生加载/);
});

test('DSH 源版本、流式入口、规范会话路径与未来代际均在发布前检查', async (t) => {
  const f = await setup(t);
  await assert.rejects(createStreamBackup({ ...options(f), dshVersion: undefined }, PASSWORD), /0.2.2-rc.5/);
  await assert.rejects(createStreamBackup({ ...options(f), dshVersion: '0.2.3' }, PASSWORD), /其他版本/);
  await assert.rejects(createStreamBackup({ ...options(f), dshHome: undefined }, PASSWORD), /同时选择/);
  await assert.rejects(collectSnapshot(options(f)), /流式/);
  await assert.rejects(createStreamBackup({ ...options(f), quiescent: false }, PASSWORD), /关闭/);
  const empty = path.join(f.base, 'empty'); await mkdir(empty);
  await assert.rejects(createStreamBackup({ ...options(f), dshHome: empty }, PASSWORD), /规范 DSH/);
  await writeFile(path.join(f.session, 'session.v4.jsonl'), '{}\n');
  const current = await createStreamBackup(options(f), PASSWORD);
  assert.ok(summarizeDsh(current.snapshot).generations.includes(4));
  await rm(f.output);
  await writeFile(path.join(f.session, 'session.v5.jsonl'), '{}\n');
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /代际/);
  await rm(path.join(f.session, 'session.v5.jsonl')); await mkdir(path.join(f.home, 'attachments', 'v2'));
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /附件版本/);
  assert.ok(!(await readdir(f.base)).some((name) => name.endsWith('.awbackup') || name.includes('.partial')));
});

test('DSH 对象或别名内容损坏、摘要前缀错误都不能发布归档', async (t) => {
  const f = await setup(t), item = f.objects[0];
  await writeFile(item.file, 'tampered');
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /SHA-256/);
  await writeFile(item.file, item.bytes); await writeFile(item.aliases[0], 'changed alias');
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /SHA-256/);
  await writeFile(item.aliases[0], item.bytes);
  const prefix = item.digest.startsWith('00') ? '01' : '00';
  const wrong = path.join(f.home, 'attachments', 'v1', 'objects', prefix); await mkdir(wrong, { recursive: true });
  await writeFile(path.join(wrong, item.digest), item.bytes);
  await assert.rejects(createStreamBackup(options(f), PASSWORD), /前缀/);
  assert.ok(!(await readdir(f.base)).some((name) => name.endsWith('.awbackup')));
});

test('DSH 跳过目录链接，项目数据库仍拒绝，协议目录不因缓存或凭据名称误排', async (t) => {
  const f = await setup(t), outside = path.join(f.base, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'secret'), 'outside-secret');
  await symlink(outside, path.join(f.home, 'sessions', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const named = path.join(f.home, 'sessions', 'node_modules', '.env'); await mkdir(named, { recursive: true });
  await writeFile(path.join(named, 'session.v3.jsonl'), 'opaque bytes, semantic decoding intentionally unverified');
  const { snapshot } = await createStreamBackup(options(f), PASSWORD);
  assert.ok(snapshot.excluded.some((x) => x.dataset === 'dsh' && x.path === 'sessions/linked'));
  assert.ok(snapshot.entries.some((x) => x.dataset === 'dsh' && x.path === 'sessions/node_modules/.env/session.v3.jsonl'));
  await copyFile(f.attachedDatabase, path.join(f.project, 'live.sqlite'));
  await assert.rejects(createStreamBackup({ ...options(f), output: path.join(f.base, 'blocked.awbackup') }, PASSWORD), /未适配/);
  await assert.rejects(createStreamBackup({ ...options(f), project: f.home }, PASSWORD), /重叠/);
});

test('DSH 清单拒绝旧格式、配置路径、伪造能力与对象哈希不符', async (t) => {
  const f = await setup(t), { snapshot } = await createStreamBackup(options(f), PASSWORD);
  const change = (fn) => { const copy = structuredClone(snapshot); fn(copy); return copy; };
  assert.throws(() => validateSnapshot(change((s) => { s.format = 'assistant-workspace-snapshot-v2'; })), /清单/);
  assert.throws(() => validateSnapshot(change((s) => { delete s.dsh; })), /DSH/);
  assert.throws(() => validateSnapshot(change((s) => { s.dsh.nativeResume = 'verified'; })), /DSH/);
  assert.throws(() => validateSnapshot(change((s) => { s.dsh.layoutEvidenceCommit = '0'.repeat(40); })), /DSH/);
  assert.throws(() => validateSnapshot(change((s) => { s.entries.find((x) => x.dataset === 'dsh' && x.kind === 'file').path = 'profiles/auth.yaml'; })), /父|清单|DSH/);
  assert.throws(() => validateSnapshot(change((s) => { s.entries.find((x) => x.dataset === 'dsh' && x.path.includes('/file-objects/') && x.kind === 'file').sha256 = '0'.repeat(64); })), /哈希/);
  assert.throws(() => validateSnapshot(change((s) => { s.entries.find((x) => x.dataset === 'dsh' && x.kind === 'file').capture = 'sqlite-online-backup-v1'; })), /清单/);
});

test('DSH CLI 备份、报告、预览、新目录恢复和校验贯通', async (t) => {
  const f = await setup(t), target = path.join(f.base, 'cli-target');
  const invoke = (args) => spawnSync(process.execPath, [CLI, ...args, '--password-stdin'], { input: PASSWORD + '\n', encoding: 'utf8', timeout: 30000, windowsHide: true });
  let result = invoke(['backup', '--project', f.project, '--dsh-home', f.home, '--dsh-version', '0.2.2-rc.5', '--output', f.output, '--quiescent']);
  assert.equal(result.status, 0, result.stderr);
  result = invoke(['dsh-report', '--package', f.output]); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).compressedLogs, 1);
  assert.ok(!result.stdout.includes('fixture-private-history'));
  result = invoke(['restore-plan', '--package', f.output, '--target', target]); assert.equal(result.status, 0, result.stderr); assert.ok(JSON.parse(result.stdout).datasets.includes('dsh'));
  result = invoke(['restore', '--package', f.output, '--target', target, '--apply']); assert.equal(result.status, 0, result.stderr);
  result = invoke(['verify', '--package', f.output, '--target', target]); assert.equal(result.status, 0, result.stderr);
});

test('DSH 桌面服务支持归档报告和绑定预览后的恢复', async (t) => {
  const f = await setup(t), target = path.join(f.base, 'desktop-target');
  await assert.rejects(executeDesktopRequest({ operation: 'dsh-backup', project: f.project, output: f.output,
    password: PASSWORD, confirmPassword: PASSWORD, quiescent: true }), /DSH/);
  assert.equal((await executeDesktopRequest({ operation: 'dsh-backup', ...options(f), password: PASSWORD, confirmPassword: PASSWORD })).ok, true);
  const selection = { packageFile: f.output, password: PASSWORD };
  const report = await executeDesktopRequest({ ...selection, operation: 'dsh-report' }); assert.match(report.summary, /均未解码/); assert.match(report.summary, /压缩日志：1/);
  const preview = await executeDesktopRequest({ ...selection, operation: 'restore-preview', target });
  const restored = await executeDesktopRequest({ ...selection, operation: 'restore', target, previewToken: preview.previewToken, approved: true, quiescent: true });
  assert.match(restored.summary, /已恢复并校验/);
});

test('同一流式包可组合项目、独立技能、Codex、WorkBuddy 和 DSH 五个数据集', async (t) => {
  const f = await setup(t), wbBase = path.join(f.base, 'wb'); await mkdir(wbBase);
  const wb = await createWorkbuddyFixture(wbBase); wb.close();
  const codex = path.join(f.base, '.codex'); await mkdir(path.join(codex, 'sessions'), { recursive: true });
  await writeFile(path.join(codex, 'sessions', 'one.jsonl'), '{}\n');
  const { snapshot } = await createStreamBackup({ ...options(f), codexHome: codex, workbuddyHome: wb.home, workbuddyVersion: '5.12.3' }, PASSWORD);
  assert.deepEqual(snapshot.datasets.map((x) => x.id), ['project', 'skills', 'codex', 'workbuddy', 'dsh']);
  await withOpenedPackage(f.output, PASSWORD, async (prepared) => {
    const target = path.join(f.base, 'all-restored');
    await restoreSnapshot(prepared.snapshot, target, { apply: true, writeEntry: prepared.writeEntry });
    assert.equal((await verifyRestored(prepared.snapshot, target)).status, '文件校验通过');
  });
});
