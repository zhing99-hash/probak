import { createHash } from 'node:crypto';

// Layout evidence: WorkBuddy 5.12.3 installed storage module. Native import is not admitted.
export const WORKBUDDY_VERSION = '5.12.3';
export const WORKBUDDY_DIRECTORIES = new Set(['projects', 'sessions', 'workspace', 'skills', 'memory',
  'attachments', 'blobs', 'file-history', 'media-index', 'artifact-index', 'file-tree-manifests', 'unified-asset']);
export const isWorkbuddyDatabase = (name) => name === 'workbuddy.db';
const KNOWN_TABLES = new Set(['sessions', 'workspaces', 'automations', 'automation_runs', 'automation_runtime_state',
  'automation_delivery_outbox', 'migration_meta', 'session_usage', 'buddy_snapshots', 'cloud_conversations',
  'workspace_trust_decisions', 'spaces', 'space_folders', 'local_skills', 'skill_sync_meta', 'cloud_sync_ledger',
  'skill_cloud_sync_ledger', 'session_model_switch_events', 'session_turn_interruptions', '__drizzle_migrations']);

/** Only inspect our standalone staging database. Never query source session rows. */
export async function inspectWorkbuddyDatabase(file) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false, defensive: true, timeout: 1000 });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const totals = db.prepare("SELECT count(*) AS n, coalesce(sum(length(CAST(sql AS BLOB)) + length(name) + length(tbl_name)), 0) AS bytes FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get();
    if (totals.n > 1024 || totals.bytes > 2 * 1024 * 1024) throw new Error('WorkBuddy 数据库结构超过检查上限');
    const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all();
    const serialized = JSON.stringify(schema);
    if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) throw new Error('WorkBuddy 数据库结构超过检查上限');
    const tables = schema.filter((row) => row.type === 'table');
    for (const [table, columns] of [['sessions', ['id', 'cwd', 'user_id', 'created_at', 'updated_at']], ['workspaces', ['path', 'last_opened_at']]]) {
      if (!tables.some((row) => row.name === table)) throw new Error('WorkBuddy 索引结构不受支持；未生成备份包');
      // Table names are fixed constants, not configuration or database content.
      const actual = db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name);
      if (columns.some((column) => !actual.includes(column))) throw new Error('WorkBuddy 索引结构不受支持；未生成备份包');
    }
    return { schemaSha256: createHash('sha256').update(serialized).digest('hex'), tableCount: tables.length,
      unrecognizedTables: tables.filter((row) => !KNOWN_TABLES.has(row.name)).length };
  } finally { db.close(); }
}

export function workbuddyMetadata(sourceVersion, database) {
  if (sourceVersion !== WORKBUDDY_VERSION) throw new Error(`WorkBuddy 归档仅准入显式声明的 ${WORKBUDDY_VERSION} 布局；其他版本尚未验证`);
  return { format: 'workbuddy-archive-v1', sourceVersion, versionEvidence: 'user-declared',
    coverage: 'allowlist-v1', nativeResume: 'unverified', database };
}

export function validateWorkbuddyMetadata(value) {
  const keys = (object, allowed) => object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === allowed.length && Object.keys(object).every((key) => allowed.includes(key));
  const database = value?.database;
  if (!keys(value, ['format', 'sourceVersion', 'versionEvidence', 'coverage', 'nativeResume', 'database']) ||
      value.format !== 'workbuddy-archive-v1' || value.sourceVersion !== WORKBUDDY_VERSION || value.versionEvidence !== 'user-declared' ||
      value.coverage !== 'allowlist-v1' || value.nativeResume !== 'unverified' ||
      !keys(database, ['schemaSha256', 'tableCount', 'unrecognizedTables']) || !/^[0-9a-f]{64}$/.test(database.schemaSha256) ||
      !Number.isSafeInteger(database.tableCount) || database.tableCount < 2 || database.tableCount > 1024 ||
      !Number.isSafeInteger(database.unrecognizedTables) || database.unrecognizedTables < 0 || database.unrecognizedTables > database.tableCount) {
    throw new Error('WorkBuddy 归档元数据无效或不受支持');
  }
  return value;
}

export function summarizeWorkbuddy(snapshot) {
  if (!snapshot.datasets.some((root) => root.id === 'workbuddy')) throw new Error('此备份包未包含 WorkBuddy 归档');
  const metadata = validateWorkbuddyMetadata(snapshot.workbuddy);
  const files = snapshot.entries.filter((entry) => entry.dataset === 'workbuddy' && entry.kind === 'file');
  return { ...metadata, files: files.length, bytes: files.reduce((sum, entry) => sum + entry.size, 0),
    databaseSnapshots: files.filter((entry) => entry.capture === 'sqlite-online-backup-v1').length,
    transcriptCandidates: files.filter((entry) => /^(projects|sessions)\/.+\.jsonl$/i.test(entry.path)).length,
    excluded: snapshot.excluded.filter((entry) => entry.dataset === 'workbuddy').length,
    coverageNote: '白名单原样归档；未解析对话正文、核对外部引用或证明助手可继续会话',
    limitations: ['原账号、项目路径、索引记录及自动化定义保留原样；不会执行或启用。',
      '全局配置、认证、插件及未适配存储不纳入；项目与索引内部仍可能含秘密。未知表仅随数据库原样归档，不解释其含义。'] };
}
