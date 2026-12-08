import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from '../third_party/smol-toml/dist/index.js';
import { collectSnapshot, migrationDocument } from '../src/snapshot.js';
import { captureEnvironment } from '../src/environment.js';
import { checkEnvironment } from '../src/environment-check.js';
import { validateEnvironment } from '../src/environment-schema.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot } from '../src/restore.js';

const SECRET = 'never-print-private-value-e16ab';
const PASSWORD = 'environment-test-password-123';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-environment-test-'));
  t.after(async () => {
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-environment-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  const project = path.join(base, 'project'), skills = path.join(base, 'skills');
  await mkdir(project); await mkdir(path.join(skills, 'example'), { recursive: true });
  await writeFile(path.join(skills, 'example', 'SKILL.md'), '# A skill\n');
  await writeFile(path.join(skills, 'example', 'helper.js'), 'export const value = 1;');
  await writeFile(path.join(skills, 'example', '.env'), SECRET);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ engines: { node: '>=24' }, packageManager: 'pnpm@9.1.0', dependencies: { private: `https://user:${SECRET}@example.invalid` } }));
  await writeFile(path.join(project, 'pyproject.toml'), '[project]\nrequires-python = ">=3.11,<4"\n');
  await writeFile(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: {
    stdio: { command: 'node', args: ['--token', SECRET], env: { INLINE_TOKEN: SECRET }, env_vars: ['INHERITED_TOKEN'] },
    remote: { url: `https://user:${SECRET}@example.invalid/${SECRET}?token=${SECRET}`, bearer_token_env_var: 'BEARER_TOKEN', http_headers: { Authorization: SECRET }, env_http_headers: { 'X-Key': 'HEADER_TOKEN' } },
    disabled: { command: SECRET, args: [SECRET], enabled: false }
  } }));
  const mcpConfig = path.join(base, 'global.toml');
  await writeFile(mcpConfig, `[mcp_servers.global]\ncommand = "python"\nargs = ["${SECRET}"]\nenv_vars = ["GLOBAL_TOKEN"]\n[mcp_servers.global.env]\nPRIVATE_VALUE = "${SECRET}"\n`);
  const snapshot = await collectSnapshot({ project, skills, mcpConfig, quiescent: true });
  return { base, project, skills, mcpConfig, snapshot };
}

test('提取 JSON/TOML 的 MCP 与运行环境，清单和迁移文档不保留配置秘密值', async (t) => {
  const f = await fixture(t);
  const env = f.snapshot.environment;
  assert.equal(env.mcp.length, 4);
  assert.deepEqual(env.runtimes.map((item) => item.kind).sort(), ['node', 'pnpm', 'python']);
  assert.equal(env.skills[0].files, 2);
  assert.equal(env.skills[0].excluded, 1);
  assert.ok(env.mcp.find((item) => item.name === 'remote').variables.some((value) => value.name === 'BEARER_TOKEN'));
  assert.equal(env.mcp.find((item) => item.name === 'remote').inlineHeaders, 1);
  assert.equal(env.mcp.find((item) => item.name === 'disabled').launcher, 'custom');
  assert.ok(!JSON.stringify(env).includes(SECRET));
  assert.ok(!migrationDocument(f.snapshot).includes(SECRET));
  assert.ok(migrationDocument(f.snapshot).includes('INLINE_TOKEN'));
  assert.ok(migrationDocument(f.snapshot).includes('需人工补齐'));
});

test('目标技能比较覆盖辅助文件，忽略同策略排除项，发现变化和缺失', async (t) => {
  const f = await fixture(t);
  const target = path.join(f.base, 'target-skills'); await cp(f.skills, target, { recursive: true });
  const same = await checkEnvironment(f.snapshot, { targetSkills: target, env: {} });
  assert.match(same.skills[0].status, /备份范围内一致/);
  await writeFile(path.join(target, 'example', 'helper.js'), 'changed helper');
  const changed = await checkEnvironment(f.snapshot, { targetSkills: target, env: {} });
  assert.match(changed.skills[0].status, /内容不同/);
  const missing = path.join(f.base, 'missing-skills'); await mkdir(missing);
  assert.match((await checkEnvironment(f.snapshot, { targetSkills: missing, env: {} })).skills[0].status, /未发现/);
  assert.match((await checkEnvironment(f.snapshot, { env: {} })).skills[0].status, /未指定/);
});

test('检查不执行 PATH 文件或配置命令，不输出环境变量值，不将存在当作授权成功', async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.base, 'bin'); await mkdir(bin);
  const marker = path.join(f.base, 'executed');
  await writeFile(path.join(bin, process.platform === 'win32' ? 'node.cmd' : 'node'), `echo unsafe > "${marker}"\n`, { mode: 0o755 });
  const result = await checkEnvironment(f.snapshot, { env: { PATH: bin, INHERITED_TOKEN: SECRET, BEARER_TOKEN: SECRET, HEADER_TOKEN: SECRET } });
  assert.match(result.mcp.find((item) => item.name === 'stdio').launcher, /已发现文件/);
  assert.match(result.mcp.find((item) => item.name === 'stdio').variables.find((item) => item.name === 'INLINE_TOKEN').status, /未保存内联值/);
  assert.match(result.mcp.find((item) => item.name === 'remote').variables.find((item) => item.name === 'BEARER_TOKEN').status, /授权未核验/);
  assert.ok(!JSON.stringify(result).includes(SECRET));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('不跟随目标技能目录链接，也不跟随显式配置文件的链接', async (t) => {
  const f = await fixture(t);
  const link = path.join(f.base, 'linked-skills');
  await symlink(f.skills, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match((await checkEnvironment(f.snapshot, { targetSkills: link, env: {} })).skills[0].status, /无法核验/);
  const configLink = path.join(f.base, 'linked-config.json');
  await symlink(f.project, configLink, process.platform === 'win32' ? 'junction' : 'dir');
  const env = await captureEnvironment({ ...f.snapshot, environment: undefined }, { mcpConfig: configLink });
  assert.equal(env.sources.at(-1).status, '超过大小上限或无法读取');
});

test('解析失败不泄露 TOML/JSON 错误片段，过大配置明确标为未解析', async (t) => {
  const f = await fixture(t);
  await writeFile(f.mcpConfig, `[mcp_servers.bad]\nurl = "${SECRET}`);
  const env = await captureEnvironment(f.snapshot, { mcpConfig: f.mcpConfig });
  assert.equal(env.sources.at(-1).status, '格式不受支持或无效');
  assert.ok(!JSON.stringify(env).includes(SECRET));
  await writeFile(f.mcpConfig, 'x'.repeat(512 * 1024 + 1));
  const large = await captureEnvironment(f.snapshot, { mcpConfig: f.mcpConfig });
  assert.equal(large.sources.at(-1).status, '超过大小上限或无法读取');
});

test('Codex 全局配置只保存 MCP 元数据，不将原配置或秘密值纳入归档', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.base, 'codex'); await mkdir(home);
  await writeFile(path.join(home, 'config.toml'), `[mcp_servers.docs]\nurl = "https://example.invalid/${SECRET}"\nbearer_token_env_var = "DOCS_TOKEN"\n`);
  const snapshot = await collectSnapshot({ project: f.project, codexHome: home, quiescent: true });
  assert.ok(snapshot.environment.mcp.some((item) => item.name === 'docs'));
  assert.ok(snapshot.excluded.some((item) => item.dataset === 'codex' && item.path === 'config.toml'));
  assert.ok(!snapshot.entries.some((item) => item.dataset === 'codex' && item.path === 'config.toml'));
  assert.ok(!JSON.stringify(snapshot.environment).includes(SECRET));
});

test('环境清单拒绝额外秘密字段、不安全安装路径和任意版本指令', async (t) => {
  const f = await fixture(t);
  const extra = structuredClone(f.snapshot.environment); extra.raw_token = SECRET;
  assert.throws(() => validateEnvironment(extra), /环境清单格式无效/);
  const traversal = structuredClone(f.snapshot.environment); traversal.skills[0].installPath = '../outside';
  assert.throws(() => validateEnvironment(traversal));
  const command = structuredClone(f.snapshot.environment); command.runtimes[0].requirement = 'run arbitrary-command';
  assert.throws(() => validateEnvironment(command));
});

test('旧包没有环境清单时，不访问其中记录的源机器路径', async () => {
  const result = await checkEnvironment({ datasets: [{ source: 'Z:\\not-accessible-original-machine' }] });
  assert.match(result.status, /未读取原电脑路径/);
  assert.deepEqual(result.skills, []);
});

test('固定版本 TOML 解析器处理连续注释、拒绝残缺数组和危险键', () => {
  assert.equal(parseToml('# comment\n'.repeat(8000) + 'key = "value"').key, 'value');
  assert.throws(() => parseToml('a=[1 #'));
  assert.throws(() => parseToml('__proto__.x = "value"', { unsafeKeyBehaviour: 'throw' }));
});

test('新包环境清单加密往返、恢复文档与 CLI 检查保持不泄露配置值', async (t) => {
  const f = await fixture(t);
  const output = path.join(f.base, 'environment.awbackup');
  const restored = path.join(f.base, 'restored');
  await createStreamBackup({ project: f.project, skills: f.skills, mcpConfig: f.mcpConfig, output, quiescent: true }, PASSWORD);
  await withOpenedPackage(output, PASSWORD, async (prepared) => {
    assert.ok(!JSON.stringify(prepared.snapshot.environment).includes(SECRET));
    await restoreSnapshot(prepared.snapshot, restored, { apply: true, writeEntry: prepared.writeEntry });
  });
  assert.ok(!(await readFile(path.join(restored, 'MIGRATION.md'), 'utf8')).includes(SECRET));
  const metadata = JSON.parse(await readFile(path.join(restored, 'MANIFEST.json'), 'utf8'));
  assert.ok(!JSON.stringify(metadata.environment).includes(SECRET));
  for (const command of ['environment-report', 'environment-check']) {
    const result = spawnSync(process.execPath, [CLI, command, '--package', output, '--password-stdin'], { input: PASSWORD + '\n', encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(SECRET));
    assert.ok(JSON.parse(result.stdout).mcp.length > 0);
  }
});
