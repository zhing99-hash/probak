import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createNativeFixture } from '../scripts/native-fixture.js';
import { collectSnapshot, digest } from '../src/snapshot.js';
import { restoreSnapshot } from '../src/restore.js';
import { nativePlan, prepareNative, checkNative, TESTED_CODEX_VERSION, NATIVE_CONFIG } from '../src/codex-native.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { withPrivateTemp } from '../src/temp.js';
import { isolatedCodexEnv } from '../src/codex-app-server.js';
import { runProofProcess } from '../scripts/run-proof-process.js';

const binary = process.env.AWB_TEST_CODEX || 'codex';
const version = await withPrivateTemp(async (directory) => spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000, cwd: directory, env: isolatedCodexEnv(directory) }));
const available = version.status === 0 && version.stdout.trim() === `codex-cli ${TESTED_CODEX_VERSION}`;
const native = (name, fn) => test(name, { skip: available ? false : `需要 Codex ${TESTED_CODEX_VERSION}` }, fn);
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-native-test-'));
  t.after(async () => {
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-native-test-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const f = await createNativeFixture(base);
  const snapshot = await collectSnapshot({ project: f.project, codexHome: f.codexHome, quiescent: true });
  const restored = path.join(base, 'restored');
  await restoreSnapshot(snapshot, restored, { apply: true });
  const options = { restored, target: path.join(base, 'native-home'), session: f.session, executable: binary };
  return { ...f, base, snapshot, restored, options };
}

function replaceTranscript(snapshot, f, records) {
  const result = structuredClone(snapshot);
  const entry = result.entries.find((item) => item.dataset === 'codex' && item.path === f.relative);
  const content = Buffer.from(records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  result.totalBytes += content.length - entry.size;
  entry.size = content.length; entry.sha256 = digest(content); entry.content = content.toString('base64');
  return result;
}

native('原生准备只映射已知路径；保留原始归档、历史文本和消息顺序', async (t) => {
  const f = await setup(t);
  const before = await readFile(f.file);
  const plan = await nativePlan({ snapshot: f.snapshot }, f.options);
  assert.equal(plan.project, path.join(f.restored, 'project'));
  assert.ok(!(await readdir(f.base)).includes('native-home'));
  await assert.rejects(prepareNative({ snapshot: f.snapshot }, f.options), /--apply/);
  await prepareNative({ snapshot: f.snapshot }, { ...f.options, apply: true });
  const content = await readFile(path.join(f.options.target, ...f.relative.split('/')), 'utf8');
  const lines = content.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[0].payload.cwd, path.join(f.restored, 'project'));
  assert.equal(lines[1].payload.content[0].text, f.records[1].payload.content[0].text);
  assert.deepEqual(lines.map((line) => line.type), f.records.map((line) => line.type));
  assert.deepEqual(await readFile(f.file), before);
  assert.deepEqual(await readFile(path.join(f.restored, 'codex', ...f.relative.split('/'))), before);
  const result = await checkNative({ home: f.options.target, session: f.session, executable: binary });
  assert.equal(result.status, 'Codex 原生元数据读取通过');
  assert.equal(result.project, path.join(f.restored, 'project'));
  assert.equal(await readFile(path.join(f.options.target, 'config.toml'), 'utf8'), NATIVE_CONFIG);
});

native('拒绝账户绑定、分页、分支、版本不符和项目外路径，不创建原生目录', async (t) => {
  const f = await setup(t);
  const mutations = [
    (records) => { records[0].payload.account_scoped = true; },
    (records) => { records[0].payload.creator_account_id = 'account'; },
    (records) => { records[0].payload.history_mode = 'paginated'; },
    (records) => { records[0].payload.history_base = { id: 'unknown' }; },
    (records) => { records[0].payload.forked_from_id = 'other'; },
    (records) => { records[0].payload.cli_version = 'unknown'; },
    (records) => { records[0].payload.cwd = f.base; },
    (records) => { records[0].payload.cwd = path.join(f.project, 'missing-directory'); },
    (records) => { records[0].payload.runtime_workspace_roots = [f.project, f.base]; },
    (records) => { records[0].ordinal = 0; },
    (records) => { records[1].type = 'unknown'; },
  ];
  for (let index = 0; index < mutations.length; index++) {
    const records = structuredClone(f.records); mutations[index](records);
    const snapshot = replaceTranscript(f.snapshot, f, records);
    const restored = path.join(f.base, `case-${index}`);
    await restoreSnapshot(snapshot, restored, { apply: true });
    await assert.rejects(nativePlan({ snapshot }, { ...f.options, restored }));
  }
  assert.ok(!(await readdir(f.base)).includes('native-home'));
});

native('恢复文件变化、已有目标、目标落在源目录内均拒绝', async (t) => {
  const f = await setup(t);
  await mkdir(f.options.target);
  await assert.rejects(nativePlan({ snapshot: f.snapshot }, f.options), /目标已存在/);
  await assert.rejects(nativePlan({ snapshot: f.snapshot }, { ...f.options, target: path.join(f.project, 'native') }), /独立 Codex/);
  await writeFile(path.join(f.restored, 'project', 'README.md'), 'changed');
  await assert.rejects(nativePlan({ snapshot: f.snapshot }, { ...f.options, target: path.join(f.base, 'other') }));
});

native('会话工作目录为项目子目录时映射为恢复后的对应子目录', async (t) => {
  const f = await setup(t);
  const subdir = path.join(f.project, 'nested'); await mkdir(subdir);
  const records = structuredClone(f.records);
  records[0].payload.cwd = subdir;
  records[0].payload.runtime_workspace_roots = [f.project, subdir];
  await writeFile(f.file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const snapshot = await collectSnapshot({ project: f.project, codexHome: f.codexHome, quiescent: true });
  const restored = path.join(f.base, 'nested-restored');
  await restoreSnapshot(snapshot, restored, { apply: true });
  const plan = await prepareNative({ snapshot }, { ...f.options, restored, apply: true });
  assert.equal(plan.sessionCwd, path.join(restored, 'project', 'nested'));
  const result = await checkNative({ home: f.options.target, session: f.session, executable: binary });
  assert.equal(result.cwd, path.join(restored, 'project', 'nested'));
});

native('原生检查拒绝不完整状态、被修改的配置和会话', async (t) => {
  const f = await setup(t);
  await prepareNative({ snapshot: f.snapshot }, { ...f.options, apply: true });
  const options = { home: f.options.target, session: f.session, executable: binary };
  const config = path.join(f.options.target, 'config.toml');
  await writeFile(config, NATIVE_CONFIG + '\n# changed');
  await assert.rejects(checkNative(options), /配置已变更/);
  await writeFile(config, NATIVE_CONFIG);
  const transcript = path.join(f.options.target, ...f.relative.split('/'));
  const before = await readFile(transcript);
  await writeFile(transcript, 'changed');
  await assert.rejects(checkNative(options), /会话发生变化/);
  await writeFile(transcript, before);
  const marker = path.join(f.options.target, '.awbackup-native.json');
  const metadata = JSON.parse(await readFile(marker, 'utf8')); metadata.status = 'incomplete';
  await writeFile(marker, JSON.stringify(metadata));
  await assert.rejects(checkNative(options), /未完成/);
});

native('CLI 可预览、准备并由 Codex 读取独立会话，缺少 apply 时不写入', async (t) => {
  const f = await setup(t);
  const output = path.join(f.base, 'stream.awbackup');
  const restored = path.join(f.base, 'stream-restored');
  const password = 'cli-native-test-password';
  await createStreamBackup({ project: f.project, codexHome: f.codexHome, output, quiescent: true }, password);
  await withOpenedPackage(output, password, async (prepared) => restoreSnapshot(prepared.snapshot, restored, { apply: true, writeEntry: prepared.writeEntry }));
  const common = ['--package', output, '--restored', restored, '--target', f.options.target, '--session', f.session, '--codex-bin', binary, '--password-stdin'];
  function run(args, input) { return spawnSync(process.execPath, [CLI, ...args], { input, encoding: 'utf8', timeout: 30000 }); }
  const denied = run(['codex-prepare', ...common], password + '\n');
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /--apply/);
  const plan = run(['codex-prepare-plan', ...common], password + '\n');
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).session, f.session);
  const prepared = run(['codex-prepare', ...common, '--apply'], password + '\n');
  assert.equal(prepared.status, 0, prepared.stderr);
  const checked = run(['codex-check', '--home', f.options.target, '--session', f.session, '--codex-bin', binary]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).project, path.join(restored, 'project'));
});

native('真实 Codex 通过本地模拟模型续接：请求保留历史和新消息，不调用真实模型', async (t) => {
  const f = await setup(t);
  const script = fileURLToPath(new URL('../scripts/prove-native-roundtrip.js', import.meta.url));
  const result = await runProofProcess(script, [path.join(f.base, 'end-to-end')]);
  if (result.status !== 0) process.stderr.write(result.stderr + `\nchild status=${result.status}, timeout=${result.timedOut}, error=${result.error?.code}\n`);
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.timedOut, false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'native-roundtrip-passed');
  assert.equal(report.historyPresentInMockRequest, true);
  assert.equal(report.realModelTurn, false);
});
