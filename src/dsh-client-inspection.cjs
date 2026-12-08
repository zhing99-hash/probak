const {isDeepStrictEqual}=require('node:util');
const {createClientCarrier,READS,STREAMS}=require('./dsh-client-carrier.cjs');

async function createOfficialClientInspection({load,WebSocket,origin,cookie}) {
  const {Context}=await load('cordis'),connection=await load('dsh-client-connection','client.node.js');
  const gateway=await load('dsh-api-gateway','client.node.js'),artifact=(await load('dsh-api-session-controller','typert.remote-client.js')).TYPERT_REMOTE;
  const carrier=createClientCarrier(origin,cookie,WebSocket),ctx=new Context(),forks=[];
  let unmount,complete=false;
  const evidence={implementation:'installed-node-client',descriptorMode:'generated-client',inputCodecRejected:false,resultCodecRejected:false,
    snapshots:0,stateBaselines:0,projectionReadiness:0,closed:false};
  async function close(){
    if(complete)return;
    try{try{await unmount?.();}finally{for(const fork of forks.reverse())await fork.dispose();}}
    finally{await carrier.close();}
    Object.assign(evidence,carrier.stats());evidence.closed=true;complete=true;
  }
  try{
    const selected=artifact.descriptors.filter(d=>d.namespace==='session'&&(READS.has(d.method)||STREAMS.has(d.namespace+'/'+d.method)));
    if(selected.length!==7||selected.some(d=>d.namespace!=='session'||d.result.mode!=='strict'))throw new Error('official client descriptor mismatch');
    const method=artifact.methods['session/list'];
    evidence.inputCodecRejected=!method.input({strict:true}).create().safeParse({_request:{cursor:42}}).success;
    evidence.resultCodecRejected=!method.result.create().safeParse({items:'synthetic-invalid-value'}).success;
    if(!evidence.inputCodecRejected||!evidence.resultCodecRejected)throw new Error('official generated codecs not enforced');
    connection.installConnection(ctx,{interactions:'none',transport:carrier.transport});
    for(const module of [await load('dsh-typert-registry'),gateway]){const fork=ctx.plugin(module.default||module);forks.push(fork);await fork.await();}
    unmount=await ctx.remote.$mount({package:artifact.package,descriptors:selected});
    function validateInput(method,request){
      const descriptor=artifact.methods['session/'+method];
      if(!descriptor.input({strict:true}).create().safeParse({[method==='list'?'_request':'request']:request}).success)throw new Error('official client generated input rejected');
    }
    function validateResult(method,value){
      if(!artifact.methods['session/'+method].result.create().safeParse(value).success)throw new Error('official client generated result rejected');
      return value;
    }
    const controller=Object.fromEntries([...READS].map(method=>[method,async(request,signal)=>{
      validateInput(method,request);
      const result=await ctx.remote.session[method](request,signal);
      if(!result.ok)throw new Error('official client read failed');return validateResult(method,result.value);
    }]));
    async function inspectSession(header,events,cwd){
      const abort=new AbortController(),cursor=events.at(-1)?.seq??-1,streams=[];
      async function first(method,request){
        validateInput(method,request);
        const stream=ctx.remote.session[method](request,abort.signal),iterator=stream[Symbol.asyncIterator]();streams.push(iterator);
        const result=await iterator.next();if(result.done)throw new Error('official client stream ended');return validateResult(method,result.value);
      }
      try{
        const snapshot=await first('follow',{address:{kind:'session',sessionId:header.id},activate:false,maxMessages:100000});
        if(snapshot.type!=='snapshot'||snapshot.cursor!==cursor||snapshot.hasMore||!isDeepStrictEqual(snapshot.header,header)||
          !isDeepStrictEqual(snapshot.records,events.map(event=>({type:'event',event})))||snapshot.projections?.asOfSeq!==cursor||snapshot.projections.values.workingDirectory!==cwd)throw new Error('official client snapshot mismatch');
        evidence.snapshots++;
        const state=await first('observeState',{sessionId:header.id});
        if(state.cursor!==cursor||state.active||state.running||state.queue!==null||state.pendingInput.length)throw new Error('official client state mismatch');
        evidence.stateBaselines++;
        if((await first('observeProjections',{sessionId:header.id})).type!=='ready')throw new Error('official client projection not ready');
        evidence.projectionReadiness++;
      }finally{abort.abort();await Promise.allSettled(streams.map(stream=>stream.return?.()));}
    }
    return {controller,inspectSession,close,evidence,stats:carrier.stats};
  }catch(error){await close();throw error;}
}
module.exports={createOfficialClientInspection};
