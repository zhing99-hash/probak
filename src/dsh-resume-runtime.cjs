const path=require('node:path');
const {pathToFileURL}=require('node:url');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {withDshServices,inspectNativeHome}=require('./dsh-native-runtime.cjs');
const {PROVIDER,MODEL,ResumeAdmissionError,assertProbeControls,assertResumeRequest,emptyToolExecutor}=require('./dsh-resume-evidence.cjs');
const {TOOL_NAMES,createProjectTask}=require('./dsh-project-task.cjs');
const digest=value=>createHash('sha256').update(JSON.stringify(value)+'\n').digest('hex');

async function runOfflineResume(request,projectProbe){
  const {install,home,compression,phase,nonce,expectedHistorySha256}=request;
  if(![1,2].includes(phase)||!/^[0-9a-f]{32}$/.test(nonce||''))throw new Error('offline resume probe parameters');
  const info=JSON.parse(await fs.readFile(path.join(install,'resources/app.asar/package.json'),'utf8'));
  if(info.version!=='0.2.2-rc.5'||info.dshBuildCommit!=='3f85d888b1297107937d9bd5b853f7e733e179a4'||info.dshBuildDirty!==false)throw new Error('offline resume runtime');
  const modules=path.join(install,'resources/app.asar/dsh/node_modules/@deepseek-ai');
  const load=name=>import(pathToFileURL(path.join(modules,name,'lib/index.js')).href);
  const {Context}=await load('cordis'),sessions=await load('dsh-session'),{LlmAdapter,projectFilesToText}=await load('dsh-llm');
  if(sessions.SESSION_FORMAT_VERSION!==4)throw new Error('offline resume format');
  let before,sessionsPaths;
  await withDshServices(install,home,compression,async({persistence})=>{
    const list=await persistence.list();if(list.length!==1)throw new Error('offline resume requires one session');
    sessionsPaths=list.map(item=>path.relative(home,path.dirname(item.location.path)).split(path.sep).join('/'));
    const handle=await persistence.open(list[0].header.id,'read');
    try{before={id:handle.header.id,header:structuredClone(handle.header),events:(await handle.read()).events};}finally{await handle.close();}
  });
  if(digest(before)!==expectedHistorySha256)throw new Error('offline resume prefix changed');
  if(sessions.interruptedTurnClosers(before.events).length)throw new ResumeAdmissionError('incomplete-history');
  const firstSurface=before.events.find(event=>['system/message','user/message','developer/message','assistant/message','tool/result'].includes(event.type)&&event.surfaceOp);
  if(firstSurface?.type!=='system/message'||firstSurface.surfaceOp!=='append')throw new ResumeAdmissionError('missing-protected-head');
  const user={id:'awbackup-probe-user-'+nonce+'-'+phase,role:'user',source:{kind:'user'},content:[{type:'text',text:'AWBACKUP_OFFLINE_PROMPT:'+nonce+':'+phase}]};
  const reply='AWBACKUP_OFFLINE_REPLY:'+nonce+':'+phase;
  const ctx=new Context(),forks=[],tools={calls:0},toolDisposers=[];let handle,registration,executor,calls=0,matched=0,created=0,disposed=0,agentErrors=0;
  const projectTask=projectProbe?createProjectTask(request,tools):undefined,allowedTools=projectProbe?TOOL_NAMES:[];
  const expectedCalls=projectProbe?3:1,expectedTools=projectProbe?2:0;
  let baseline,lastError;
  ctx.on('agent/created',()=>{created++;});ctx.on('agent/disposed',()=>{disposed++;});ctx.on('agent/error',(...args)=>{agentErrors++;lastError=args.find(value=>value?.error)?.error;});
  async function mount(module,config){const fork=ctx.plugin(module.default||module,config);forks.push(fork);await fork.await();}
  class MockAdapter extends LlmAdapter {
    async resolveModel(provider,model){return {provider,id:model,name:model,inputModalities:['text','image']};}
    async *stream(options){
      if(++calls>expectedCalls)throw new Error('offline resume model call limit');
      assertProbeControls(options,before.id,allowedTools);
      if(calls===1)matched=assertResumeRequest(options,projectFilesToText(baseline,()=>undefined),user,before.id,allowedTools);
      if(projectTask){yield* projectTask.stream(options,calls,reply);return;}
      yield {type:'block-start',index:0,blockType:'text'};
      yield {type:'text-delta',index:0,text:reply};
      yield {type:'block-end',index:0,block:{type:'text',text:reply}};
      yield {type:'finish',reason:{kind:'stop'}};
    }
  }
  try{
    await mount(sessions.SessionStore);
    await mount((await load('dsh-session-projection')).SessionProjectionRegistry);
    await mount((await load('dsh-agent')).AgentRegistry);
    await mount(await load('dsh-session-persistence-jsonl'),{root:path.join(home,'sessions'),compression});
    await mount(await load('dsh-llm'));
    await mount(await load('dsh-system-prompt'));
    await mount(await load('dsh-tools'));
    if(projectTask){await mount(await load('dsh-tool-executor-native'));for(const definition of projectTask.definitions)toolDisposers.push(ctx.tools.register(definition));}
    else executor=ctx.tools.setExecutor(emptyToolExecutor(tools));
    registration=ctx.llm.registerAdapter([PROVIDER],new MockAdapter());
    await mount(await load('dsh-agent-loop'),{agents:[],maxParallelToolCalls:1});
    handle=await ctx.agents.resume({resumeSessionId:before.id,setup:(_agentCtx,agent)=>{
      if(agent.inbox.hasPending)throw new ResumeAdmissionError('pending-input');
      agent.model.select({provider:PROVIDER,model:MODEL});baseline=structuredClone(agent.session.deriveMessages());
    }});
    if(!baseline?.some(row=>row.role==='user')||!baseline.some(row=>row.role==='assistant'))throw new ResumeAdmissionError('conversation-absent');
    let timer,stop;
    const ended=new Promise((resolve,reject)=>{
      stop=ctx.on('session/event',(session,event)=>{
        if(session.id===before.id&&event.type==='turn/end'){if(event.data.reason?.kind==='completed')resolve();else reject(new Error('offline resume turn did not complete',{cause:lastError}));}
      });
      timer=setTimeout(()=>reject(new Error('offline resume turn timeout')),8000);
    });
    try{handle.agent.followup(user);await ended;}finally{clearTimeout(timer);await stop?.();}
    const deadline=Date.now()+1000;
    while(handle.agent.status!=='idle'){if(Date.now()>deadline)throw new Error('offline resume driver did not become idle');await new Promise(resolve=>setTimeout(resolve,5));}
    await handle.dispose();handle=undefined;
    if(calls!==expectedCalls||!matched||tools.calls!==expectedTools||agentErrors||created!==1||disposed!==1||ctx.agents.list().length||ctx.sessions.list().length||ctx.llm.listProviders().length!==1)throw new Error('offline resume lifecycle mismatch');
  }finally{
    try{await handle?.dispose();}finally{
      try{try{for(const dispose of toolDisposers.reverse())await dispose();}finally{for(const fork of forks.reverse())await fork.dispose();}}
      finally{registration?.();await executor?.();}
    }
  }
  let after;
  await withDshServices(install,home,compression,async({persistence})=>{
    const stored=await persistence.open(before.id,'read');
    try{after={id:stored.header.id,header:structuredClone(stored.header),events:(await stored.read()).events};}finally{await stored.close();}
  });
  if(!isDeepStrictEqual(after.header,before.header)||!isDeepStrictEqual(after.events.slice(0,before.events.length),before.events)||
    after.events.length<=before.events.length||after.events.length>before.events.length+1000||sessions.interruptedTurnClosers(after.events).length)throw new Error('offline resume persisted history mismatch');
  const appended=after.events.slice(before.events.length);
  if(appended.filter(row=>row.type==='user/message'&&row.data.id===user.id).length!==1||
    appended.filter(row=>row.type==='assistant/message'&&row.data.message?.content?.some(block=>block.type==='text'&&block.text===reply)).length!==1)throw new Error('offline resume persisted probe missing');
  if(phase===2&&!before.events.some(row=>row.type==='assistant/message'&&row.data.message?.content?.some(block=>block.type==='text'&&block.text==='AWBACKUP_OFFLINE_REPLY:'+nonce+':1')))throw new Error('offline resume prior process reply absent');
  const reading=await inspectNativeHome({...request,sessions:sessionsPaths});
  if(reading.historySha256!==digest(after))throw new Error('offline resume independent read mismatch');
  return {phase,modelCalls:calls,historicalMessagesMatched:matched,eventsBefore:before.events.length,eventsAfter:after.events.length,
    historyBeforeSha256:expectedHistorySha256,historyAfterSha256:reading.historySha256,historyPrefixPreserved:true,replyPersisted:true,
    toolsExecuted:tools.calls,agentsCreated:created,agentsDisposed:disposed,liveAgents:0,liveSessions:0,reading,
    ...(projectTask?{projectTask:projectTask.evidence()}:{} )};
}
const inspectOfflineResume=request=>runOfflineResume(request,false);
const inspectOfflineProject=request=>runOfflineResume(request,true);
module.exports={inspectOfflineResume,inspectOfflineProject};
