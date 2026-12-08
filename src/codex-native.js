import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath, mkdir, open, readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { homedir } from 'node:os';
import { CodexAppServer, isolatedCodexEnv } from './codex-app-server.js';
import { jsonlLines, MAX_JSONL_LINE } from './jsonl.js';
import { isInside, validateRelative } from './policy.js';
import { verifyRestored } from './restore.js';
import { stableFile, writeAll } from './file-io.js';
import { ensureSpace } from './space.js';
import { withPrivateTemp } from './temp.js';

const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TESTED_CODEX_VERSION = '0.171.0-alpha.13.2';
export const NATIVE_CONFIG = `model = "gpt-5.5"
model_provider = "migration_probe"
cli_auth_credentials_store = "file"
sandbox_mode = "read-only"
approval_policy = "on-request"
[analytics]
enabled = false
[model_providers.migration_probe]
name = "Offline migration inspection"
base_url = "http://127.0.0.1:9/v1"
wire_api = "responses"
requires_openai_auth = false
`;

export async function codexVersion(executable = 'codex', home) {
  if (!home) return withPrivateTemp((directory) => codexVersion(executable, directory));
  const { stdout } = await run(executable, ['--version'], { cwd: home, env: isolatedCodexEnv(home), windowsHide: true, timeout: 5000, maxBuffer: 65536 });
  const match = /^codex-cli ([^\s]+)$/m.exec(stdout.trim());
  if (!match) throw new Error('无法识别 Codex 版本');
  if (match[1] !== TESTED_CODEX_VERSION) throw new Error(`仅验证了 Codex ${TESTED_CODEX_VERSION}，当前版本不能进行原生准备`);
  return match[1];
}

async function* entryChunks(prepared, entry) {
  if (prepared.chunks) yield* prepared.chunks(entry);
  else yield Buffer.from(entry.content, 'base64');
}

function mappedPath(value, source, target) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || !isInside(source, path.resolve(value))) throw new Error('会话引用项目范围外或不兼容的路径；不能自动映射');
  return path.join(target, path.relative(source, path.resolve(value)));
}

async function transform(prepared, entry, { session, source, target, version, write }) {
  let lineNumber = 0, changes = 0, metadata = 0, sessionCwd;
  for await (const line of jsonlLines(entryChunks(prepared, entry))) {
    let record;
    try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line.bytes)); }
    catch { throw new Error('会话存在无效 JSONL 或编码，不能进行原生准备'); }
    if (!record || !['session_meta', 'turn_context', 'response_item', 'event_msg', 'compacted'].includes(record.type) || record.ordinal !== undefined) throw new Error('未知或分页会话格式，不能进行原生准备');
    const payload = record.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('会话记录结构不受支持');
    let changed = false;
    const mapObject = (object) => {
      if (object.cwd !== undefined) { object.cwd = mappedPath(object.cwd, source, target); sessionCwd = object.cwd; changed = true; changes++; }
      if (object.runtime_workspace_roots != null) {
        if (!Array.isArray(object.runtime_workspace_roots)) throw new Error('运行目录格式不受支持');
        object.runtime_workspace_roots = object.runtime_workspace_roots.map((value) => mappedPath(value, source, target));
        changed = true; changes += object.runtime_workspace_roots.length;
      }
    };
    if (record.type === 'session_meta') {
      if (lineNumber !== 0 || ++metadata !== 1 || payload.id !== session || (payload.session_id !== undefined && payload.session_id !== session)) throw new Error('会话 ID 或首行元数据不匹配');
      if (payload.cli_version !== version || !['cli', 'vscode'].includes(payload.source) ||
          (payload.history_mode !== undefined && payload.history_mode !== 'legacy') ||
          payload.forked_from_id != null || payload.history_base != null || payload.parent_thread_id != null ||
          payload.creator_user_id != null || payload.creator_account_id != null || payload.account_scoped === true) throw new Error('源版本、来源、账户关联或会话依赖尚不支持原生准备');
      if (typeof payload.cwd !== 'string') throw new Error('首行缺少项目路径');
      mapObject(payload);
    } else {
      if (!metadata) throw new Error('首行不是会话元数据');
      if (record.type === 'turn_context') mapObject(payload);
      if (record.type === 'event_msg' && payload.type === 'thread_settings_applied') {
        if (!payload.thread_settings || typeof payload.thread_settings !== 'object') throw new Error('会话设置格式不受支持');
        mapObject(payload.thread_settings);
      }
    }
    const bytes = changed ? Buffer.from(JSON.stringify(record) + (line.bytes.at(-1) === 13 ? '\r' : '')) : line.bytes;
    if (bytes.length > MAX_JSONL_LINE) throw new Error('映射后 JSONL 单行过大');
    if (write) { await write(bytes); if (line.newline) await write(Buffer.from('\n')); }
    lineNumber++;
  }
  if (metadata !== 1) throw new Error('缺少会话元数据');
  return { records: lineNumber, mappedFields: changes, sessionCwd };
}

async function absent(target) {
  try { await lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('原生目标已存在；只能准备全新的独立 Codex 目录');
}

export async function nativePlan(prepared, { restored, target, session, executable = 'codex' }) {
  if (!UUID.test(session || '')) throw new Error('请指定合法的会话 UUID');
  if (!restored || !target) throw new Error('请指定已恢复目录与新的 Codex 目录');
  const version = await codexVersion(executable);
  await verifyRestored(prepared.snapshot, restored);
  const project = await realpath(path.join(path.resolve(restored), 'project'));
  const source = prepared.snapshot.datasets.find((dataset) => dataset.id === 'project').source;
  if (!path.isAbsolute(source)) throw new Error('源项目路径与当前操作系统不兼容');
  const parent = await realpath(path.dirname(path.resolve(target)));
  const destination = path.join(parent, path.basename(target));
  const currentHome = path.resolve(process.env.CODEX_HOME || path.join(homedir(), '.codex'));
  if (destination === currentHome || isInside(path.resolve(restored), destination) || prepared.snapshot.datasets.some((dataset) => isInside(path.resolve(dataset.source), destination))) throw new Error('请使用恢复目录和源数据目录之外的独立 Codex 目录');
  await absent(destination);
  const matches = prepared.snapshot.entries.filter((entry) => entry.dataset === 'codex' && entry.kind === 'file' &&
    /^sessions\//.test(entry.path) && path.basename(entry.path).endsWith(`-${session}.jsonl`));
  if (matches.length !== 1) throw new Error('未找到唯一的未归档、未压缩会话文件');
  const entry = matches[0];
  const stats = await transform(prepared, entry, { session, source, target: project, version });
  let mappedDirectory;
  try { mappedDirectory = await lstat(stats.sessionCwd); } catch { throw new Error('映射后的工作目录不存在，不能准备原生会话'); }
  if (!mappedDirectory.isDirectory() || mappedDirectory.isSymbolicLink()) throw new Error('映射后的工作目录必须是非链接目录');
  await ensureSpace(parent, entry.size + MAX_JSONL_LINE);
  return {
    snapshotId: prepared.snapshot.id, session, version, target: destination, project, sourceProject: source, rollout: entry.path,
    ...stats, mode: '准备独立离线 Codex 目录；不复制索引、认证、配置、Skills、MCP 或外部附件',
    limitations: ['仅支持此版本的独立 legacy cli/vscode 会话；拒绝分支、分页、账户绑定和额外工作区。', '仅映射已知结构化 cwd 和 runtime_workspace_roots；历史文本、工具参数及权限路径保留原样。', '原生读取需另外执行 codex-check；真实模型续接尚未验证。']
  };
}

async function writeNew(file, value) {
  const handle = await open(file, 'wx', 0o600);
  try { await writeAll(handle, Buffer.from(value)); await handle.sync(); }
  finally { await handle.close(); }
}

export async function prepareNative(prepared, options) {
  if (!options.apply) throw new Error('请先查看 codex-prepare-plan，再使用 --apply');
  const plan = await nativePlan(prepared, options);
  await mkdir(plan.target, { mode: 0o700 });
  const marker = path.join(plan.target, '.awbackup-native.json');
  await writeNew(marker, JSON.stringify({ status: 'incomplete', runId: randomUUID() }));
  try {
    await writeNew(path.join(plan.target, 'config.toml'), NATIVE_CONFIG);
    const entry = prepared.snapshot.entries.find((item) => item.dataset === 'codex' && item.path === plan.rollout);
    const rollout = path.join(plan.target, ...plan.rollout.split('/'));
    await mkdir(path.dirname(rollout), { recursive: true, mode: 0o700 });
    const file = await open(rollout, 'wx', 0o600), hash = createHash('sha256');
    try {
      await transform(prepared, entry, { session: plan.session, source: plan.sourceProject, target: plan.project, version: plan.version,
        write: async (bytes) => { hash.update(bytes); await writeAll(file, bytes); } });
      await file.sync();
    } finally { await file.close(); }
    const metadata = { ...plan, status: 'complete', sha256: hash.digest('hex') };
    const handle = await open(marker, 'r+');
    try { await handle.truncate(0); await writeAll(handle, Buffer.from(JSON.stringify(metadata, null, 2))); await handle.sync(); }
    finally { await handle.close(); }
    return { ...plan, status: '独立目录已准备；原生读取待验证' };
  } catch (error) { throw new Error(`原生目录准备未完成，原始归档未覆盖。原因: ${error.message}`); }
}

async function boundedMetadata(file, limit) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('原生目录元数据类型或大小无效');
  return readFile(file, 'utf8');
}

export async function checkNative({ home, session, executable = 'codex' }) {
  if (!home || !UUID.test(session || '')) throw new Error('请指定独立 Codex 目录与会话 UUID');
  const root = path.resolve(home), stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('独立 Codex 目录无效');
  const state = JSON.parse(await boundedMetadata(path.join(root, '.awbackup-native.json'), 65536));
  if (state.status !== 'complete' || state.session !== session || state.version !== TESTED_CODEX_VERSION) throw new Error('独立目录未完成、版本或会话不匹配');
  if (await boundedMetadata(path.join(root, 'config.toml'), 4096) !== NATIVE_CONFIG) throw new Error('离线检查配置已变更；请勿以此命令启动其他配置');
  validateRelative(state.rollout);
  let current = root;
  const parts = state.rollout.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const item = await lstat(current);
    if (item.isSymbolicLink() || !(index === parts.length - 1 ? item.isFile() : item.isDirectory())) throw new Error('会话路径含链接或类型错误');
  }
  if ((await stableFile(current, { maxBytes: 16 * 1024 ** 3 })).sha256 !== state.sha256) throw new Error('准备后的会话发生变化');
  await codexVersion(executable, root);
  const client = new CodexAppServer({ executable, home: root });
  try {
    await client.initialize();
    const result = await client.request('thread/read', { threadId: session, includeTurns: false });
    if (result.thread?.id !== session || path.resolve(result.thread.cwd) !== path.resolve(state.sessionCwd)) throw new Error('Codex 返回的会话或项目路径与计划不符');
    return { status: 'Codex 原生元数据读取通过', version: state.version, session, project: state.project, cwd: result.thread.cwd, modelTurn: '未发起；未验证真实模型续接' };
  } finally { await client.close(); }
}
