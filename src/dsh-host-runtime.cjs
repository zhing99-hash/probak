const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { readHostHistory } = require('./dsh-host-history.cjs');

// Explicit installed services only. No application boot, profile loader, webserver, Agent factory or LLM adapter.
async function inspectHost({ install, home, stateRoot, project, compression, sessions, expectedHistorySha256, transport = 'direct-host-services' }) {
  if (!['direct-host-services','http-loopback','http-websocket-loopback','http-official-client-loopback'].includes(transport)) throw new Error('unsupported inspection transport');
  const { validateRelative, isInside } = await import('./policy.js');
  const { mapDshSession } = await import('./dsh-mapping.js');
  const archive = path.join(install,'resources','app.asar');
  const info = JSON.parse(await fs.readFile(path.join(archive,'package.json'),'utf8'));
  if (info.version !== '0.2.2-rc.5' || info.dshBuildCommit !== '3f85d888b1297107937d9bd5b853f7e733e179a4' || info.dshBuildDirty !== false) throw new Error('runtime');
  const modules = path.join(archive,'dsh','node_modules','@deepseek-ai');
  const load = (name,file='index.js') => import(pathToFileURL(path.join(modules,name,'lib',file)).href);
  const { Context } = await load('cordis');
  const sessionModule = await load('dsh-session');
  if (sessionModule.SESSION_FORMAT_VERSION !== 4) throw new Error('format');
  const ctx = new Context(), forks = []; let gateway, webServerExpected = false;
  let sessionsCreated = 0, agentsCreated = 0;
  ctx.on('session/created',() => { sessionsCreated++; });
  ctx.on('agent/created',() => { agentsCreated++; });
  async function mount(module,config) {
    const selected = module.default || module, fork = ctx.plugin(selected,config);
    forks.push(fork); await fork.await();
  }
  function idle() {
    if (ctx.sessions.list().length || ctx.agents.list().length || sessionsCreated || agentsCreated || ctx.llm.listProviders().length || Boolean(ctx.get('webServer')) !== webServerExpected) throw new Error('host activated execution');
  }
  await fs.mkdir(stateRoot,{recursive:true,mode:0o700});
  try {
    await mount(sessionModule.SessionStore);
    await mount((await load('dsh-session-projection')).SessionProjectionRegistry);
    await mount((await load('dsh-agent')).AgentRegistry);
    await mount(await load('dsh-session-persistence-jsonl'),{root:path.join(home,'sessions'),compression});
    await mount((await load('dsh-session-query-sqlite')).SqliteSessionQueryEngine,{path:path.join(stateRoot,'query.sqlite'),openAt:'never'});
    await mount(await load('dsh-typert-registry'));
    await mount(await load('dsh-api-remote-access'));
    await mount(await load('dsh-api-gateway'),{websocketCompression:'none'});
    await mount(await load('dsh-storage'));
    await mount(await load('dsh-storage-json'),{root:path.join(stateRoot,'storage')});
    await mount(await load('dsh-storage-domain'),{backend:'json'});
    await mount(await load('dsh-workspace'));
    await mount(await load('dsh-fs-local'));
    await mount(await load('dsh-attachment-local'),{dshHome:home});
    await mount(await load('dsh-credentials-local'),{path:path.join(stateRoot,'browser-credentials.yaml'),dshHome:stateRoot,watch:false});
    await mount(await load('dsh-client-connection'));
    await mount(await load('dsh-commands'));
    await mount(await load('dsh-client-file-upload'));
    await mount(await load('dsh-llm'));
    await mount(await load('dsh-agent-default-model'),{provider:'migration-offline',model:'no-adapter'});
    await mount(await load('dsh-system-prompt'));
    await mount(await load('dsh-working-directory'),{defaultDirectory:project});
    await mount(await load('dsh-api-session-controller'),{nativeOpen:false});
    for (const name of ['sessions','agents','sessionPersistence','sessionQuery','sessionProjections','sessionController','workingDirectory','attachments','workspaceRegistry','connection','typertGateway','llm']) {
      if (!ctx.get(name)) throw new Error('host service unavailable');
    }
    idle();
    const signal = new AbortController().signal, listed = await ctx.sessionQuery.listSessions();
    if (transport !== 'direct-host-services') {
      if (!listed.length) throw new Error('gateway session unavailable');
      webServerExpected = true;
      gateway = await require('./dsh-http-gateway.cjs').openHttpGateway(ctx,await load('dsh-host-webserver'),listed[0].header.id,
        transport==='http-websocket-loopback'?{WebSocket:require(path.join(archive,'dsh','node_modules','ws'))}:
        transport==='http-official-client-loopback'?{createClient:options=>require('./dsh-client-inspection.cjs').createOfficialClientInspection({
          ...options,load,WebSocket:require(path.join(archive,'dsh','node_modules','ws'))})}:{});
      idle();
    }
    const controller = gateway?.controller ?? ctx.sessionController;
    const hostList = await controller.list({},signal);
    if (listed.length !== sessions || hostList.items.length !== sessions) throw new Error('host listing');
    const ids = new Set(), history = createHash('sha256'), surfaceHash = createHash('sha256');
    let events = 0, pages = 0, surfaceEvents = 0, fileReferences = 0, imageReferences = 0, directories = 0;
    for (const item of [...listed].sort((a,b) => a.header.id.localeCompare(b.header.id,'en'))) {
      if (item.live || !item.persisted || item.formatStatus !== 'current' || ids.has(item.header.id)) throw new Error('host source');
      const id = item.header.id; ids.add(id);
      const handle = await ctx.sessionPersistence.open(id,'read');
      let expected;
      try { expected = { header: handle.header, events: (await handle.read()).events }; }
      finally { await handle.close(); }
      mapDshSession(expected.header,expected.events,project,project);
      events += expected.events.length; if (events > 100000) throw new Error('host event limit');
      const logical = await ctx.sessionQuery.readSession(id);
      if (logical.inheritedEventCount !== 0 || !isDeepStrictEqual(logical.session,expected.header) || !isDeepStrictEqual(logical.events,expected.events)) throw new Error('host replay');
      history.update(JSON.stringify({id,header:logical.session,events:logical.events})+'\n');
      const summary = hostList.items.find(row => row.sessionId === id);
      if (!summary || summary.agentAvailable || summary.running || summary.cwd !== expected.header.cwd || summary.formatStatus !== 'current') throw new Error('host summary');
      const journal = await readHostHistory(controller,id,expected.events,signal);
      pages += journal.pages; if (pages > 2000) throw new Error('host page limit');
      const state = await controller.state({sessionId:id},signal);
      const cursor = expected.events.at(-1)?.seq ?? -1;
      if (state.cursor !== cursor || state.active || state.running || state.queue !== null || state.pendingInput.length !== 0) throw new Error('host state');
      const projection = await controller.projections({sessionId:id},signal);
      const cwd = expected.events.filter(e => e.type === 'working-directory/change').at(-1)?.data.cwd ?? expected.header.cwd;
      if (projection?.kind !== 'sequenced' || projection.asOfSeq !== cursor || projection.values.workingDirectory !== cwd || !isInside(project,cwd)) throw new Error('host directory');
      directories++;
      await gateway?.inspectWebSocket?.(expected.header,expected.events,cwd);
      await gateway?.inspectClient?.(expected.header,expected.events,cwd);
      const surface = await ctx.sessionQuery.readSurface(id);
      if (surface.capturedThroughSeq !== (cursor < 0 ? null : cursor) || !isDeepStrictEqual(surface.session,logical.session)) throw new Error('host surface');
      surfaceHash.update(JSON.stringify({id,events:surface.events})+'\n'); surfaceEvents += surface.events.length;
      for (const event of surface.events) {
        const message = event.type === 'user/message' ? event.data : event.data?.message;
        for (const part of message?.content ?? []) {
          if (!['file','image'].includes(part.type)) continue;
          const ref = part.attachment;
          if (!ref || !/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) throw new Error('host attachment');
          if (ref.name !== undefined) validateRelative(ref.name);
          if (part.type === 'file') {
            if (typeof ref.name !== 'string' || ref.name.includes('/')) throw new Error('host file reference');
            let bytes = 0; for await (const chunk of ctx.attachments.readFileStream(ref)) bytes += chunk.byteLength;
            if (bytes !== ref.bytes) throw new Error('host file'); fileReferences++;
          } else {
            if ((await ctx.attachments.readImage(ref)).data.byteLength !== ref.bytes) throw new Error('host image');
            imageReferences++;
          }
        }
      }
      idle();
    }
    const historySha256 = history.digest('hex');
    if (historySha256 !== expectedHistorySha256) throw new Error('host history digest');
    try { await fs.lstat(path.join(stateRoot,'query.sqlite')); throw new Error('search index unexpectedly opened'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await gateway?.close(); webServerExpected = false;
    idle();
    return { sessions: ids.size, events, historyPages: pages, projectedDirectories: directories, surfaceEvents,
      surfaceFileReferences: fileReferences, surfaceImageReferences: imageReferences, historySha256, surfaceSha256: surfaceHash.digest('hex'),
      liveSessionsCreated: sessionsCreated, agentsCreated, llmProviders: ctx.llm.listProviders().length, webServerMounted: Boolean(ctx.get('webServer')), searchIndexOpened: false,
      transport, composition: transport==='http-official-client-loopback'?'migration-official-client-read-v1':transport==='http-websocket-loopback'?'migration-websocket-read-v1':gateway?'migration-http-read-v1':'migration-cold-read-v1', ...(gateway ? {gateway:gateway.evidence} : {}) };
  } finally {
    try { await gateway?.close(); } finally { for (const fork of forks.reverse()) await fork.dispose(); }
  }
}
module.exports = { inspectHost };
