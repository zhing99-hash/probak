// Mount only installed persistence and attachment services. Never boot profiles, Host, tools or models.
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const VERSION = '0.2.2-rc.5', COMMIT = '3f85d888b1297107937d9bd5b853f7e733e179a4';

async function withDshServices(install, home, compression, callback) {
  const archive = path.join(install, 'resources', 'app.asar');
  const info = JSON.parse(await fs.readFile(path.join(archive, 'package.json'), 'utf8'));
  if (info.version !== VERSION || info.dshBuildCommit !== COMMIT || info.dshBuildDirty !== false) throw new Error('runtime');
  const modules = path.join(archive, 'dsh', 'node_modules');
  const load = name => import(pathToFileURL(path.join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
  const { Context } = await load('cordis');
  const backend = await load('dsh-session-persistence-jsonl');
  const { SESSION_FORMAT_VERSION } = await load('dsh-session');
  if (SESSION_FORMAT_VERSION !== 4) throw new Error('format');
  const { LocalAttachmentStore } = await load('dsh-attachment-local');
  const ctx = new Context();
  const attachments = new LocalAttachmentStore(ctx, { dshHome: home });
  const fork = ctx.plugin(backend, { root: path.join(home, 'sessions'), compression });
  try {
    await fork.await();
    return await callback({ persistence: ctx.sessionPersistence, attachments, modules });
  } finally { await fork.dispose(); }
}

function safeRef(ref, validateRelative) {
  if (!ref || !/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 ||
      (ref.name !== undefined && (typeof ref.name !== 'string' || !ref.name || /[\\/\x00-\x1f]/.test(ref.name) || ref.name === '.' || ref.name === '..'))) throw new Error('reference');
  if (ref.name !== undefined) validateRelative(ref.name);
  return ref;
}

async function inspectNativeHome({ install, home, compression, sessions, aliases, projectSource, mappedProject = false }) {
  const { validateRelative } = await import('./policy.js');
  return withDshServices(install, home, compression, async ({ persistence, attachments }) => {
    const listed = await persistence.list();
    if (listed.length !== sessions.length) throw new Error('listing');
    const remaining = new Set(sessions), ids = new Set(), history = createHash('sha256');
    let events = 0, userMessages = 0, assistantMessages = 0, fileReferences = 0, imageReferences = 0, outsideSourceProject = 0;
    for (const item of [...listed].sort((a,b) => a.header.id.localeCompare(b.header.id, 'en'))) {
      const relative = path.relative(home, path.dirname(item.location.path)).split(path.sep).join('/');
      if (!remaining.delete(relative) || ids.has(item.header.id) || item.formatStatus !== 'current') throw new Error('listing');
      ids.add(item.header.id);
      const handle = await persistence.open(item.header.id, 'read');
      try {
        const header = handle.header;
        if (header.version !== 4 || header.isSeeded || header.parentSession !== undefined || header.origin !== undefined || header.delegationDepth !== 0 || handle.inheritedEventCount !== 0) throw new Error('lineage');
        const cwd = header.cwd;
        const relativeCwd = typeof cwd === 'string' && path.isAbsolute(cwd) ? path.relative(projectSource, cwd) : '..';
        if (relativeCwd === '..' || relativeCwd.startsWith('..' + path.sep) || path.isAbsolute(relativeCwd)) outsideSourceProject++;
        const rows = (await handle.read()).events;
        if (mappedProject) {
          const { mapDshSession } = await import('./dsh-mapping.js');
          mapDshSession(header,rows,projectSource,projectSource);
        }
        if (rows.length > 100000) throw new Error('limit');
        history.update(JSON.stringify({ id: header.id, header, events: rows }) + '\n');
        events += rows.length;
        for (const event of rows) {
          if (event.type === 'user/message') userMessages++;
          if (event.type === 'assistant/message') assistantMessages++;
          const message = event.type === 'user/message' ? event.data :
            ['assistant/message','developer/message','system/message','tool/result'].includes(event.type) ? event.data?.message : undefined;
          for (const part of message?.content ?? []) {
            if (part.type === 'file') {
              const ref = safeRef(part.attachment, validateRelative); let bytes = 0;
              if (typeof ref.name !== 'string') throw new Error('reference');
              for await (const chunk of attachments.readFileStream(ref)) bytes += chunk.byteLength;
              if (bytes !== ref.bytes) throw new Error('reference');
              fileReferences++;
            } else if (part.type === 'image') {
              const ref = safeRef(part.attachment, validateRelative);
              const stored = await attachments.readImage(ref);
              if (stored.data.byteLength !== ref.bytes) throw new Error('reference');
              imageReferences++;
            }
          }
        }
      } finally { await handle.close(); }
    }
    if (remaining.size) throw new Error('listing');
    for (const alias of aliases) {
      const ref = safeRef({ attachmentId: 'sha256:' + alias.digest, name: alias.name, bytes: alias.bytes }, validateRelative);
      let bytes = 0;
      for await (const chunk of attachments.readFileStream(ref)) bytes += chunk.byteLength;
      if (bytes !== alias.bytes) throw new Error('reference');
    }
    return { sessions: listed.length, events, userMessages, assistantMessages, fileReferences, imageReferences,
      fileAliases: aliases.length, outsideSourceProject, historySha256: history.digest('hex') };
  });
}

async function inputJson() {
  let size = 0; const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length; if (size > 256 * 1024) throw new Error('input'); chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function prepareNativeHome(request) {
  const { install, home, outputHome, compression, projectSource, projectTarget, aliases } = request;
  const { mapDshSession } = await import('./dsh-mapping.js');
  const expected = new Map(), mappings = new Map(); let mappedFields = 0;
  await withDshServices(install, home, compression, async ({ persistence: source }) => {
    await withDshServices(install, outputHome, compression, async ({ persistence: output }) => {
      for (const item of (await source.list()).sort((a,b) => a.header.id.localeCompare(b.header.id,'en'))) {
        const input = await source.open(item.header.id,'read');
        let mapped;
        try { mapped = mapDshSession(input.header,(await input.read()).events,projectSource,projectTarget); }
        finally { await input.close(); }
        expected.set(item.header.id,{ header: mapped.header, events: mapped.events });
        mappedFields += mapped.mappedFields;
        for (const value of mapped.mappings) {
          const prior = mappings.get(value.source);
          if (prior) prior.occurrences += value.occurrences; else mappings.set(value.source,{...value});
        }
        if (mappings.size > 1000) throw new Error('mapping limit');
        const writer = await output.create(mapped.header);
        try { await writer.append(mapped.events); await writer.flush(); }
        finally { await writer.close(); }
      }
    });
  });
  const sessions = [];
  // A fresh backend reads physical files, after disposing every writer and its cache.
  await withDshServices(install, outputHome, compression, async ({ persistence }) => {
    const listed = await persistence.list();
    if (listed.length !== expected.size) throw new Error('output listing');
    for (const item of listed) {
      const handle = await persistence.open(item.header.id,'read');
      try {
        const actual = { header: handle.header, events: (await handle.read()).events };
        if (!isDeepStrictEqual(actual,expected.get(item.header.id))) throw new Error('output events changed');
        expected.delete(item.header.id);
        sessions.push(path.relative(outputHome,path.dirname(item.location.path)).split(path.sep).join('/'));
      } finally { await handle.close(); }
    }
  });
  if (expected.size) throw new Error('missing output');
  const report = await inspectNativeHome({ install, home: outputHome, compression, projectSource: projectTarget, sessions, aliases });
  if (report.outsideSourceProject) throw new Error('unmapped directory');
  return { report, mappedFields, mappings: [...mappings.values()].sort((a,b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0), contentPreserved: true };
}
module.exports = { withDshServices, inspectNativeHome, prepareNativeHome, inputJson };
