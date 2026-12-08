import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { open, link, unlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS, digest } from './snapshot.js';
import { validateRelative } from './policy.js';
import { STREAM_LIMITS } from './limits.js';
import { derivePackageKey as keyFor } from './crypto.js';
import { validateEnvironment } from './environment-schema.js';
import { validateLineage, projectFiles } from './sync-model.js';
import { WORKBUDDY_DIRECTORIES, validateWorkbuddyMetadata } from './workbuddy.js';
import { validateDshMetadata, validateDshEntries } from './dsh.js';

const MAGIC = Buffer.from('AWBKP001');
const HEADER_BYTES = 36;
const TAG_BYTES = 16;

function invalid() { throw new Error('备份清单无效、格式不受支持或内容校验失败'); }
const text = (x, max = 4096) => typeof x === 'string' && x.length <= max;

export function validateSnapshot(snapshot) {
  const streaming = snapshot?.format === 'assistant-workspace-snapshot-v3';
  const limits = streaming ? STREAM_LIMITS : LIMITS;
  if (!snapshot || !['assistant-workspace-snapshot-v1', 'assistant-workspace-snapshot-v2', 'assistant-workspace-snapshot-v3'].includes(snapshot.format) || !text(snapshot.id, 36) ||
      !/^[0-9a-f-]{36}$/i.test(snapshot.id) || !text(snapshot.createdAt, 40) || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
      !Array.isArray(snapshot.datasets) || snapshot.datasets.length < 1 || snapshot.datasets.length > 5 ||
      !Array.isArray(snapshot.entries) || snapshot.entries.length > limits.entries ||
      !Array.isArray(snapshot.excluded) || snapshot.excluded.length > limits.entries ||
      !Array.isArray(snapshot.limitations) || snapshot.limitations.length > 20 || snapshot.limitations.some((x) => !text(x, 1000))) invalid();
  const ids = new Set();
  for (const root of snapshot.datasets) {
    const allowed = snapshot.format === 'assistant-workspace-snapshot-v1' ? ['project', 'skills'] : streaming ? ['project', 'skills', 'codex', 'workbuddy', 'dsh'] : ['project', 'skills', 'codex'];
    if (!root || !allowed.includes(root.id) || ids.has(root.id) || !text(root.source)) invalid();
    ids.add(root.id);
  }
  if (!ids.has('project')) invalid();
  const seen = new Map();
  let total = 0;
  for (const entry of snapshot.entries) {
    if (!entry || !ids.has(entry.dataset)) invalid();
    if (entry.capture !== undefined && (snapshot.format === 'assistant-workspace-snapshot-v1' || !['codex', 'workbuddy'].includes(entry.dataset) || entry.kind !== 'file' || entry.capture !== 'sqlite-online-backup-v1')) invalid();
    validateRelative(entry.path);
    if (entry.dataset === 'workbuddy' && (entry.path === 'workbuddy.db' ? entry.kind !== 'file' || entry.capture !== 'sqlite-online-backup-v1' :
      !WORKBUDDY_DIRECTORIES.has(entry.path.split('/')[0]) || (!entry.path.includes('/') && entry.kind !== 'directory') || entry.capture !== undefined)) invalid();
    const key = `${entry.dataset}/${entry.path}`.toLowerCase();
    if (seen.has(key)) invalid();
    seen.set(key, entry.kind);
    if (entry.kind === 'directory') {
      if (entry.content !== undefined || entry.size !== undefined || entry.sha256 !== undefined) invalid();
    } else if (entry.kind === 'file') {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > limits.fileBytes ||
          typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) invalid();
      if (streaming) {
        if (entry.content !== undefined) invalid();
      } else {
        if (typeof entry.content !== 'string' || entry.content.length !== 4 * Math.ceil(entry.size / 3)) invalid();
        const buffer = Buffer.from(entry.content, 'base64');
        if (buffer.length !== entry.size || buffer.toString('base64') !== entry.content || digest(buffer) !== entry.sha256) invalid();
      }
      total += entry.size;
      if (total > limits.totalBytes) invalid();
    } else invalid();
  }
  for (const entry of snapshot.entries) {
    const parts = entry.path.toLowerCase().split('/');
    while (parts.length > 1) {
      parts.pop();
      if (seen.get(`${entry.dataset}/${parts.join('/')}`) !== 'directory') invalid();
    }
  }
  for (const entry of snapshot.excluded) if (!entry || !ids.has(entry.dataset) || !text(entry.path, 2000) || !text(entry.reason, 1000)) invalid();
  if (snapshot.totalBytes !== total) invalid();
  if (ids.has('workbuddy')) {
    validateWorkbuddyMetadata(snapshot.workbuddy);
    if (seen.get('workbuddy/workbuddy.db') !== 'file') invalid();
  } else if (snapshot.workbuddy !== undefined) invalid();
  if (ids.has('dsh')) { validateDshMetadata(snapshot.dsh); validateDshEntries(snapshot.entries); }
  else if (snapshot.dsh !== undefined) invalid();
  if (snapshot.environment !== undefined) {
    validateEnvironment(snapshot.environment);
    for (const skill of snapshot.environment.skills) if (!ids.has(skill.dataset) || seen.get(`${skill.dataset}/${skill.path}`.toLowerCase()) !== 'file') invalid();
  }
  if (snapshot.sync !== undefined) {
    if (!streaming || snapshot.datasets.length !== 1 || snapshot.datasets[0].id !== 'project') invalid();
    validateLineage(snapshot.sync, snapshot.id);
    projectFiles(snapshot);
  }
  return snapshot;
}

export async function encodePackage(snapshot, password) {
  validateSnapshot(snapshot);
  if (snapshot.format === 'assistant-workspace-snapshot-v3') throw new Error('流式清单不能写入旧包格式');
  const payload = Buffer.from(JSON.stringify(snapshot));
  if (payload.length + HEADER_BYTES + TAG_BYTES > LIMITS.packageBytes) throw new Error('备份包超过原型上限 100 MiB');
  const header = Buffer.concat([MAGIC, randomBytes(16), randomBytes(12)]);
  const key = await keyFor(password, header.subarray(8, 24));
  try {
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(24));
    cipher.setAAD(header);
    return Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  } finally { key.fill(0); payload.fill(0); }
}

export async function decodePackage(buffer, password) {
  if (buffer.length < HEADER_BYTES + TAG_BYTES || buffer.length > LIMITS.packageBytes || !buffer.subarray(0, 8).equals(MAGIC)) throw new Error('备份包格式无效或超出大小上限');
  const key = await keyFor(password, buffer.subarray(8, 24));
  let payload;
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(24, 36));
    cipher.setAAD(buffer.subarray(0, HEADER_BYTES));
    cipher.setAuthTag(buffer.subarray(-TAG_BYTES));
    payload = Buffer.concat([cipher.update(buffer.subarray(HEADER_BYTES, -TAG_BYTES)), cipher.final()]);
  } catch { throw new Error('密码错误，或备份包已损坏'); }
  finally { key.fill(0); }
  try {
    const snapshot = validateSnapshot(JSON.parse(payload.toString('utf8')));
    if (snapshot.format === 'assistant-workspace-snapshot-v3') throw new Error('旧包格式不能包含流式清单');
    return snapshot;
  }
  catch (error) { if (error instanceof SyntaxError) throw new Error('备份清单无法解析'); throw error; }
  finally { payload?.fill(0); }
}

export async function readPackage(file, password) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > LIMITS.packageBytes || stat.size < HEADER_BYTES + TAG_BYTES) throw new Error('备份包类型或大小无效');
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('读取期间备份包发生变化');
    return await decodePackage(buffer.subarray(0, offset), password);
  } finally { await handle.close(); }
}

/** Publish via a hard link to avoid ever replacing an existing backup. */
export async function writePackage(output, snapshot, password) {
  const buffer = await encodePackage(snapshot, password);
  const parent = await realpath(path.dirname(path.resolve(output)));
  const destination = path.join(parent, path.basename(output));
  const temporary = path.join(parent, `.awbackup-${randomBytes(12).toString('hex')}.partial`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(buffer); await handle.sync(); }
    finally { await handle.close(); }
    // Verify the actual bytes written before publication.
    await readPackage(temporary, password);
    await link(temporary, destination);
  } finally { await unlink(temporary).catch(() => {}); buffer.fill(0); }
  return destination;
}
