// Synthetic events written by the installed backend, then independently read by that backend.
const path = require('node:path');
const {pathToFileURL}=require('node:url');
const { mkdir, writeFile } = require('node:fs/promises');
const { withDshServices, inspectNativeHome, inputJson } = require('../src/dsh-native-runtime.cjs');
(async () => {
  const request = await inputJson(), { install, home, project, compression } = request;
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, '未提交产物.txt'), 'synthetic project output\n');
  const sessions = [], aliases = [];
  await withDshServices(install, home, compression, async ({ persistence, attachments, modules }) => {
    const file = await attachments.saveFile({ data: Buffer.from('native-fixture-private-file'), name: '附件.txt' });
    const sharp = require(path.join(modules, 'sharp'));
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#abcdef' } }).png().toBuffer();
    const image = await attachments.saveImage({ data: png, mediaType: 'image/png', name: 'fixture.png' });
    const header = { version: 4, id: 'native-fixture-' + compression, createdAt: 1, cwd: project, isSeeded: false, delegationDepth: 0 };
    const handle = await persistence.create(header);
    try {
      const rows = [
        { type: 'user/message', surfaceOp: 'append', data: { id: 'native-user', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: 'native-fixture-private-user-history' }, { type: 'file', attachment: file }, { type: 'image', attachment: image }] } },
        { type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } },
        { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, stream: [], message: { id: 'native-assistant', role: 'assistant',
          source: { kind: 'model', provider: 'offline-fixture', model: 'no-model-called' }, content: [{ type: 'text', text: 'native-fixture-private-answer' }] } } },
        { type: 'step/end', data: { turn: 1, step: 1 } }, { type: 'turn/end', data: { turn: 1, ...request.omitTurnReason ? {} : { reason: { kind: 'completed' } } } }
      ];
      const turns = request.turns ?? 1;
      if (!Number.isSafeInteger(turns) || turns < 1 || turns > 30) throw new Error('fixture turns');
      const first = structuredClone(rows);
      for (let turn = 2; turn <= turns; turn++) {
        const batch = structuredClone(first);
        batch[0].data.id += '-'+turn; batch[3].data.message.id += '-'+turn;
        for (const event of batch) if (Object.hasOwn(event.data,'turn')) event.data.turn = turn;
        rows.push(...batch);
      }
      if(request.withProtectedHead){
        const {createSystemMessage}=await import(pathToFileURL(path.join(modules,'@deepseek-ai/dsh-llm/lib/index.js')).href);
        const user=rows.shift();
        rows.splice(2,0,{type:'system/message',surfaceOp:'append',data:{turn:1,step:1,message:createSystemMessage('')}},user);
      }
      if (request.withCwdChanges) {
        const child = path.join(project,'子目录'); await mkdir(child,{recursive:true});
        rows.find(event=>event.type==='user/message').data.content.push({type:'text',text:'Keep historical path literally: '+project});
        rows.push({type:'working-directory/change',data:{cwd:child}});
      }
      if(request.pendingInput)rows.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[{
        id:'native-pending-input',role:'user',source:{kind:'user'},content:[{type:'text',text:'synthetic pending input must stay pending'}]}]}});
      await handle.append(rows.map((event, seq) => ({ ...event, seq, time: seq + 2 })));
      await handle.flush();
    } finally { await handle.close(); }
    const item = (await persistence.list())[0];
    sessions.push(path.relative(home, path.dirname(item.location.path)).split(path.sep).join('/'));
    aliases.push({ digest: file.attachmentId.slice(7), name: file.name, bytes: file.bytes });
  });
  const report = await inspectNativeHome({ install, home, compression, sessions, aliases, projectSource: project });
  process.stdout.write(JSON.stringify({ ...report, sessionsPaths: sessions }));
})().catch(() => { process.stderr.write('合成 DSH 样本创建或回读失败。\n'); process.exitCode = 1; });
