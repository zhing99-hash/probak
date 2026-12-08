// Layout evidence comes from the installed 0.2.2-rc.5 packages, not current upstream master.
export const DSH_VERSION = '0.2.2-rc.5';
export const DSH_LAYOUT_COMMIT = '3f85d888b1297107937d9bd5b853f7e733e179a4';
export const DSH_CURRENT_FORMAT = 4;
const OBJECT_KINDS = new Set(['objects', 'file-objects', 'files']);
const dir = { role: 'directory' };

/** Strict protocol paths; never treat profile/configuration storage as session data. */
export function classifyDshEntry(relative, kind) {
  const parts = relative.split('/'), directory = kind === 'directory';
  if (parts[0] === 'sessions') {
    if (directory) return parts.length <= 3 ? dir : undefined;
    if (parts.length !== 4) return undefined;
    const match = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/.exec(parts[3]);
    if (!match) return undefined;
    const generation = match[1] === undefined ? 0 : Number(match[1]);
    if (!Number.isSafeInteger(generation) || generation > DSH_CURRENT_FORMAT) throw new Error('DSH 会话代际超出已调查的 v0–v4 范围；未生成归档');
    return { role: 'session-log', generation, compressed: Boolean(match[2]) };
  }
  if (parts[0] !== 'attachments') return undefined;
  if (parts.length === 1) return directory ? dir : undefined;
  if (parts[1] !== 'v1') {
    if (/^v[0-9]+$/.test(parts[1])) throw new Error('DSH 附件版本不受支持；未生成归档');
    return undefined;
  }
  if (parts.length === 2) return directory ? dir : undefined;
  if (!OBJECT_KINDS.has(parts[2])) return undefined;
  if (parts.length === 3) return directory ? dir : undefined;
  if (!/^[0-9a-f]{2}$/.test(parts[3])) return undefined;
  if (parts.length === 4) return directory ? dir : undefined;
  if (!/^[0-9a-f]{64}$/.test(parts[4])) return undefined;
  if (!parts[4].startsWith(parts[3])) throw new Error('DSH 附件摘要前缀不匹配；未生成归档');
  if (parts[2] === 'files') {
    if (parts.length === 5) return directory ? dir : undefined;
    if (parts.length === 6 && !directory) return { role: 'attachment', digest: parts[4], alias: true };
  } else if (parts.length === 5 && !directory) return { role: 'attachment', digest: parts[4], alias: false };
  return undefined;
}

export function dshMetadata(sourceVersion) {
  if (sourceVersion !== DSH_VERSION) throw new Error(`DSH 归档仅准入显式声明的 ${DSH_VERSION} 布局；其他版本尚未验证`);
  return { format: 'deepseek-harness-archive-v1', sourceVersion, versionEvidence: 'user-declared',
    layoutEvidenceCommit: DSH_LAYOUT_COMMIT, coverage: 'jsonl-local-v1', nativeResume: 'unverified' };
}

export function validateDshMetadata(value) {
  const keys = ['format', 'sourceVersion', 'versionEvidence', 'layoutEvidenceCommit', 'coverage', 'nativeResume'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      Object.keys(value).some((key) => !keys.includes(key)) || value.format !== 'deepseek-harness-archive-v1' ||
      value.sourceVersion !== DSH_VERSION || value.versionEvidence !== 'user-declared' || value.layoutEvidenceCommit !== DSH_LAYOUT_COMMIT ||
      value.coverage !== 'jsonl-local-v1' || value.nativeResume !== 'unverified') throw new Error('DSH 归档元数据无效或不受支持');
  return value;
}

export function validateDshEntries(entries) {
  let logs = 0;
  for (const entry of entries.filter((item) => item.dataset === 'dsh')) {
    const classified = classifyDshEntry(entry.path, entry.kind);
    if (!classified || entry.capture !== undefined) throw new Error('DSH 清单包含不受支持的路径或捕获类型');
    if (classified.role === 'session-log') logs++;
    if (classified.digest && classified.digest !== entry.sha256) throw new Error('DSH 附件路径摘要与文件哈希不符');
  }
  if (!logs) throw new Error('未发现规范 DSH 会话文件；仅支持 sessions/<项目>/<会话>/session[.vN].jsonl[.zstd] 布局');
}

export function summarizeDsh(snapshot) {
  if (!snapshot.datasets.some((root) => root.id === 'dsh')) throw new Error('此备份包未包含 DeepSeek Harness 归档');
  const metadata = validateDshMetadata(snapshot.dsh), files = snapshot.entries.filter((entry) => entry.dataset === 'dsh' && entry.kind === 'file');
  const sessions = new Set(); let rawLogs = 0, compressedLogs = 0, objects = 0, aliases = 0;
  const generations = new Set();
  for (const entry of files) {
    const classified = classifyDshEntry(entry.path, entry.kind);
    if (classified?.role === 'session-log') {
      sessions.add(entry.path.slice(0, entry.path.lastIndexOf('/'))); generations.add(classified.generation);
      if (classified.compressed) compressedLogs++; else rawLogs++;
    } else if (classified?.role === 'attachment') { if (classified.alias) aliases++; else objects++; }
  }
  return { ...metadata, files: files.length, bytes: files.reduce((sum, entry) => sum + entry.size, 0),
    sessionDirectories: sessions.size, rawLogs, compressedLogs, generations: [...generations].sort((a, b) => a - b),
    attachmentObjects: objects, attachmentAliases: aliases, excluded: snapshot.excluded.filter((entry) => entry.dataset === 'dsh').length,
    coverageNote: '规范会话文件与本地 v1 附件原样归档；日志未解码、外部依赖和原生续聊未验证',
    limitations: ['源版本由用户声明；布局依据提交不代表已核对源安装提交。',
      '所有纳入代际与压缩字节保留，不改写 cwd、账号、会话 ID 或继承关系。',
      'profiles、storages、凭据、插件与远程或自定义根数据不自动纳入；请审阅排除项和迁移说明。'] };
}
