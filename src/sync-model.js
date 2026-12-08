import { createHash } from 'node:crypto';
import path from 'node:path';
import { validateRelative, shouldExcludePath } from './policy.js';
import { STREAM_LIMITS } from './limits.js';

export const SYNC_SCOPE = 'project-files-v1';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const fileKey = (value) => value.toLowerCase();
const invalid = () => { throw new Error('同步元数据无效或不受支持；未据此写入项目'); };

export function allowedProjectFile(value) {
  validateRelative(value);
  const parts = value.split('/');
  return !parts.some((part, index) => shouldExcludePath(parts.slice(0, index + 1).join('/'), index < parts.length - 1) || (index < parts.length - 1 &&
    ['.codex', '.workbuddy', '.dsh'].includes(part.toLowerCase()))) && parts.at(-1).toLowerCase() !== '.git' &&
    !/\.(db|sqlite|sqlite3)(-wal|-shm)?$|-(wal|shm)$/i.test(parts.at(-1));
}

export function validateFiles(files) {
  if (!Array.isArray(files) || files.length > STREAM_LIMITS.entries) invalid();
  const seen = new Set(); let bytes = 0;
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !allowedProjectFile(file.path) || !Number.isSafeInteger(file.size) ||
        file.size < 0 || file.size > STREAM_LIMITS.fileBytes || !isDigest(file.sha256)) invalid();
    const key = fileKey(file.path);
    if (seen.has(key)) invalid();
    seen.add(key); bytes += file.size;
  }
  if (bytes > STREAM_LIMITS.totalBytes) invalid();
  return files;
}

export function projectFiles(snapshot) {
  return validateFiles(snapshot.entries.filter((entry) => entry.dataset === 'project' && entry.kind === 'file')
    .map(({ path, size, sha256 }) => ({ path, size, sha256 })));
}

export function projectDigest(files) {
  validateFiles(files);
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => fileKey(a.path) < fileKey(b.path) ? -1 : fileKey(a.path) > fileKey(b.path) ? 1 : 0)) {
    hash.update(JSON.stringify([fileKey(file.path), file.size, file.sha256]) + '\n');
  }
  return hash.digest('hex');
}

export function validateLineage(value, snapshotId) {
  if (!UUID.test(snapshotId) || !value || value.format !== 'assistant-project-lineage-v1' || value.scope !== SYNC_SCOPE || !UUID.test(value.groupId) ||
      !UUID.test(value.deviceId) || !Array.isArray(value.ancestors) || !value.ancestors.length || value.ancestors.length > 1024) invalid();
  const ids = new Set([snapshotId]);
  for (const ancestor of value.ancestors) {
    if (!ancestor || !UUID.test(ancestor.id) || !isDigest(ancestor.digest) || ids.has(ancestor.id)) invalid();
    ids.add(ancestor.id);
  }
  if (value.groupId !== value.ancestors[0].id) invalid();
  return value;
}

export function validateSyncState(state, root) {
  if (!state || state.format !== 'assistant-project-sync-v1' || state.scope !== SYNC_SCOPE || !UUID.test(state.groupId) ||
      !UUID.test(state.workspaceId) || !UUID.test(state.deviceId) || typeof state.boundPath !== 'string' ||
      !path.isAbsolute(state.boundPath) || (root && path.resolve(state.boundPath) !== path.resolve(root)) ||
      !state.baseline || !UUID.test(state.baseline.id) || !isDigest(state.baseline.digest)) invalid();
  validateFiles(state.baseline.files);
  if (projectDigest(state.baseline.files) !== state.baseline.digest) invalid();
  if (!Array.isArray(state.ancestors) || state.ancestors.length > 1024) invalid();
  if (state.ancestors.length) validateLineage({ format: 'assistant-project-lineage-v1', scope: SYNC_SCOPE, groupId: state.groupId, deviceId: state.deviceId, ancestors: state.ancestors }, state.baseline.id);
  else if (state.groupId !== state.baseline.id) invalid();
  return state;
}

export function nextState(state, snapshot) {
  const files = projectFiles(snapshot);
  return validateSyncState({ ...state, ancestors: snapshot.sync.ancestors,
    baseline: { id: snapshot.id, digest: projectDigest(files), files } }, state.boundPath);
}

export function diffFiles(before, after) {
  const old = new Map(before.map((file) => [fileKey(file.path), file]));
  const latest = new Map(after.map((file) => [fileKey(file.path), file]));
  const changes = [];
  for (const key of [...new Set([...old.keys(), ...latest.keys()])].sort()) {
    const prior = old.get(key), next = latest.get(key);
    if (prior && next && prior.size === next.size && prior.sha256 === next.sha256) continue;
    changes.push({ path: prior?.path || next.path, before: prior || null, after: next || null,
      action: !prior ? 'add' : !next ? 'delete' : 'modify' });
  }
  return changes;
}
