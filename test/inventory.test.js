import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInventory } from '../src/inventory.js';

test('清单保留项目与 Git 文件，排除敏感文件和依赖，并报告数据库', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awbackup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, '项目');
  const codex = path.join(dir, 'codex');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await mkdir(path.join(project, 'node_modules'));
  await mkdir(path.join(codex, 'sessions'), { recursive: true });
  await writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main');
  await writeFile(path.join(project, '未提交.txt'), 'data');
  await writeFile(path.join(project, '.env'), 'SECRET=private');
  await writeFile(path.join(project, '.env.example'), 'SECRET=');
  await writeFile(path.join(project, 'data.db'), 'database');
  await writeFile(path.join(project, 'node_modules', 'cache'), 'ignored');
  await writeFile(path.join(codex, 'sessions', 'one.jsonl'), 'session');
  await writeFile(path.join(codex, 'auth.json'), 'private');
  const inventory = await createInventory({ project, codexHome: codex });
  assert.equal(inventory.project.files, 4);
  assert.deepEqual(inventory.project.databases, ['data.db']);
  assert.ok(inventory.project.excluded.some((x) => x.path === '.env'));
  assert.ok(inventory.project.excluded.some((x) => x.path === 'node_modules'));
  assert.equal(inventory.codex.items.find((x) => x.name === 'sessions').files, 1);
  assert.ok(!JSON.stringify(inventory).includes('private'));
  assert.ok(!inventory.codex.items.some((x) => x.name === 'auth.json'));
});

test('项目内的 Codex 数据目录不会被重复扫描', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awbackup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const codex = path.join(dir, '.codex');
  await mkdir(path.join(codex, 'sessions'), { recursive: true });
  await writeFile(path.join(codex, 'sessions', 'a'), 's');
  const inventory = await createInventory({ project: dir, codexHome: codex });
  assert.equal(inventory.project.files, 0);
  assert.ok(inventory.project.excluded.some((x) => x.path === '.codex'));
});

test('不跟随目录链接', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awbackup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const external = path.join(dir, 'external');
  await mkdir(project); await mkdir(external);
  await writeFile(path.join(external, 'secret'), 'outside');
  await symlink(external, path.join(project, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const inventory = await createInventory({ project, codexHome: path.join(dir, 'missing') });
  assert.equal(inventory.project.files, 0);
  assert.ok(inventory.project.excluded.some((x) => x.path === 'link'));
});

test('命令参数不正确时返回非零状态', () => {
  const result = spawnSync(process.execPath, ['src/cli.js', 'scan'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--project/);
});

test('Codex 根目录为链接时不扫描其内容', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awbackup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const external = path.join(dir, 'external');
  const codex = path.join(dir, 'linked-codex');
  await mkdir(project); await mkdir(path.join(external, 'sessions'), { recursive: true });
  await writeFile(path.join(external, 'sessions', 'record'), 'private');
  await symlink(external, codex, process.platform === 'win32' ? 'junction' : 'dir');
  const inventory = await createInventory({ project, codexHome: codex });
  assert.ok(inventory.codex.items.every((x) => x.status === '根目录为链接，未扫描'));
});
