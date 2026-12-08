import { open, lstat, realpath, mkdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { createZstdDecompress } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DSH_VERSION, DSH_LAYOUT_COMMIT, DSH_CURRENT_FORMAT, classifyDshEntry, summarizeDsh } from './dsh.js';
import { readExact, stableFile } from './file-io.js';
import { verifyRestored } from './restore.js';
import { withPrivateTemp } from './temp.js';
import { jsonlLines } from './jsonl.js';

const MAX_LOG = 16 * 1024 * 1024, MAX_LOGS = 64 * 1024 * 1024, MAX_STAGE = 128 * 1024 * 1024;
export const DSH_NATIVE_LIMITS = Object.freeze({ maxLog: MAX_LOG, maxLogs: MAX_LOGS, maxStage: MAX_STAGE });
const WORKER = fileURLToPath(new URL('./dsh-native-worker.cjs', import.meta.url));

// Read only the small install manifest through ASAR's bounded header; never execute it to detect a version.
async function installManifest(archive) {
  const handle = await open(archive, 'r');
  try {
    const stat = await handle.stat(), initial = await readExact(handle, 16, 0);
    const headerBytes = initial.readUInt32LE(4), jsonBytes = initial.readUInt32LE(12);
    if (jsonBytes > 16 * 1024 * 1024 || jsonBytes > headerBytes - 8 || headerBytes + 8 > stat.size) throw new Error('DSH 安装归档头无效');
    let entry;
    try { entry = JSON.parse((await readExact(handle, jsonBytes, 16)).toString('utf8')).files?.['package.json']; }
    catch { throw new Error('DSH 安装清单无法解析'); }
    const offset = Number(entry?.offset), size = entry?.size;
    if (entry?.unpacked || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 1 || size > 65536 || 8 + headerBytes + offset + size > stat.size) throw new Error('DSH 安装清单位置无效');
    try { return JSON.parse((await readExact(handle, size, 8 + headerBytes + offset)).toString('utf8')); }
    catch { throw new Error('DSH 安装清单无法解析'); }
  } finally { await handle.close(); }
}

export async function inspectDshInstall(install) {
  if (process.platform !== 'win32' || !install) throw new Error('请使用 Windows 并显式指定可信的 DSH 安装目录');
  const root = await realpath(install), executable = path.join(root, 'DeepSeek Harness.exe'), archive = path.join(root, 'resources', 'app.asar');
  for (const file of [executable, path.join(root, 'resources'), archive]) {
    const stat = await lstat(file);
    if (stat.isSymbolicLink() || (file.endsWith('resources') ? !stat.isDirectory() : !stat.isFile())) throw new Error('DSH 安装路径包含链接或类型不符');
  }
  const info = await installManifest(archive);
  if (info.name !== '@deepseek-ai/dsh-desktop' || info.version !== DSH_VERSION || info.dshBuildCommit !== DSH_LAYOUT_COMMIT || info.dshBuildDirty !== false) throw new Error('DSH 原生读取仅验证了固定版本与构建提交；当前安装不匹配');
  const files = [];
  for (const file of [executable, archive]) files.push({ path: file, ...await stableFile(file, { maxBytes: 512 * 1024 * 1024 }) });
  return { root, executable, version: info.version, commit: info.dshBuildCommit, files };
}

export async function runDshWorker(runtime, script, request, temporary, { timeout = 30000 } = {}) {
  const home = path.join(temporary, 'isolated-user');
  await mkdir(home, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|COMSPEC)$/i.test(key)));
  Object.assign(env, { ELECTRON_RUN_AS_NODE: '1', USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: temporary, TMP: temporary, DSH_HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home });
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > 256 * 1024) throw new Error('DSH 检查请求超出上限');
  return new Promise((resolve, reject) => {
    const child = execFile(runtime.executable, ['--expose-internals', '--max-old-space-size=256', script], {
      cwd: temporary, env, windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8'
    }, (error, stdout) => {
      if (error) return reject(new Error('DSH 原生读取未通过、超时或资源受限；未输出可能含对话的原生错误'));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('DSH 原生读取返回无效报告')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function checkDecodedSize(file, compressed) {
  if (!compressed) return (await lstat(file)).size;
  const input = createReadStream(file), decoder = createZstdDecompress();
  input.on('error', error => decoder.destroy(error));
  input.pipe(decoder);
  let bytes = 0;
  try {
    for await (const chunk of decoder) {
      bytes += chunk.length;
      if (bytes > MAX_LOG) throw new Error('DSH 解压后日志超过 16 MiB 原生检查上限');
    }
    return bytes;
  } catch { throw new Error('DSH 压缩日志损坏或解压后超过原生检查上限'); }
  finally { input.destroy(); decoder.destroy(); }
}

// Native readers can recover a valid prefix from a torn tail. A migration check must not silently omit that tail.
async function checkCurrentRows(file, compressed, { preparation = false } = {}) {
  const input = createReadStream(file), decoder = compressed ? createZstdDecompress() : undefined;
  if (decoder) { input.on('error', error => decoder.destroy(error)); input.pipe(decoder); }
  let rows = 0;
  try {
    for await (const line of jsonlLines(decoder || input)) {
      if (!line.newline) throw new Error('tail');
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line.bytes));
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('record');
      if (rows === 0 ? record.type !== 'session' || record.version !== DSH_CURRENT_FORMAT : record.seq !== rows - 1) throw new Error('sequence');
      if (preparation) {
        const allowed = rows === 0 ? ['type','version','id','createdAt','cwd','isSeeded','delegationDepth'] :
          ['type','seq','time','data','surfaceOp','sourceEventSeqs','ignorable'];
        if (Object.keys(record).some(key => !allowed.includes(key))) throw new Error('unknown fields');
      }
      if (++rows > 100001) throw new Error('limit');
    }
    if (rows === 0) throw new Error('header');
    return rows - 1;
  } catch { throw new Error('DSH 当前日志不是完整、连续的 v4 JSONL，或超过单行/事件上限；未输出内容'); }
  finally { input.destroy(); decoder?.destroy(); }
}

export function describeDshFiles(entries) {
  const files = entries.filter(e => e.kind === 'file'), sessions = new Map();
  if (files.reduce((sum,e) => sum + e.size, 0) > MAX_STAGE) throw new Error('DSH 数据超过 128 MiB 原生检查上限；仍可原样归档和恢复');
  const aliases = [], logEncodings = new Set(); let logBytes = 0;
  for (const entry of files) {
    const role = classifyDshEntry(entry.path, entry.kind);
    if (role.role === 'session-log') {
      if (entry.size > MAX_LOG) throw new Error('DSH 日志超过 16 MiB 原生检查上限');
      logBytes += entry.size;
      logEncodings.add(role.compressed);
      const dir = entry.path.slice(0,entry.path.lastIndexOf('/'));
      if (!sessions.has(dir)) sessions.set(dir, []);
      if (role.generation === DSH_CURRENT_FORMAT) sessions.get(dir).push({ entry, ...role });
    } else if (role.alias) aliases.push({ digest: role.digest, name: entry.path.split('/').at(-1), bytes: entry.size });
  }
  if (logBytes > MAX_LOGS || sessions.size > 100) throw new Error('DSH 日志总量或会话数超过原生检查上限');
  const current = [...sessions.values()];
  if (current.some(logs => logs.length !== 1)) throw new Error('DSH 原生检查要求每个会话恰有一个 v4 当前文件；历史代际仍可归档');
  if (logEncodings.size !== 1) throw new Error('DSH 原生模块要求同一根目录的所有日志代际使用同一种编码；混用只能原样归档');
  return { files, current, sessions: [...sessions.keys()], aliases, compression: logEncodings.has(true) ? 'zstd' : 'none' };
}

export async function readDshNativeHome(runtime, home, layout, projectSource, temporary, { preparation = false, mappedProject = false } = {}) {
  let decodedBytes = 0, expectedEvents = 0;
  for (const [log] of layout.current) {
    const file = path.join(home, ...log.entry.path.split('/'));
    decodedBytes += await checkDecodedSize(file, log.compressed);
    expectedEvents += await checkCurrentRows(file, log.compressed, { preparation });
  }
  if (decodedBytes > MAX_LOGS) throw new Error('DSH 解码后日志总量超过 64 MiB 原生检查上限');
  const request = { install: runtime.root, home, compression: layout.compression, sessions: layout.sessions, aliases: layout.aliases, projectSource, mappedProject };
  const report = await runDshWorker(runtime, WORKER, request, temporary);
  if (report.sessions !== layout.sessions.length || report.events !== expectedEvents || !/^[0-9a-f]{64}$/.test(report.historySha256)) throw new Error('DSH 原生返回的日志数量或摘要不一致；未验证完整读取');
  return { report, request };
}

export async function verifyDshRuntime(runtime) {
  for (const file of runtime.files) {
    if ((await stableFile(file.path, { maxBytes: file.size })).sha256 !== file.sha256) throw new Error('DSH 安装在检查期间发生变化');
  }
}

export async function withDshNativeCopy(prepared, { restored, install, preparation = false }, callback) {
  const { snapshot } = prepared;
  summarizeDsh(snapshot);
  const entries = snapshot.entries.filter(e => e.dataset === 'dsh'), layout = describeDshFiles(entries);
  if (!restored) throw new Error('请指定已完成的恢复容器');
  await verifyRestored(snapshot, restored);
  const runtime = await inspectDshInstall(install);
  return withPrivateTemp(async temporary => {
    const home = path.join(temporary, 'dsh-copy');
    for (const entry of entries) {
      const destination = path.join(home, ...entry.path.split('/'));
      if (entry.kind === 'directory') { await mkdir(destination, { recursive: true }); continue; }
      await mkdir(path.dirname(destination), { recursive: true });
      const metadata = await stableFile(path.join(restored, 'dsh', ...entry.path.split('/')), { destination, maxBytes: entry.size });
      if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('DSH 检查副本与快照不一致');
    }
    const { report, request } = await readDshNativeHome(runtime, home, layout, snapshot.datasets.find(e => e.id === 'project').source, temporary, { preparation });
    const verifyInputs = async () => {
      for (const entry of layout.files) {
        const metadata = await stableFile(path.join(home, ...entry.path.split('/')), { maxBytes: entry.size });
        if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('原生读取改变了检查副本');
      }
      await verifyDshRuntime(runtime);
      await verifyRestored(snapshot, restored);
    };
    return callback({ home, temporary, runtime, layout, request, report, verifyInputs });
  });
}

export async function checkDshNative(prepared, options) {
  return withDshNativeCopy(prepared, options, async ({ runtime, report, verifyInputs }) => {
    await verifyInputs();
    return { status: 'dsh-native-read-passed', runtimeVersion: runtime.version, runtimeCommit: runtime.commit, format: DSH_CURRENT_FORMAT, ...report,
      cwdMapping: '未映射，保留源工作目录；不能据此直接续聊', nativeResume: 'unverified',
      attachmentScope: '仅检查已知消息正文中的 file/image 引用及所有已归档文件别名；不证明其他事件或外部依赖闭包',
      limitations: ['在私有临时副本挂载同版持久化与附件模块；未启动桌面 Host、工具、插件或模型。',
        '仅支持 v4、独立且未继承的会话；历史文件保留但不逐代解码。', '安装清单与字节指纹用于版本门禁及变化检测，不是软件签名认证。'] };
  });
}
