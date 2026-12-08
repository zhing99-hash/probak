import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Synthetic fixtures only. No installed assistant is read or launched. */
export async function createWorkbuddyFixture(base) {
  const project = path.join(base, '项目'), home = path.join(base, '.workbuddy');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await mkdir(path.join(home, 'projects', 'fixture-project'), { recursive: true });
  await mkdir(path.join(home, 'workspace', 'fixture-output'), { recursive: true });
  await mkdir(path.join(home, 'skills', 'helper'), { recursive: true });
  await mkdir(path.join(home, 'blobs'), { recursive: true });
  await mkdir(path.join(home, 'storage'), { recursive: true });
  await writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(project, 'README.md'), '# WorkBuddy synthetic project\n');
  await writeFile(path.join(project, '未提交.txt'), 'unfinished project work');
  await writeFile(path.join(home, 'projects', 'fixture-project', 'fixture-session.jsonl'), JSON.stringify({
    type: 'user', message: { content: 'synthetic-private-dialogue' }, cwd: project, sessionId: 'fixture-session'
  }) + '\n');
  await writeFile(path.join(home, 'workspace', 'fixture-output', '产物.txt'), 'synthetic generated project output');
  await writeFile(path.join(home, 'blobs', 'fixture-attachment.bin'), Buffer.from([0, 1, 127, 255]));
  await writeFile(path.join(home, 'skills', 'helper', 'SKILL.md'), '# Fixture helper\n');
  await writeFile(path.join(home, 'skills', 'helper', 'support.txt'), 'helper resource');
  await writeFile(path.join(home, 'settings.json'), '{"token":"synthetic-config-secret"}');
  await writeFile(path.join(home, 'keyblob'), 'synthetic-login-secret');
  await writeFile(path.join(home, 'storage', 'unknown.db'), 'synthetic-unadapted-storage');
  const database = path.join(home, 'workbuddy.db');
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE sessions(id TEXT PRIMARY KEY, cwd TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE workspaces(path TEXT PRIMARY KEY, last_opened_at INTEGER);
    CREATE TABLE automations(id TEXT PRIMARY KEY, prompt TEXT, status TEXT);
    CREATE TABLE future_unknown_table(data TEXT);`);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run('fixture-session', project, 'fixture-account', 'synthetic-title', 1, 2);
  db.prepare('INSERT INTO workspaces VALUES (?, ?)').run(project, 2);
  db.prepare('INSERT INTO automations VALUES (?, ?, ?)').run('fixture-automation', 'synthetic automation definition', 'active');
  db.exec("INSERT INTO future_unknown_table VALUES ('synthetic opaque data')");
  return { project, home, database, db, close: () => { if (db.isOpen) db.close(); } };
}
