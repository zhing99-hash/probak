import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot } from '../src/restore.js';
import { initializeSync, exportSync, importSync, syncPlan, syncStatus, rollbackSync, recoverSync } from '../src/project-sync.js';
import { readState, withWorkspaceMutex } from '../src/sync-storage.js';
import { validateSnapshot } from '../src/package.js';

const PASSWORD = 'project-sync-test-password';

async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-sync-test-'));
  t.after(async () => {
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-sync-test-'));
    await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const source = path.join(base, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'one.txt'), 'initial');
  await writeFile(path.join(source, 'delete.txt'), 'delete me');
  const initial = path.join(base, 'initial.awbackup');
  await createStreamBackup({ project: source, output: initial, quiescent: true }, PASSWORD);
  const a = path.join(base, 'a'), b = path.join(base, 'b');
  await withOpenedPackage(initial, PASSWORD, async (prepared) => {
    for (const workspace of [a, b]) {
      await restoreSnapshot(prepared.snapshot, workspace, { apply: true, writeEntry: prepared.writeEntry });
      await initializeSync(prepared, { workspace, quiescent: true });
    }
  });
  return { base, source, initial, a, b };
}

test('项目 A→B→A 轮换保留新增、修改和删除，排除数据不覆盖', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'daytime');
  await writeFile(path.join(f.a, 'project', 'new.txt'), 'new');
  await rm(path.join(f.a, 'project', 'delete.txt'));
  await writeFile(path.join(f.b, 'project', '.env'), 'local secret');
  await mkdir(path.join(f.b, 'project', 'node_modules'));
  await writeFile(path.join(f.b, 'project', 'node_modules', 'cache'), 'local cache');
  const daytime = path.join(f.base, 'daytime.awbackup');
  await exportSync({ workspace: f.a, output: daytime, quiescent: true }, PASSWORD);
  await withOpenedPackage(daytime, PASSWORD, async (prepared) => {
    const plan = await syncPlan(prepared, { workspace: f.b });
    assert.equal(plan.status, 'ready'); assert.equal(plan.deletions, 1);
    assert.deepEqual(plan.changes.map((change) => change.action).sort(), ['add', 'delete', 'modify']);
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true }), /--allow-delete/);
    assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
    await importSync(prepared, { workspace: f.b, apply: true, quiescent: true, allowDelete: true });
  });
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'daytime');
  await assert.rejects(readFile(path.join(f.b, 'project', 'delete.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.b, 'project', '.env'), 'utf8'), 'local secret');
  assert.equal(await readFile(path.join(f.b, 'project', 'node_modules', 'cache'), 'utf8'), 'local cache');
  await writeFile(path.join(f.b, 'project', 'one.txt'), 'nighttime');
  const night = path.join(f.base, 'night.awbackup');
  await exportSync({ workspace: f.b, output: night, quiescent: true }, PASSWORD);
  await withOpenedPackage(night, PASSWORD, async (prepared) => importSync(prepared, { workspace: f.a, apply: true, quiescent: true, allowDelete: true }));
  assert.equal(await readFile(path.join(f.a, 'project', 'one.txt'), 'utf8'), 'nighttime');
  assert.equal((await syncStatus({ workspace: f.a })).localChanges.length, 0);
  assert.equal((await syncStatus({ workspace: f.b })).localChanges.length, 0);
});

test('导入失败会撤销本次文件修改并恢复基线，恢复副本保留', async (t) => {
  const f = await setup(t);
  const before = await syncStatus({ workspace: f.b });
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'changed');
  await writeFile(path.join(f.a, 'project', 'new.txt'), 'added');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true, onStep: (point) => { if (point === 'file-written') throw new Error('injected failure'); } }), /已撤销本次写入/);
  });
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
  await assert.rejects(readFile(path.join(f.b, 'project', 'new.txt')), { code: 'ENOENT' });
  assert.equal((await syncStatus({ workspace: f.b })).baseline, before.baseline);
  assert.ok((await readdir(path.join(f.b, '.awbackup-sync-history'))).length > 1);
});

test('成功导入可回滚，导入后有新工作时拒绝回滚', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'changed');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  const imported = await withOpenedPackage(output, PASSWORD, async (prepared) => importSync(prepared, { workspace: f.b, apply: true, quiescent: true }));
  await writeFile(path.join(f.b, 'project', 'one.txt'), 'new local work');
  await assert.rejects(rollbackSync({ workspace: f.b, runId: imported.runId, apply: true, quiescent: true }), /新修改/);
  await writeFile(path.join(f.b, 'project', 'one.txt'), 'changed');
  await rollbackSync({ workspace: f.b, runId: imported.runId, apply: true, quiescent: true });
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
});

test('本机未导出修改与同一基线上的双端导出分叉均阻止覆盖', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'a work');
  const aPackage = path.join(f.base, 'a-work.awbackup');
  await exportSync({ workspace: f.a, output: aPackage, quiescent: true }, PASSWORD);
  await writeFile(path.join(f.b, 'project', 'one.txt'), 'b work');
  await withOpenedPackage(aPackage, PASSWORD, async (prepared) => {
    const plan = await syncPlan(prepared, { workspace: f.b });
    assert.equal(plan.status, 'blocked'); assert.ok(plan.localChanges.length);
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true }), /未导出修改/);
  });
  const bPackage = path.join(f.base, 'b-work.awbackup');
  await exportSync({ workspace: f.b, output: bPackage, quiescent: true }, PASSWORD);
  await withOpenedPackage(bPackage, PASSWORD, async (prepared) => {
    const plan = await syncPlan(prepared, { workspace: f.a });
    assert.equal(plan.status, 'blocked'); assert.equal(plan.localChanges.length, 0);
    assert.ok(plan.reasons.some((reason) => reason.includes('分叉')));
  });
  assert.equal(await readFile(path.join(f.a, 'project', 'one.txt'), 'utf8'), 'a work');
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'b work');
});

test('允许跳过中间完整包；重复包不覆盖本机工作，旧包不能倒退基线', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'first');
  const first = path.join(f.base, 'first.awbackup');
  await exportSync({ workspace: f.a, output: first, quiescent: true }, PASSWORD);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'second');
  const second = path.join(f.base, 'second.awbackup');
  await exportSync({ workspace: f.a, output: second, quiescent: true }, PASSWORD);
  await withOpenedPackage(second, PASSWORD, async (prepared) => {
    assert.equal((await syncPlan(prepared, { workspace: f.b })).status, 'ready');
    await importSync(prepared, { workspace: f.b, apply: true, quiescent: true });
    await writeFile(path.join(f.b, 'project', 'one.txt'), 'local after import');
    const result = await importSync(prepared, { workspace: f.b, apply: true, quiescent: true });
    assert.equal(result.status, 'duplicate');
    assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'local after import');
    const changed = structuredClone(prepared.snapshot);
    changed.entries.find((entry) => entry.kind === 'file').sha256 = '0'.repeat(64);
    assert.equal((await syncPlan({ snapshot: changed }, { workspace: f.b })).status, 'blocked');
  });
  await withOpenedPackage(first, PASSWORD, async (prepared) => {
    const plan = await syncPlan(prepared, { workspace: f.b });
    assert.equal(plan.status, 'blocked'); assert.ok(plan.reasons.some((reason) => reason.includes('旧包')));
  });
});

test('不同组和无轮换元数据的包拒绝，同步链不允许环或自引用', async (t) => {
  const f = await setup(t);
  await withOpenedPackage(f.initial, PASSWORD, async (prepared) => assert.rejects(syncPlan(prepared, { workspace: f.b }), /轮换元数据/));
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    const invalid = structuredClone(prepared.snapshot);
    invalid.sync.ancestors.push(invalid.sync.ancestors[0]);
    assert.throws(() => validateSnapshot(invalid), /同步元数据/);
    const other = structuredClone(prepared.snapshot);
    other.sync.groupId = '00000000-0000-4000-8000-000000000001';
    other.sync.ancestors[0].id = other.sync.groupId;
    await assert.rejects(syncPlan({ snapshot: other }, { workspace: f.b }), /不同同步组/);
  });
});

test('路径链接和文件/目录类型替换阻止原地写入', async (t) => {
  const f = await setup(t);
  const outside = path.join(f.base, 'outside'); await mkdir(outside);
  await mkdir(path.join(f.a, 'project', 'linked'));
  await writeFile(path.join(f.a, 'project', 'linked', 'new.txt'), 'incoming');
  await symlink(outside, path.join(f.b, 'project', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = path.join(f.base, 'linked.awbackup');
  await exportSync({ workspace: f.a, output: linked, quiescent: true }, PASSWORD);
  await withOpenedPackage(linked, PASSWORD, async (prepared) => {
    assert.equal((await syncPlan(prepared, { workspace: f.b })).status, 'blocked');
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true }), /链接路径/);
  });
  assert.deepEqual(await readdir(outside), []);
  await rm(path.join(f.a, 'project', 'one.txt'));
  await mkdir(path.join(f.a, 'project', 'one.txt'));
  await writeFile(path.join(f.a, 'project', 'one.txt', 'inside'), 'new type');
  const types = path.join(f.base, 'types.awbackup');
  await exportSync({ workspace: f.a, output: types, quiescent: true }, PASSWORD);
  await withOpenedPackage(types, PASSWORD, async (prepared) => assert.equal((await syncPlan(prepared, { workspace: f.b })).status, 'blocked'));
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
});

test('导出失败不推进基线、不替换已有包，也不撤销源项目工作', async (t) => {
  const f = await setup(t);
  const initial = await readFile(f.initial), before = await readState(f.a);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'unsaved handoff');
  await assert.rejects(exportSync({ workspace: f.a, output: f.initial, quiescent: true }, PASSWORD), /导出未完成/);
  assert.equal((await readState(f.a)).baseline.id, before.baseline.id);
  assert.deepEqual(await readFile(f.initial), initial);
  assert.equal(await readFile(path.join(f.a, 'project', 'one.txt'), 'utf8'), 'unsaved handoff');
  assert.ok((await syncStatus({ workspace: f.a })).localChanges.length > 0);
});

async function crashOperation(f, mode, file, point) {
  const temporary = path.join(f.base, `crash-temp-${mode}-${point}`); await mkdir(temporary);
  const script = fileURLToPath(new URL('../scripts/crash-sync.js', import.meta.url));
  const workspace = mode === 'import' ? f.b : f.a;
  const result = spawnSync(process.execPath, [script, mode, workspace, file, point], {
    input: PASSWORD + '\n', encoding: 'utf8', timeout: 30000,
    env: { ...process.env, TMP: temporary, TEMP: temporary, TMPDIR: temporary }
  });
  assert.equal(result.status, 17, result.stderr);
  return JSON.parse(result.stdout.trim()).runId;
}

test('进程在文件写入或基线写入后中断，都能按日志撤销并重试', async (t) => {
  for (const point of ['file-written', 'state-saved']) {
    const f = await setup(t);
    const baseline = (await readState(f.b)).baseline.id;
    await writeFile(path.join(f.a, 'project', 'one.txt'), 'incoming data');
    await writeFile(path.join(f.a, 'project', 'two.txt'), 'second incoming');
    const output = path.join(f.base, 'next.awbackup');
    await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
    const runId = await crashOperation(f, 'import', output, point);
    assert.equal((await syncStatus({ workspace: f.b })).runId, runId);
    assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'incoming data');
    await recoverSync({ workspace: f.b, runId, apply: true, quiescent: true });
    assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
    assert.equal((await readState(f.b)).baseline.id, baseline);
    await assert.rejects(readFile(path.join(f.b, 'project', 'two.txt')), { code: 'ENOENT' });
    await withOpenedPackage(output, PASSWORD, async (prepared) => importSync(prepared, { workspace: f.b, apply: true, quiescent: true }));
    assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'incoming data');
  }
});

test('导出中断恢复只还原基线，保留源工作并要求重新导出', async (t) => {
  const f = await setup(t), before = await readState(f.a);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'keep source work');
  const output = path.join(f.base, 'interrupted.awbackup');
  const runId = await crashOperation(f, 'export', output, 'package-ready');
  await recoverSync({ workspace: f.a, runId, apply: true, quiescent: true });
  assert.equal((await readState(f.a)).baseline.id, before.baseline.id);
  assert.equal(await readFile(path.join(f.a, 'project', 'one.txt'), 'utf8'), 'keep source work');
  assert.ok((await syncStatus({ workspace: f.a })).localChanges.length > 0);
  assert.ok((await readFile(output)).length > 0);
});

test('恢复使用系统释放的本地互斥；两个恢复调用不能同时写入', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'incoming');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  const runId = await crashOperation(f, 'import', output, 'file-written');
  const options = { workspace: f.b, runId, apply: true, quiescent: true };
  await withWorkspaceMutex(f.b, await readState(f.b), async () => {
    await assert.rejects(recoverSync(options), /另一个同步或恢复进程/);
    assert.equal((await syncStatus({ workspace: f.b })).runId, runId);
  });
  const attempts = await Promise.allSettled([recoverSync(options), recoverSync(options)]);
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'initial');
  assert.equal((await syncStatus({ workspace: f.b })).localChanges.length, 0);
});

test('额外写入阻止自动撤销，保留恢复副本；活跃锁不能被接管', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'incoming');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true, onStep: async (point) => {
      if (point === 'file-written') { await writeFile(path.join(f.b, 'project', 'one.txt'), 'concurrent local data'); throw new Error('external edit'); }
    } }), /自动撤销受阻/);
  });
  const pending = await syncStatus({ workspace: f.b });
  await assert.rejects(recoverSync({ workspace: f.b, runId: pending.runId, apply: true, quiescent: true }), /进程仍存在/);
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'concurrent local data');
  assert.equal(await readFile(path.join(f.b, '.awbackup-sync-history', pending.runId, 'before', 'one.txt'), 'utf8'), 'initial');
});

test('CLI 项目导出、预览、导入与状态查询可贯通，未确认不写入', async (t) => {
  const f = await setup(t);
  const script = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const run = (args, password = false) => spawnSync(process.execPath, [script, ...args, ...(password ? ['--password-stdin'] : [])], { input: password ? PASSWORD + '\n' : undefined, encoding: 'utf8', timeout: 30000 });
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'CLI work');
  const output = path.join(f.base, 'cli.awbackup');
  const exported = run(['sync-export', '--workspace', f.a, '--output', output, '--quiescent'], true);
  assert.equal(exported.status, 0, exported.stderr);
  const plan = run(['sync-plan', '--workspace', f.b, '--package', output], true);
  assert.equal(plan.status, 0, plan.stderr); assert.equal(JSON.parse(plan.stdout).status, 'ready');
  assert.notEqual(run(['sync-import', '--workspace', f.b, '--package', output], true).status, 0);
  const imported = run(['sync-import', '--workspace', f.b, '--package', output, '--apply', '--quiescent'], true);
  assert.equal(imported.status, 0, imported.stderr);
  const status = run(['sync-status', '--workspace', f.b]);
  assert.equal(status.status, 0, status.stderr); assert.equal(JSON.parse(status.stdout).localChanges.length, 0);
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'CLI work');
});

test('Git 内部引用不会因目录名像缓存或凭据而被排除', async (t) => {
  const f = await setup(t);
  const refs = path.join(f.a, 'project', '.git', 'refs', 'heads');
  await mkdir(path.join(refs, 'build'), { recursive: true });
  await writeFile(path.join(refs, 'build', 'main'), '1111111111111111111111111111111111111111\n');
  await writeFile(path.join(refs, 'secrets'), '2222222222222222222222222222222222222222\n');
  const output = path.join(f.base, 'git.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    const files = prepared.snapshot.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path);
    assert.ok(files.includes('.git/refs/heads/build/main'));
    assert.ok(files.includes('.git/refs/heads/secrets'));
    await importSync(prepared, { workspace: f.b, apply: true, quiescent: true });
  });
  assert.equal(await readFile(path.join(f.b, 'project', '.git', 'refs', 'heads', 'build', 'main'), 'utf8'), '1111111111111111111111111111111111111111\n');
});

test('实际写入前的外部修改，即使等于来包内容，也不能被失败撤销覆盖', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'same as external edit');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    await assert.rejects(importSync(prepared, { workspace: f.b, apply: true, quiescent: true, onStep: async (point) => {
      if (point === 'prepared') await writeFile(path.join(f.b, 'project', 'one.txt'), 'same as external edit');
    } }), /同步失败/);
  });
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'same as external edit');
  assert.ok((await syncStatus({ workspace: f.b })).localChanges.length > 0);
});

test('准备阶段中断尚未写入，恢复只清除任务状态并保留后续外部工作', async (t) => {
  const f = await setup(t);
  await writeFile(path.join(f.a, 'project', 'one.txt'), 'incoming');
  const output = path.join(f.base, 'next.awbackup');
  await exportSync({ workspace: f.a, output, quiescent: true }, PASSWORD);
  const runId = await crashOperation(f, 'import', output, 'prepared');
  await writeFile(path.join(f.b, 'project', 'one.txt'), 'work after crash');
  await recoverSync({ workspace: f.b, runId, apply: true, quiescent: true });
  assert.equal(await readFile(path.join(f.b, 'project', 'one.txt'), 'utf8'), 'work after crash');
  assert.ok((await syncStatus({ workspace: f.b })).localChanges.length > 0);
});
