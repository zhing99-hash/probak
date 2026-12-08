// Metadata only: do not print rows, prompts, titles, paths or credential values.
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import path from 'node:path';
import { lstat } from 'node:fs/promises';

const root = process.env.CODEX_HOME || path.join(homedir(), '.codex');
const report = [];
for (const name of ['state_5.sqlite', 'thread_history_1.sqlite', 'memories_1.sqlite']) {
  const file = path.join(root, name);
  let db;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsupported-file');
    db = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: 1000 });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 30").all();
    report.push({ name, bytes: stat.size, tables: tables.map(({ name: table }) => ({
      name: table, columns: db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((column) => column.name).join(', ')
    })) });
  } catch (error) { report.push({ name, error: error.code || 'read-failed' }); }
  finally { db?.close(); }
}
console.log(JSON.stringify(report, null, 2));
