import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const LIMITS = { entries: 2048, depth: 4 };
const PRODUCTS = [
  { id: 'workbuddy', name: 'WorkBuddy', folder: '.workbuddy', items: [
    ['workbuddy.db', '会话索引数据库候选'], ['workbuddy.db-wal', '索引 WAL 候选'], ['workbuddy.db-shm', '索引共享内存候选'],
    ['projects', '项目会话与产物候选'], ['sessions', '会话候选'], ['workspace', '工作区候选'], ['skills', '技能候选'],
    ['memory', '记忆候选'], ['storage', '存储候选'], ['file-tree-manifests', '文件树清单候选'], ['unified-asset', '附件候选'],
    ['settings.json', '配置候选；不读取内容']
  ] },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', folder: '.dsh', items: [
    ['sessions', '会话代际候选'], ['attachments', '本地附件候选'], ['storages', '配置存储候选；格式未适配'], ['profiles', '配置档案候选；可能包含凭据']
  ] }
];

// Fixed, read-only Windows metadata query. No user path or command enters this script.
const WINDOWS_METADATA = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$specs = @(
  @{Id='workbuddy'; Process='WorkBuddy-app'; Registry='^WorkBuddy(?:\s|$)'; Exe=$null},
  @{Id='deepseek-harness'; Process='DeepSeek Harness'; Registry='^DeepSeek Harness(?:\s|$)'; Exe=(Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe')}
)
$rows = foreach ($spec in $specs) {
  $processes = @(Get-Process -Name $spec.Process -ErrorAction SilentlyContinue)
  $executable = $processes | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path
  if (-not $executable) { $executable = $spec.Exe }
  $fileVersion = $null; $productVersion = $null; $versionSource = 'unknown'
  if ($executable -and (Test-Path -LiteralPath $executable -PathType Leaf)) {
    $version = (Get-Item -LiteralPath $executable).VersionInfo
    $fileVersion = $version.FileVersion; $productVersion = $version.ProductVersion
    $versionSource = 'executable-metadata'
  }
  if (-not $fileVersion) {
    $registered = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match $spec.Registry } | Select-Object -First 1
    if ($registered -and $registered.DisplayVersion) { $productVersion = $registered.DisplayVersion; $versionSource = 'uninstall-registration' }
  }
  @{id=$spec.Id; fileVersion=$fileVersion; productVersion=$productVersion; versionSource=$versionSource; processState=$(if ($processes.Count) {'observed-running'} else {'not-observed'})}
}
ConvertTo-Json -InputObject @($rows) -Compress
`;

export async function windowsAssistantMetadata() {
  if (process.platform !== 'win32') return [];
  try {
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await exec(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_METADATA],
      { encoding: 'utf8', timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true });
    const metadata = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    return Array.isArray(metadata) ? metadata : [];
  } catch { return []; } // A failed query is unknown, never evidence that an assistant stopped.
}

function installation(metadata, id) {
  const row = metadata.find((item) => item?.id === id);
  const version = (value) => typeof value === 'string' && /^[a-zA-Z0-9.+_-]{1,100}$/.test(value) ? value : null;
  return { fileVersion: version(row?.fileVersion), productVersion: version(row?.productVersion),
    versionSource: ['executable-metadata', 'uninstall-registration'].includes(row?.versionSource) ? row.versionSource : 'unknown',
    processState: ['observed-running', 'not-observed'].includes(row?.processState) ? row.processState : 'unknown',
    compatibility: 'unverified' };
}

async function unlinkedRoot(root) {
  const resolved = path.resolve(root), parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('untrusted-path');
  }
  return resolved;
}

async function inspectTree(file, budget, depth = 0) {
  const result = { files: 0, directories: 0, bytes: 0, jsonlFiles: 0, databaseCandidates: 0, linksSkipped: 0, unknownTypes: 0, partial: false };
  const add = (child) => {
    for (const key of ['files', 'directories', 'bytes', 'jsonlFiles', 'databaseCandidates', 'linksSkipped', 'unknownTypes']) result[key] += child[key];
    result.partial ||= child.partial;
  };
  if (budget.left-- <= 0) return { ...result, partial: true };
  let stat;
  try { stat = await lstat(file); } catch { return { ...result, partial: true }; }
  if (stat.isSymbolicLink()) return { ...result, linksSkipped: 1 };
  if (stat.isFile()) return { ...result, files: 1, bytes: stat.size,
    jsonlFiles: /\.jsonl$/i.test(file) ? 1 : 0, databaseCandidates: /\.(db|sqlite|sqlite3)$/i.test(file) ? 1 : 0 };
  if (!stat.isDirectory()) return { ...result, unknownTypes: 1 };
  result.directories = 1;
  if (depth >= LIMITS.depth) return { ...result, partial: true };
  let names;
  try { names = await readdir(file); } catch { return { ...result, partial: true }; }
  for (const name of names.sort()) {
    if (budget.left <= 0) { result.partial = true; break; }
    // Recheck the directory before descending; never read through an observed link.
    try {
      const now = await lstat(file);
      if (now.isSymbolicLink() || !now.isDirectory() || now.ino !== stat.ino || now.dev !== stat.dev) { result.partial = true; break; }
    } catch { result.partial = true; break; }
    add(await inspectTree(path.join(file, name), budget, depth + 1));
  }
  try {
    const after = await lstat(file);
    if (after.isSymbolicLink() || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) result.partial = true;
  } catch { result.partial = true; }
  return result;
}

export async function probeAssistants({ workbuddyHome = path.join(homedir(), '.workbuddy'), dshHome = path.join(homedir(), '.dsh'),
  getMetadata = windowsAssistantMetadata } = {}) {
  let metadata;
  try { metadata = await getMetadata(); } catch { metadata = []; }
  if (!Array.isArray(metadata)) metadata = [];
  const assistants = [];
  for (const spec of PRODUCTS) {
    const selected = spec.id === 'workbuddy' ? workbuddyHome : dshHome;
    if (typeof selected !== 'string' || !selected.trim() || selected.includes('\0')) throw new Error('助手数据目录参数无效');
    const item = { id: spec.id, name: spec.name, home: path.resolve(selected), homeState: 'unknown',
      installation: installation(metadata, spec.id), items: [], unclassifiedRootEntries: null,
      capabilities: { encryptedArchive: spec.id === 'workbuddy' ? 'experimental-allowlist-v1' : 'experimental-jsonl-local-v1',
        isolatedRestore: 'new-directory-only', nativeResume: 'unverified', rotation: 'not-implemented' } };
    assistants.push(item);
    try { await unlinkedRoot(selected); }
    catch (error) { item.homeState = error.code === 'ENOENT' ? 'not-found' : 'unavailable-or-linked'; continue; }
    item.homeState = 'found';
    const budget = { left: LIMITS.entries };
    let rootNames;
    try { rootNames = await readdir(item.home); } catch { item.homeState = 'unreadable'; continue; }
    const known = new Set(spec.items.map(([name]) => name));
    item.unclassifiedRootEntries = rootNames.filter((name) => !known.has(name)).length;
    for (const [name, category] of spec.items) {
      if (!rootNames.includes(name)) { item.items.push({ name, category, state: 'not-found' }); continue; }
      item.items.push({ name, category, state: 'candidate', ...await inspectTree(path.join(item.home, name), budget) });
    }
    item.scanPartial = item.items.some((entry) => entry.partial);
  }
  return { format: 'assistant-adapter-probe-v1', generatedAt: new Date().toISOString(),
    mode: '只读元数据调查；不打开数据库、不读取对话或配置内容、不创建备份、不修改助手',
    limits: { ...LIMITS, scope: '每个助手共享条目预算；只检查约定候选位置' }, assistants,
    limitations: [
      '目录与文件名仅是候选位置；不证明存储格式、附件或依赖完整，也不表示版本已兼容。',
      '进程未观察到或查询失败，不代表全部写入已停止；备份前仍需正常退出助手及相关后台写入。',
      '只统计文件元数据，不展示项目、会话、用户目录条目名，不解析凭据、设置或档案。',
      '能力字段描述工具入口；本探测不核验实际内容或准入写入。WorkBuddy 仅提供显式 5.12.3 布局归档；DSH 仅提供显式 0.2.2-rc.5 规范会话与本地附件归档。',
      '本报告不授权覆盖、执行导入脚本或同步；两款助手的原生迁移与助手状态轮换均未准入。'
    ] };
}
