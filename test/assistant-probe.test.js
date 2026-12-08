import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeAssistants } from '../src/assistant-probe.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function setup(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-adapter-probe-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('awb-adapter-probe-'));
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const workbuddyHome = path.join(base, '.workbuddy'), dshHome = path.join(base, '.dsh');
  await mkdir(workbuddyHome); await mkdir(dshHome);
  const getMetadata = async () => [
    { id: 'workbuddy', fileVersion: '5.12.3', productVersion: '5.12.3.0', versionSource: 'executable-metadata', processState: 'observed-running' },
    { id: 'deepseek-harness', fileVersion: '0.2.2-rc.5', productVersion: '0.2.2.0', versionSource: 'executable-metadata', processState: 'not-observed' }
  ];
  return { base, workbuddyHome, dshHome, getMetadata };
}

test('其他助手探测只返回候选统计与版本，不读取正文、凭据或宣称迁移可用', async (t) => {
  const f = await setup(t);
  await mkdir(path.join(f.workbuddyHome, 'projects', 'private-project-name'), { recursive: true });
  await writeFile(path.join(f.workbuddyHome, 'projects', 'private-project-name', 'private-session-id.jsonl'), 'conversation-secret');
  await writeFile(path.join(f.workbuddyHome, 'workbuddy.db'), 'database-secret');
  await writeFile(path.join(f.workbuddyHome, 'settings.json'), 'configuration-secret');
  await writeFile(path.join(f.workbuddyHome, 'account-sensitive-name'), 'token-secret');
  await mkdir(path.join(f.dshHome, 'profiles', 'private-profile'), { recursive: true });
  await writeFile(path.join(f.dshHome, 'profiles', 'private-profile', 'credentials.yaml'), 'profile-secret');
  await writeFile(path.join(f.dshHome, '.credentials.yaml'), 'root-secret');
  const result = await probeAssistants(f), output = JSON.stringify(result);
  const wb = result.assistants[0], dsh = result.assistants[1];
  assert.equal(wb.homeState, 'found'); assert.equal(wb.installation.fileVersion, '5.12.3');
  assert.equal(wb.installation.processState, 'observed-running');
  assert.equal(wb.items.find((x) => x.name === 'projects').jsonlFiles, 1);
  assert.equal(wb.items.find((x) => x.name === 'workbuddy.db').databaseCandidates, 1);
  assert.equal(wb.unclassifiedRootEntries, 1); assert.equal(dsh.unclassifiedRootEntries, 1);
  assert.equal(dsh.installation.fileVersion, '0.2.2-rc.5');
  for (const assistant of result.assistants) {
    assert.equal(assistant.installation.compatibility, 'unverified');
    assert.equal(assistant.capabilities.encryptedArchive, assistant.id === 'workbuddy' ? 'experimental-allowlist-v1' : 'experimental-jsonl-local-v1');
    assert.equal(assistant.capabilities.nativeResume, 'unverified');
  }
  for (const hidden of ['conversation-secret', 'database-secret', 'configuration-secret', 'account-sensitive-name',
    'private-project-name', 'private-session-id', 'token-secret', 'profile-secret', 'private-profile', 'root-secret']) assert.ok(!output.includes(hidden), hidden);
});

test('助手根、父目录和候选子目录的链接不被用于扫描外部数据', async (t) => {
  const f = await setup(t), outside = path.join(f.base, 'outside');
  await mkdir(path.join(outside, 'projects'), { recursive: true });
  await writeFile(path.join(outside, 'projects', 'outside.jsonl'), 'not-scanned');
  await symlink(outside, path.join(f.workbuddyHome, 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  let result = await probeAssistants(f);
  const linked = result.assistants[0].items.find((x) => x.name === 'projects');
  assert.equal(linked.files, 0); assert.equal(linked.linksSkipped, 1);
  const rootLink = path.join(f.base, 'root-link');
  await symlink(outside, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
  result = await probeAssistants({ ...f, workbuddyHome: rootLink, dshHome: path.join(rootLink, 'projects') });
  assert.ok(result.assistants.every((x) => x.homeState === 'unavailable-or-linked' && x.items.length === 0));
});

test('深度和共享条目预算到达上限时明确标记不完整', async (t) => {
  const f = await setup(t);
  const deep = path.join(f.workbuddyHome, 'projects', 'a', 'b', 'c', 'd', 'e');
  await mkdir(deep, { recursive: true }); await writeFile(path.join(deep, 'unvisited.jsonl'), 'hidden');
  await mkdir(path.join(f.dshHome, 'sessions'));
  for (let batch = 0; batch < 21; batch++) await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(path.join(f.dshHome, 'sessions', `${batch}-${i}.jsonl`), 'x')));
  const result = await probeAssistants(f);
  assert.equal(result.assistants[0].scanPartial, true); assert.equal(result.assistants[1].scanPartial, true);
  assert.ok(result.assistants[1].items.find((x) => x.name === 'sessions').files < 2100);
  assert.equal(result.limits.entries, 2048);
});

test('失败的安装元数据查询、未知版本及缺失目录不会被当作已关闭或兼容', async (t) => {
  const f = await setup(t);
  let result = await probeAssistants({ ...f, workbuddyHome: path.join(f.base, 'missing'), getMetadata: async () => { throw new Error('metadata-secret'); } });
  assert.equal(result.assistants[0].homeState, 'not-found');
  assert.ok(result.assistants.every((x) => x.installation.processState === 'unknown' && x.installation.compatibility === 'unverified'));
  assert.ok(!JSON.stringify(result).includes('metadata-secret'));
  result = await probeAssistants({ ...f, getMetadata: async () => [{ id: 'workbuddy', fileVersion: 'invalid-version\nsecret', processState: 'closed' }] });
  assert.equal(result.assistants[0].installation.fileVersion, null); assert.equal(result.assistants[0].installation.processState, 'unknown');
  await assert.rejects(probeAssistants({ ...f, dshHome: '' }), /参数无效/);
});

test('adapter-probe CLI 无需密码或项目，可指定隔离目录；错误参数失败', async (t) => {
  const f = await setup(t), cli = path.join(ROOT, 'src', 'cli.js');
  const result = spawnSync(process.execPath, [cli, 'adapter-probe', '--workbuddy-home', f.workbuddyHome, '--dsh-home', f.dshHome],
    { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'assistant-adapter-probe-v1'); assert.equal(report.assistants[0].home, f.workbuddyHome);
  assert.equal(report.assistants[1].home, f.dshHome);
  assert.equal(report.assistants[0].capabilities.isolatedRestore, 'new-directory-only');
  const rejected = spawnSync(process.execPath, [cli, 'adapter-probe', '--apply'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /参数无效/);
});
