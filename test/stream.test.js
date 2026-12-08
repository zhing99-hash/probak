import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { derivePackageKey } from '../src/crypto.js';
import { withPrivateTemp, listTempWorkspaces } from '../src/temp.js';
import { createStreamBackup, withOpenedPackage, writeStreamPackage } from '../src/stream-package.js';
import { collectSnapshot, digest } from '../src/snapshot.js';
import { validateSnapshot, writePackage } from '../src/package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { summarizePreparedCodex } from '../src/codex.js';

const PASSWORD = 'stream-test-password-123';

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-stream-test-'));
  t.after(async () => {
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-stream-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  const project = path.join(base, 'project');
  await mkdir(project);
  await writeFile(path.join(project, 'data.bin'), Buffer.from([0, 255, 20, 128]));
  await writeFile(path.join(project, 'empty'), '');
  return { base, project, output: path.join(base, 'backup.awbackup'), target: path.join(base, 'restored') };
}

async function maliciousPackage(snapshot, data, password = PASSWORD, declaredLength) {
  const manifest = Buffer.from(JSON.stringify(snapshot));
  const length = Buffer.alloc(4); length.writeUInt32BE(declaredLength ?? manifest.length);
  const header = Buffer.concat([Buffer.from('AWBKP002'), randomBytes(16), randomBytes(12)]);
  const key = await derivePackageKey(password, header.subarray(8, 24));
  try {
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(24));
    cipher.setAAD(header);
    return Buffer.concat([header, cipher.update(Buffer.concat([length, manifest, data])), cipher.final(), cipher.getAuthTag()]);
  } finally { key.fill(0); }
}

test('流式包使用新版本、无 base64 内容，二进制与空文件恢复一致', async (t) => {
  const f = await fixture(t);
  const { snapshot } = await createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD);
  const bytes = await readFile(f.output);
  assert.equal(bytes.subarray(0, 8).toString(), 'AWBKP002');
  assert.ok(!bytes.includes(Buffer.from('data.bin')));
  assert.equal(snapshot.format, 'assistant-workspace-snapshot-v3');
  assert.ok(snapshot.entries.every((entry) => !Object.hasOwn(entry, 'content')));
  await withOpenedPackage(f.output, PASSWORD, async ({ snapshot, writeEntry }) => {
    await restoreSnapshot(snapshot, f.target, { apply: true, writeEntry });
    await verifyRestored(snapshot, f.target);
  });
  assert.deepEqual(await readFile(path.join(f.target, 'project', 'data.bin')), Buffer.from([0, 255, 20, 128]));
  assert.equal((await readFile(path.join(f.target, 'project', 'empty'))).length, 0);
});

test('流式认证失败不会向调用者暴露清单或创建目标', async (t) => {
  const f = await fixture(t);
  await createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD);
  const raw = await readFile(f.output);
  let exposed = 0;
  const callback = async () => { exposed++; await mkdir(f.target); };
  await assert.rejects(withOpenedPackage(f.output, 'wrong-password-123', callback), /密码错误/);
  await assert.rejects(withOpenedPackage(f.output, 'short', callback), /12/);
  for (const offset of [8, 24, 40, raw.length - 1]) {
    const changed = Buffer.from(raw); changed[offset] ^= 1;
    const corrupt = path.join(f.base, 'corrupt.awbackup'); await writeFile(corrupt, changed);
    await assert.rejects(withOpenedPackage(corrupt, PASSWORD, callback));
  }
  await writeFile(path.join(f.base, 'short.awbackup'), raw.subarray(0, raw.length - 10));
  await assert.rejects(withOpenedPackage(path.join(f.base, 'short.awbackup'), PASSWORD, callback));
  assert.equal(exposed, 0);
  assert.ok(!(await readdir(f.base)).includes('restored'));
});

test('即使认证有效，危险路径、错误哈希、错误长度和过大清单仍拒绝', async (t) => {
  const f = await fixture(t);
  const { snapshot } = await createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD);
  const data = Buffer.from([0, 255, 20, 128]);
  let exposed = 0;
  const check = async (changed, content, length) => {
    const file = path.join(f.base, 'malicious.awbackup');
    await writeFile(file, await maliciousPackage(changed, content, PASSWORD, length));
    await assert.rejects(withOpenedPackage(file, PASSWORD, async () => { exposed++; }));
  };
  const traversal = structuredClone(snapshot); traversal.entries[0].path = '../escape';
  await check(traversal, data);
  const hash = structuredClone(snapshot); hash.entries[0].sha256 = '0'.repeat(64);
  await check(hash, data);
  await check(snapshot, Buffer.concat([data, Buffer.from('extra')]));
  await check(snapshot, data, 17 * 1024 * 1024);
  const content = structuredClone(snapshot); content.entries[0].content = 'hidden';
  assert.throws(() => validateSnapshot(content));
  assert.equal(exposed, 0);
});

test('流式发布拒绝替换已有包，暂存文件变化时停止并清理 partial', async (t) => {
  const f = await fixture(t);
  await createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD);
  const before = await readFile(f.output);
  await assert.rejects(createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD), { code: 'EEXIST' });
  assert.deepEqual(await readFile(f.output), before);
  await withPrivateTemp(async (stagingRoot) => {
    const snapshot = await collectSnapshot({ project: f.project, quiescent: true, stagingRoot });
    await writeFile(path.join(stagingRoot, 'project', 'data.bin'), 'changed');
    await assert.rejects(writeStreamPackage(path.join(f.base, 'changed.awbackup'), snapshot, stagingRoot, PASSWORD), /清单不符/);
  });
  assert.ok(!(await readdir(f.base)).some((name) => name.endsWith('.partial') || name === 'changed.awbackup'));
});

test('统一读取入口仍接受旧版加密项目包', async (t) => {
  const f = await fixture(t);
  const old = await collectSnapshot({ project: f.project, quiescent: true });
  await writePackage(f.output, old, PASSWORD);
  await withOpenedPackage(f.output, PASSWORD, async ({ snapshot, writeEntry }) => {
    assert.equal(writeEntry, undefined);
    await restoreSnapshot(snapshot, f.target, { apply: true });
  });
  assert.equal(digest(await readFile(path.join(f.target, 'project', 'data.bin'))), digest(Buffer.from([0, 255, 20, 128])));
});

test('暂存状态能发现活动目录，异常返回后清理且不自动删除其他任务目录', async () => {
  let temporary;
  await assert.rejects(withPrivateTemp(async (directory) => {
    temporary = directory;
    await writeFile(path.join(directory, 'plaintext'), 'temporary-private-data');
    const entries = await listTempWorkspaces();
    const own = entries.find((entry) => entry.path === directory);
    assert.ok(own);
    assert.match(own.status, /进程仍存在/);
    assert.ok(!JSON.stringify(entries).includes('temporary-private-data'));
    throw new Error('模拟失败');
  }), /模拟失败/);
  await assert.rejects(readFile(path.join(temporary, 'plaintext')), { code: 'ENOENT' });
});

test('恢复中途失败保留 incomplete 状态，并拒绝作为完整恢复验证', async (t) => {
  const f = await fixture(t);
  await createStreamBackup({ project: f.project, output: f.output, quiescent: true }, PASSWORD);
  await withOpenedPackage(f.output, PASSWORD, async (prepared) => {
    let count = 0;
    await assert.rejects(restoreSnapshot(prepared.snapshot, f.target, { apply: true, writeEntry: async (entry, file) => {
      if (++count === 2) throw new Error('模拟中断');
      await prepared.writeEntry(entry, file);
    } }), /恢复未完成/);
    const status = JSON.parse(await readFile(path.join(f.target, '.awbackup-restore.json'), 'utf8'));
    assert.equal(status.status, 'incomplete');
    await assert.rejects(verifyRestored(prepared.snapshot, f.target), /尚未完成/);
    await assert.rejects(restoreSnapshot(prepared.snapshot, f.target, { apply: true, writeEntry: prepared.writeEntry }), /目标已存在/);
  });
});

test('超过旧上限的 WAL 数据库经流式归档可独立恢复，超长 JSONL 单行有界检查', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.base, '.codex'); await mkdir(path.join(home, 'sessions'), { recursive: true });
  const db = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(data BLOB); INSERT INTO items VALUES(zeroblob(20 * 1024 * 1024))');
    await writeFile(path.join(home, 'sessions', 'long.jsonl'), JSON.stringify({ type: 'event_msg', payload: 'x'.repeat(5 * 1024 * 1024) }) + '\n' + JSON.stringify({ type: 'session_meta' }) + '\n');
    await createStreamBackup({ project: f.project, codexHome: home, output: f.output, quiescent: true }, PASSWORD);
    await withOpenedPackage(f.output, PASSWORD, async (prepared) => {
      const report = await summarizePreparedCodex(prepared);
      assert.equal(report.oversizedLines, 1);
      assert.equal(report.metadataRecords, 1);
      assert.equal(report.nativeResume, '未验证');
      await restoreSnapshot(prepared.snapshot, f.target, { apply: true, writeEntry: prepared.writeEntry });
    });
    const restored = new DatabaseSync(path.join(f.target, 'codex', 'thread_history_1.sqlite'), { readOnly: true });
    try { assert.equal(restored.prepare('SELECT length(data) AS size FROM items').get().size, 20 * 1024 * 1024); }
    finally { restored.close(); }
  } finally { db.close(); }
});

test('48 MiB Node 堆限制下完成 105 MiB 文件加密备份和恢复', { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const base = path.join(f.base, 'large'); await mkdir(base);
  const script = fileURLToPath(new URL('../scripts/large-roundtrip.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--max-old-space-size=48', script, base], { encoding: 'utf8', timeout: 110000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'large-roundtrip-passed');
  assert.equal(report.fileBytes, 105 * 1024 * 1024);
  assert.ok(report.heapUsed < 48 * 1024 * 1024);
  const handle = await open(path.join(base, 'restored', 'project', 'large.bin'), 'r');
  try {
    const buffer = Buffer.alloc(4);
    for (const position of [0, 50 * 1024 * 1024, report.fileBytes - 4]) {
      await handle.read(buffer, 0, 4, position);
      assert.deepEqual(buffer, Buffer.from([1, 128, 255, 7]));
    }
  } finally { await handle.close(); }
});
