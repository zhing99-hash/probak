import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { open, realpath, unlink, link } from 'node:fs/promises';
import path from 'node:path';
import { STREAM_LIMITS } from './limits.js';
import { derivePackageKey } from './crypto.js';
import { readExact, readRange, writeAll, stableFile } from './file-io.js';
import { withPrivateTemp } from './temp.js';
import { validateSnapshot, readPackage } from './package.js';
import { collectSnapshot } from './snapshot.js';
import { ensureSpace } from './space.js';

const MAGIC = Buffer.from('AWBKP002');
const HEADER_BYTES = 36, TAG_BYTES = 16;
const MAX_PACKAGE_BYTES = STREAM_LIMITS.totalBytes + STREAM_LIMITS.manifestBytes + 4 + HEADER_BYTES + TAG_BYTES;
const identity = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

async function parsePayload(handle, bytes) {
  const manifestBytes = (await readExact(handle, 4, 0)).readUInt32BE();
  if (!manifestBytes || manifestBytes > STREAM_LIMITS.manifestBytes || manifestBytes + 4 > bytes) throw new Error('流式包清单大小无效');
  let snapshot;
  try { snapshot = JSON.parse((await readExact(handle, manifestBytes, 4)).toString('utf8')); }
  catch { throw new Error('流式包清单无法解析'); }
  if (snapshot?.format !== 'assistant-workspace-snapshot-v3') throw new Error('流式包清单版本不支持');
  validateSnapshot(snapshot);
  if (4 + manifestBytes + snapshot.totalBytes !== bytes) throw new Error('流式包数据长度与清单不符');
  const offsets = new Map();
  let position = 4 + manifestBytes;
  for (const entry of snapshot.entries.filter((entry) => entry.kind === 'file')) {
    offsets.set(entry, position);
    const hash = createHash('sha256');
    for await (const chunk of readRange(handle, position, entry.size)) hash.update(chunk);
    if (hash.digest('hex') !== entry.sha256) throw new Error('流式包文件内容校验失败');
    position += entry.size;
  }
  return {
    snapshot,
    chunks: (entry) => {
      if (!offsets.has(entry)) throw new Error('文件不在已验证清单中');
      return readRange(handle, offsets.get(entry), entry.size);
    },
    writeEntry: async (entry, destination) => {
      if (!offsets.has(entry)) throw new Error('文件不在已验证清单中');
      const output = await open(destination, 'wx', 0o600);
      const hash = createHash('sha256');
      try {
        for await (const chunk of readRange(handle, offsets.get(entry), entry.size)) { hash.update(chunk); await writeAll(output, chunk); }
        if (hash.digest('hex') !== entry.sha256) throw new Error('暂存数据在恢复期间发生变化');
        await output.sync();
      } finally { await output.close(); }
    }
  };
}

/** Authenticates the entire encrypted file before parsing or exposing any plaintext. */
export async function withOpenedPackage(file, password, callback) {
  const input = await open(file, 'r');
  try {
    const before = await input.stat();
    if (!before.isFile() || before.size < HEADER_BYTES + TAG_BYTES || before.size > MAX_PACKAGE_BYTES) throw new Error('备份包类型或大小无效');
    const header = await readExact(input, HEADER_BYTES, 0);
    if (header.subarray(0, 8).equals(Buffer.from('AWBKP001'))) {
      const snapshot = await readPackage(file, password);
      return await callback({ snapshot });
    }
    if (!header.subarray(0, 8).equals(MAGIC)) throw new Error('备份包格式不支持');
    return await withPrivateTemp(async (directory) => {
      await ensureSpace(directory, before.size - HEADER_BYTES - TAG_BYTES);
      const payload = await open(path.join(directory, 'payload'), 'wx+', 0o600);
      let key;
      try {
        key = await derivePackageKey(password, header.subarray(8, 24));
        const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(24));
        decipher.setAAD(header);
        decipher.setAuthTag(await readExact(input, TAG_BYTES, before.size - TAG_BYTES));
        for await (const chunk of readRange(input, HEADER_BYTES, before.size - HEADER_BYTES - TAG_BYTES)) await writeAll(payload, decipher.update(chunk));
        let final;
        try { final = decipher.final(); }
        catch { throw new Error('密码错误，或备份包已损坏'); }
        await writeAll(payload, final);
        if (identity(await input.stat()) !== identity(before)) throw new Error('备份包在读取期间变化');
        await payload.sync();
        const prepared = await parsePayload(payload, before.size - HEADER_BYTES - TAG_BYTES);
        return await callback(prepared);
      } finally {
        key?.fill(0);
        await payload.close();
      }
    });
  } finally { await input.close(); }
}

export async function writeStreamPackage(output, snapshot, stagingRoot, password) {
  validateSnapshot(snapshot);
  if (snapshot.format !== 'assistant-workspace-snapshot-v3') throw new Error('需要流式清单');
  const manifest = Buffer.from(JSON.stringify(snapshot));
  if (manifest.length > STREAM_LIMITS.manifestBytes) throw new Error('清单超过 16 MiB 上限');
  const length = Buffer.alloc(4); length.writeUInt32BE(manifest.length);
  const parent = await realpath(path.dirname(path.resolve(output)));
  const destination = path.join(parent, path.basename(output));
  const temporary = path.join(parent, `.awbackup-${randomBytes(12).toString('hex')}.partial`);
  const header = Buffer.concat([MAGIC, randomBytes(16), randomBytes(12)]);
  await ensureSpace(parent, snapshot.totalBytes + manifest.length + HEADER_BYTES + TAG_BYTES + 4);
  const key = await derivePackageKey(password, header.subarray(8, 24));
  let writer;
  try {
    writer = await open(temporary, 'wx', 0o600);
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(24));
    cipher.setAAD(header);
    await writeAll(writer, header);
    await writeAll(writer, cipher.update(length));
    await writeAll(writer, cipher.update(manifest));
    for (const entry of snapshot.entries.filter((entry) => entry.kind === 'file')) {
      const source = path.join(stagingRoot, entry.dataset, ...entry.path.split('/'));
      const metadata = await stableFile(source, { maxBytes: STREAM_LIMITS.fileBytes });
      if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('暂存文件与清单不符');
      const handle = await open(source, 'r');
      const hash = createHash('sha256');
      try {
        for await (const chunk of readRange(handle, 0, entry.size)) { hash.update(chunk); await writeAll(writer, cipher.update(chunk)); }
        if ((await handle.stat()).size !== entry.size || hash.digest('hex') !== entry.sha256) throw new Error('暂存文件在加密期间变化');
      } finally { await handle.close(); }
    }
    await writeAll(writer, cipher.final());
    await writeAll(writer, cipher.getAuthTag());
    await writer.sync();
    await writer.close(); writer = undefined;
    await withOpenedPackage(temporary, password, async () => {});
    await link(temporary, destination);
    return destination;
  } finally {
    key.fill(0);
    try { await writer?.close(); } finally { await unlink(temporary).catch(() => {}); }
  }
}

export async function createStreamBackup(options, password) {
  return withPrivateTemp(async (stagingRoot) => {
    const snapshot = await collectSnapshot({ ...options, stagingRoot });
    const output = await writeStreamPackage(options.output, snapshot, stagingRoot, password);
    return { snapshot, output };
  });
}
