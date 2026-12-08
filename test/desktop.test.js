import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeDesktopRequest as run } from '../src/desktop-service.js';
import { withOpenedPackage, writeStreamPackage } from '../src/stream-package.js';
import { restoreSnapshot } from '../src/restore.js';
import { collectSnapshot } from '../src/snapshot.js';
import { withPrivateTemp } from '../src/temp.js';
import { syncPlan, importSync } from '../src/project-sync.js';

const PASSWORD = 'desktop-fixture-密码-1234';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-desktop-test-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('awb-desktop-test-'));
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const project = path.join(base, '中文 & project'); await mkdir(project);
  await writeFile(path.join(project, 'keep.txt'), 'initial');
  await writeFile(path.join(project, 'remove.txt'), 'remove');
  const packageFile = path.join(base, '初始备份.awbackup');
  await run({ operation: 'backup', project, output: packageFile, password: PASSWORD, confirmPassword: PASSWORD, quiescent: true });
  return { base, project, packageFile, password: PASSWORD };
}
function selection(f, operation, extra = {}) { return { operation, packageFile: f.packageFile, password: f.password, ...extra }; }

test('桌面服务备份、预览绑定、全新目录恢复和环境检查', async (t) => {
  const f = await fixture(t), target = path.join(f.base, '恢复目录 & space');
  const request = selection(f, 'restore-preview', { target });
  const preview = await run(request);
  assert.equal(preview.canApply, true); assert.match(preview.previewToken, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(preview).includes(PASSWORD));
  await assert.rejects(run({ ...request, operation: 'restore', quiescent: true, approved: true }), /重新预览/);
  await assert.rejects(run({ ...request, operation: 'restore', quiescent: true, previewToken: preview.previewToken }), /审阅/);
  await assert.rejects(run({ ...request, operation: 'restore', quiescent: true, approved: true, previewToken: preview.previewToken, target: path.join(f.base, 'different') }), /重新预览/);
  const restored = await run({ ...request, operation: 'restore', quiescent: true, approved: true, previewToken: preview.previewToken });
  assert.match(restored.summary, /已恢复并校验/);
  assert.equal(await readFile(path.join(target, 'project', 'keep.txt'), 'utf8'), 'initial');
  const environment = await run(selection(f, 'environment-check'));
  assert.match(environment.summary, /只读环境检查/);
});

test('桌面预览拒绝同 ID、同文件数但不同内容的替换包', async (t) => {
  const f = await fixture(t), target = path.join(f.base, 'new');
  const preview = await run(selection(f, 'restore-preview', { target }));
  const { snapshot } = await withOpenedPackage(f.packageFile, PASSWORD, async ({ snapshot }) => ({ snapshot }));
  await writeFile(path.join(f.project, 'keep.txt'), 'changed');
  const replacement = path.join(f.base, 'replacement.awbackup');
  // Even a valid authenticated package reusing an ID cannot bypass the content binding.
  await withPrivateTemp(async (stagingRoot) => {
    const changed = await collectSnapshot({ project: f.project, output: replacement, quiescent: true, stagingRoot });
    changed.id = snapshot.id; changed.createdAt = snapshot.createdAt;
    await writeStreamPackage(replacement, changed, stagingRoot, PASSWORD);
  });
  await assert.rejects(run(selection(f, 'restore', { packageFile: replacement, target, quiescent: true, approved: true, previewToken: preview.previewToken })), /重新预览/);
  await assert.rejects(readFile(path.join(target, '.awbackup-restore.json')), /ENOENT/);
});

test('桌面轮换增改删预览、删除授权、目标变化使预览失效', async (t) => {
  const f = await fixture(t), a = path.join(f.base, 'a'), b = path.join(f.base, 'b');
  await withOpenedPackage(f.packageFile, PASSWORD, async (prepared) => {
    for (const target of [a, b]) await restoreSnapshot(prepared.snapshot, target, { apply: true, writeEntry: prepared.writeEntry });
  });
  for (const workspace of [a, b]) await run(selection(f, 'sync-init', { workspace, quiescent: true, approved: true }));
  await writeFile(path.join(a, 'project', 'keep.txt'), 'daytime');
  await writeFile(path.join(a, 'project', 'new.txt'), 'new');
  await rm(path.join(a, 'project', 'remove.txt'));
  const incoming = path.join(f.base, 'handoff.awbackup');
  await run({ operation: 'sync-export', workspace: a, output: incoming, password: PASSWORD, confirmPassword: PASSWORD, quiescent: true });
  await withOpenedPackage(incoming, PASSWORD, async (prepared) => {
    const plan = await syncPlan(prepared, { workspace: b });
    // The core checks the reviewed plan again inside its mutation lock.
    await assert.rejects(importSync(prepared, { workspace: b, apply: true, quiescent: true, allowDelete: true,
      expectedPlan: { ...plan, baseline: 'different-reviewed-baseline' } }), /重新预览/);
    assert.equal(await readFile(path.join(b, 'project', 'keep.txt'), 'utf8'), 'initial');
  });
  const request = selection(f, 'sync-preview', { packageFile: incoming, workspace: b });
  const preview = await run(request);
  assert.equal(preview.canApply, true); assert.equal(preview.deletions, 1);
  assert.match(preview.summary, /删除  remove.txt/); assert.match(preview.summary, /修改  keep.txt/);
  const apply = { ...request, operation: 'sync-import', quiescent: true, approved: true, previewToken: preview.previewToken };
  await assert.rejects(run(apply), /包含删除/);
  await writeFile(path.join(b, 'project', 'keep.txt'), 'local work');
  await assert.rejects(run({ ...apply, allowDelete: true }), /重新预览/);
  const blocked = await run(request); assert.equal(blocked.canApply, false); assert.match(blocked.summary, /导入已阻止/);
  await writeFile(path.join(b, 'project', 'keep.txt'), 'initial');
  const fresh = await run(request);
  const applied = await run({ ...apply, allowDelete: true, previewToken: fresh.previewToken });
  assert.match(applied.summary, /项目文件已同步并校验/);
  assert.equal(await readFile(path.join(b, 'project', 'keep.txt'), 'utf8'), 'daytime');
  assert.match((await run({ operation: 'sync-status', workspace: b })).summary, /基线一致/);
  const duplicate = await run(request); assert.equal(duplicate.canApply, false); assert.match(duplicate.summary, /重复包/);
});

test('桌面边界拒绝未知操作、未停止写入、弱口令与不一致确认', async () => {
  await assert.rejects(run({ operation: 'arbitrary-shell' }), /不支持/);
  await assert.rejects(run({ operation: 'backup' }), /停止/);
  await assert.rejects(run({ operation: 'backup', quiescent: true, password: 'short', confirmPassword: 'short' }), /12/);
  await assert.rejects(run({ operation: 'backup', quiescent: true, password: PASSWORD, confirmPassword: 'wrong' }), /不一致/);
  await assert.rejects(run({ operation: 'restore', packageFile: 'unused', password: PASSWORD }), /停止/);
});

test('桌面 worker 单请求协议支持 UTF-8，失败不回显口令或 JSON 片段', async (t) => {
  const f = await fixture(t);
  const worker = path.join(ROOT, 'src', 'desktop-worker.js');
  const invoke = (input) => spawnSync(process.execPath, [worker], { input, encoding: 'utf8', timeout: 20000, windowsHide: true });
  const ok = invoke(JSON.stringify(selection(f, 'restore-preview', { target: path.join(f.base, '中文恢复') })));
  assert.equal(ok.status, 0, ok.stderr); assert.match(JSON.parse(ok.stdout).summary, /中文恢复/);
  assert.ok(!ok.stdout.includes(PASSWORD));
  const failed = invoke(JSON.stringify(selection(f, 'environment-check', { packageFile: path.join(f.base, PASSWORD) })));
  assert.equal(failed.status, 1); assert.ok(!failed.stdout.includes(PASSWORD)); assert.match(failed.stdout, /密码已隐藏/);
  const malformed = invoke('{"password":"secret-fixture",');
  assert.equal(malformed.status, 1); assert.ok(!malformed.stdout.includes('secret-fixture'));
  const oversized = invoke(' '.repeat(256 * 1024 + 1));
  assert.equal(oversized.status, 1); assert.match(oversized.stdout, /大小限制/);
});

test('Windows 原生进程桥正确传递中文、引号、尾斜杠及管道密码', { skip: process.platform !== 'win32' }, async (t) => {
  const f = await fixture(t), harness = path.join(f.base, 'BridgeProbe.cs'), executable = path.join(f.base, 'BridgeProbe.exe');
  await writeFile(harness, `using System; using System.Text; using AssistantBackup;
class BridgeProbe { static void Main(string[] args) { Console.InputEncoding = new UTF8Encoding(false); Console.OutputEncoding = new UTF8Encoding(false); Console.Write(DesktopBridge.Send(args[0], args[1], Console.In.ReadToEnd()).GetAwaiter().GetResult()); } }`);
  const compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const build = spawnSync(compiler, ['/nologo', '/target:exe', '/main:BridgeProbe', `/out:${executable}`, '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll', '/codepage:65001', path.join(ROOT, 'desktop', 'AssistantBackup.cs'), harness], { encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const probe = path.join(f.base, '中文 worker & probe.cjs');
  await writeFile(probe, `let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>data+=s);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({request:JSON.parse(data),argv:process.argv.slice(2)}))});`);
  const request = { password: PASSWORD, path: 'C:\\项目 空格\\引"号\\', empty: '' };
  const actual = spawnSync(executable, [process.execPath, probe], { input: JSON.stringify(request), encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(actual.status, 0, actual.stderr); assert.deepEqual(JSON.parse(actual.stdout).request, request);
  // Test quote algorithm against the actual Windows argument parser, not a copy of that algorithm.
  await writeFile(harness, `using System; using System.Diagnostics; using System.Text; using AssistantBackup;
class BridgeProbe { static void Main(string[] args) { var start = new ProcessStartInfo(args[0], DesktopBridge.Quote(args[1]) + " " + DesktopBridge.Quote("a\\\"b") + " " + DesktopBridge.Quote("C:\\\\space folder\\\\") + " " + DesktopBridge.Quote("")); start.UseShellExecute=false; start.CreateNoWindow=true; start.RedirectStandardInput=true; start.RedirectStandardOutput=true; start.StandardOutputEncoding=new UTF8Encoding(false); using(var p=Process.Start(start)){p.StandardInput.Write("{}");p.StandardInput.Close(); Console.OutputEncoding=new UTF8Encoding(false);Console.Write(p.StandardOutput.ReadToEnd());p.WaitForExit();} } }`);
  const rebuilt = spawnSync(compiler, ['/nologo', '/target:exe', '/main:BridgeProbe', `/out:${executable}`, '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll', '/codepage:65001', path.join(ROOT, 'desktop', 'AssistantBackup.cs'), harness], { encoding: 'utf8', windowsHide: true });
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  const quoted = spawnSync(executable, [process.execPath, probe], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(quoted.status, 0, quoted.stderr);
  assert.deepEqual(JSON.parse(quoted.stdout).argv, ['a"b', 'C:\\space folder\\', '']);
});
