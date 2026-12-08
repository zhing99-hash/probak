import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink, truncate } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectSnapshot, LIMITS } from '../src/snapshot.js';
import { encodePackage, decodePackage, writePackage, readPackage, validateSnapshot } from '../src/package.js';
import { restorePlan, restoreSnapshot, verifyRestored } from '../src/restore.js';

const PASSWORD = 'test-password-测试-123';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-package-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = path.join(base, 'project');
  const skills = path.join(base, 'skills');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await mkdir(path.join(project, '空目录'));
  await mkdir(path.join(skills, 'sample'), { recursive: true });
  await writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(project, '未跟踪.txt'), 'private project content');
  await writeFile(path.join(project, 'binary.bin'), Buffer.from([0, 255, 1, 128]));
  await writeFile(path.join(project, '.env'), 'SECRET=must-not-copy');
  await writeFile(path.join(skills, 'sample', 'SKILL.md'), '# Sample skill');
  const output = path.join(base, 'backup.awbackup');
  const target = path.join(base, 'restored');
  const snapshot = await collectSnapshot({ project, skills, output, quiescent: true });
  return { base, project, skills, output, target, snapshot };
}

test('加密往返和新目录恢复：二进制、Git、未跟踪文件、空目录与技能', async (t) => {
  const f = await fixture(t);
  await writePackage(f.output, f.snapshot, PASSWORD);
  const raw = await readFile(f.output);
  assert.ok(!raw.includes(Buffer.from('private project content')));
  assert.ok(!raw.includes(Buffer.from('未跟踪.txt')));
  assert.ok(!raw.includes(Buffer.from(f.project)));
  const snapshot = await readPackage(f.output, PASSWORD);
  assert.equal(snapshot.id, f.snapshot.id);
  assert.ok(snapshot.excluded.some((x) => x.path === '.env'));
  const plan = await restorePlan(snapshot, f.target);
  assert.equal(plan.files, 4);
  await assert.rejects(restoreSnapshot(snapshot, f.target), /--apply/);
  await restoreSnapshot(snapshot, f.target, { apply: true });
  assert.equal((await verifyRestored(snapshot, f.target)).status, '文件校验通过');
  assert.deepEqual(await readFile(path.join(f.target, 'project', 'binary.bin')), Buffer.from([0, 255, 1, 128]));
  assert.deepEqual(await readdir(path.join(f.target, 'project', '空目录')), []);
  assert.equal(await readFile(path.join(f.target, 'skills', 'sample', 'SKILL.md'), 'utf8'), '# Sample skill');
  assert.ok((await readFile(path.join(f.target, 'MIGRATION.md'), 'utf8')).includes('新电脑检查'));
  const manifest = JSON.parse(await readFile(path.join(f.target, 'MANIFEST.json'), 'utf8'));
  assert.ok(manifest.entries.every((x) => !Object.hasOwn(x, 'content')));
  await assert.rejects(readFile(path.join(f.target, 'project', '.env')), { code: 'ENOENT' });
});

test('错误密码、包头篡改、密文篡改、标签篡改及截断均拒绝', async (t) => {
  const { snapshot } = await fixture(t);
  const raw = await encodePackage(snapshot, PASSWORD);
  await assert.rejects(decodePackage(raw, 'another-password-123'), /密码错误/);
  for (const position of [8, 24, 40, raw.length - 1]) {
    const changed = Buffer.from(raw); changed[position] ^= 1;
    await assert.rejects(decodePackage(changed, PASSWORD), /密码错误/);
  }
  await assert.rejects(decodePackage(raw.subarray(0, raw.length - 5), PASSWORD));
  await assert.rejects(decodePackage(Buffer.from('not a package'), PASSWORD));
  await assert.rejects(encodePackage(snapshot, 'short'), /12/);
});

test('发布备份不会覆盖已有包，也不残留临时文件', async (t) => {
  const f = await fixture(t);
  await writePackage(f.output, f.snapshot, PASSWORD);
  const before = await readFile(f.output);
  await assert.rejects(writePackage(f.output, f.snapshot, PASSWORD), { code: 'EEXIST' });
  assert.deepEqual(await readFile(f.output), before);
  assert.ok(!(await readdir(f.base)).some((x) => x.endsWith('.partial')));
});

test('密码相同的两次加密使用不同随机参数', async (t) => {
  const { snapshot } = await fixture(t);
  const a = await encodePackage(snapshot, PASSWORD);
  const b = await encodePackage(snapshot, PASSWORD);
  assert.notDeepEqual(a, b);
  assert.equal((await decodePackage(a, PASSWORD)).id, (await decodePackage(b, PASSWORD)).id);
});

test('路径穿越、Windows ADS、设备名和大小写别名拒绝', async (t) => {
  const { snapshot } = await fixture(t);
  for (const invalid of ['../escape', '/escape', 'C:/escape', 'a\\b', 'file:stream', 'NUL.txt', 'a.', 'a ', 'x//y']) {
    const changed = structuredClone(snapshot);
    changed.entries[0].path = invalid;
    assert.throws(() => validateSnapshot(changed));
  }
  const changed = structuredClone(snapshot);
  const file = changed.entries.find((x) => x.path === 'binary.bin');
  changed.entries.push({ ...file, path: 'BINARY.BIN' });
  assert.throws(() => validateSnapshot(changed));
});

test('清单内容哈希、父目录和大小不匹配时拒绝', async (t) => {
  const { snapshot } = await fixture(t);
  for (const mutate of [
    (s) => { s.entries.find((x) => x.kind === 'file').sha256 = '0'.repeat(64); },
    (s) => { s.totalBytes++; },
    (s) => { s.entries.find((x) => x.kind === 'file').content = '!!!'; },
    (s) => { s.entries = s.entries.filter((x) => x.path !== 'sample'); },
    (s) => { s.datasets[0].id = '../outside'; },
  ]) {
    const changed = structuredClone(snapshot); mutate(changed);
    assert.throws(() => validateSnapshot(changed));
  }
});

test('目标目录即使为空也不覆盖', async (t) => {
  const f = await fixture(t);
  await mkdir(f.target);
  await assert.rejects(restoreSnapshot(f.snapshot, f.target, { apply: true }), /目标已存在/);
  assert.deepEqual(await readdir(f.target), []);
});

test('恢复后文件修改、新增及不完整状态均可检测', async (t) => {
  const f = await fixture(t);
  await restoreSnapshot(f.snapshot, f.target, { apply: true });
  const file = path.join(f.target, 'project', 'binary.bin');
  await writeFile(file, Buffer.from([0, 255, 1, 127]));
  await assert.rejects(verifyRestored(f.snapshot, f.target), /校验失败/);
  await writeFile(file, Buffer.from([0, 255, 1, 128]));
  const extra = path.join(f.target, 'project', 'extra');
  await writeFile(extra, 'new');
  await assert.rejects(verifyRestored(f.snapshot, f.target), /未纳入/);
  await rm(extra);
  await writeFile(path.join(f.target, '.awbackup-restore.json'), JSON.stringify({ snapshotId: f.snapshot.id, status: 'incomplete' }));
  await assert.rejects(verifyRestored(f.snapshot, f.target), /尚未完成/);
});

test('数据库、伪装 SQLite 和外部 Git worktree 引用拒绝备份', async (t) => {
  const f = await fixture(t);
  const options = { project: f.project, quiescent: true };
  await writeFile(path.join(f.project, 'data.db'), 'db');
  await assert.rejects(collectSnapshot(options), /数据库/);
  await rm(path.join(f.project, 'data.db'));
  await writeFile(path.join(f.project, 'data.bin'), Buffer.from('SQLite format 3\0test'));
  await assert.rejects(collectSnapshot(options), /SQLite/);
  await rm(path.join(f.project, 'data.bin'));
  await rm(path.join(f.project, '.git'), { recursive: true });
  await writeFile(path.join(f.project, '.git'), 'gitdir: ../../outside');
  await assert.rejects(collectSnapshot(options), /worktree/);
});

test('大文件、源内输出、根重叠与未确认停止写入均拒绝', async (t) => {
  const f = await fixture(t);
  await assert.rejects(collectSnapshot({ project: f.project }), /--quiescent/);
  await assert.rejects(collectSnapshot({ project: f.project, output: path.join(f.project, 'backup.awbackup'), quiescent: true }), /源目录之外/);
  await assert.rejects(collectSnapshot({ project: f.project, skills: f.project, quiescent: true }), /重叠/);
  const large = path.join(f.project, 'large.bin');
  await writeFile(large, ''); await truncate(large, LIMITS.fileBytes + 1);
  await assert.rejects(collectSnapshot({ project: f.project, quiescent: true }), /16 MiB/);
});

test('助手数据根目录不能直接作为项目备份', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.base, '.codex');
  await mkdir(home);
  await writeFile(path.join(home, 'session.jsonl'), 'not a project');
  await assert.rejects(collectSnapshot({ project: home, quiescent: true }), /助手运行数据根目录/);
});

test('链接不读取外部内容，已恢复路径被替换为链接时校验拒绝', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.base, 'outside'); await mkdir(outside);
  await writeFile(path.join(outside, 'secret'), 'outside-secret');
  const link = path.join(f.project, 'linked');
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const snapshot = await collectSnapshot({ project: f.project, quiescent: true });
  assert.ok(snapshot.excluded.some((x) => x.path === 'linked'));
  assert.ok(!JSON.stringify(snapshot).includes('outside-secret'));
  await restoreSnapshot(snapshot, f.target, { apply: true });
  const empty = path.join(f.target, 'project', '空目录');
  await rm(empty, { recursive: true });
  await symlink(outside, empty, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(verifyRestored(snapshot, f.target), /链接/);
});

test('CLI 从标准输入接收密码并完成备份、预览、恢复和校验', async (t) => {
  const f = await fixture(t);
  function run(args, password = PASSWORD) {
    return spawnSync(process.execPath, [CLI, ...args, '--password-stdin'], { input: `${password}\n`, encoding: 'utf8' });
  }
  const commands = [
    ['backup', '--project', f.project, '--skills', f.skills, '--output', f.output, '--quiescent'],
    ['inspect', '--package', f.output],
    ['restore-plan', '--package', f.output, '--target', f.target],
    ['restore', '--package', f.output, '--target', f.target, '--apply'],
    ['verify', '--package', f.output, '--target', f.target]
  ];
  for (const args of commands) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.ok(output.status || output.id || output.snapshotId);
    assert.ok(!result.stdout.includes(PASSWORD));
    if (args[0] === 'inspect') assert.ok(output.entries.every((x) => !Object.hasOwn(x, 'content')));
  }
  const wrong = run(['restore', '--package', f.output, '--target', path.join(f.base, 'bad'), '--apply'], 'wrong-password-123');
  assert.notEqual(wrong.status, 0);
  await assert.rejects(readFile(path.join(f.base, 'bad', 'MIGRATION.md')), { code: 'ENOENT' });
  const unsafe = run(['restore', '--package', f.output, '--target', path.join(f.base, 'bad')]);
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /--apply/);
});
