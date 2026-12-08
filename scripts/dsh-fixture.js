import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { zstdCompressSync, constants } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

/** Synthetic protocol-shaped files for byte transport, not a native-event compatibility fixture. */
export async function createDshFixture(base) {
  const project = path.join(base, '项目'), home = path.join(base, '.dsh'), skills = path.join(base, 'independent-skills');
  const session = path.join(home, 'sessions', '--fixture-project--', 'fixture-session');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await mkdir(session, { recursive: true });
  await mkdir(path.join(skills, 'helper'), { recursive: true });
  await mkdir(path.join(home, 'profiles', 'default'), { recursive: true });
  await mkdir(path.join(home, 'storages'), { recursive: true });
  await writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(project, '未提交.txt'), 'synthetic project output');
  await writeFile(path.join(skills, 'helper', 'SKILL.md'), '# Independent helper\n');
  await writeFile(path.join(home, '.credentials.yaml'), 'token: fixture-root-credential-secret');
  await writeFile(path.join(home, 'profiles', 'default', 'config.yaml'), 'apiKey: fixture-profile-secret');
  await writeFile(path.join(home, 'storages', 'configuration.json'), '{"value":"fixture-storage-secret"}');
  const bytesFor = (version) => Buffer.from(JSON.stringify({ type: 'session', version, id: 'fixture-session', createdAt: 1,
    cwd: project, isSeeded: false, delegationDepth: 0 }) + '\n' + JSON.stringify({ type: 'session/title', title: 'fixture-private-history' }) + '\n');
  await writeFile(path.join(session, 'session.jsonl'), bytesFor(0));
  await writeFile(path.join(session, 'session.v1.jsonl'), bytesFor(1));
  const compressed = path.join(session, 'session.v3.jsonl.zstd');
  const logicalBytes = bytesFor(3);
  await writeFile(compressed, zstdCompressSync(logicalBytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }));
  await writeFile(path.join(session, 'session.lock'), 'fixture-runtime-lock');
  await writeFile(path.join(session, 'session.v0.jsonl'), 'noncanonical generation');
  const attachedDatabase = path.join(base, 'immutable-attachment.sqlite');
  const db = new DatabaseSync(attachedDatabase);
  try { db.exec("CREATE TABLE payload(value TEXT); INSERT INTO payload VALUES ('immutable file, not a live project database')"); }
  finally { db.close(); }
  const objects = [];
  async function object(kind, data, names = []) {
    const digest = createHash('sha256').update(data).digest('hex'), prefix = digest.slice(0, 2);
    const file = path.join(home, 'attachments', 'v1', kind, prefix, digest);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, data);
    const aliases = [];
    for (const name of names) {
      const alias = path.join(home, 'attachments', 'v1', 'files', prefix, digest, name);
      await mkdir(path.dirname(alias), { recursive: true }); await writeFile(alias, data); aliases.push(alias);
    }
    objects.push({ file, digest, aliases, bytes: data });
  }
  await object('file-objects', await readFile(attachedDatabase), ['数据.db']);
  await object('file-objects', Buffer.from('fixture-sensitive-attached-value'), ['.env', '.git']);
  // A small image-shaped object exercises the object path; no image admission is claimed.
  await object('objects', Buffer.from([0, 1, 127, 255]));
  return { project, home, skills, session, compressed, logicalBytes, objects, attachedDatabase };
}
