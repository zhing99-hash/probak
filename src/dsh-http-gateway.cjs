const { createHttpController } = require('./dsh-http-client.cjs');

async function openHttpGateway(ctx,webserverModule,sessionId,{WebSocket,createClient}={}) {
  const server = ctx.plugin(webserverModule.default || webserverModule,{host:'127.0.0.1',port:0});
  const peers=[];let release,closed=false,listenPort,evidence,client,websocket,official;
  async function close() {
    if(closed)return;closed=true;
    try { try{try{await official?.close();}finally{await websocket?.close();}}finally{for(const peer of peers.reverse())await peer.dispose();} }
    finally { try { await release?.(); } finally { await server.dispose(); } }
    if(listenPort){
      const open=await new Promise((resolve,reject)=>{
        const socket=require('node:net').createConnection({host:'127.0.0.1',port:listenPort});
        socket.setTimeout(2000);socket.once('connect',()=>{socket.destroy();resolve(true);});
        socket.once('error',error=>{socket.destroy();if(error.code==='ECONNREFUSED')resolve(false);else reject(new Error('gateway close probe failed'));});
        socket.once('timeout',()=>{socket.destroy();reject(new Error('gateway close probe timed out'));});
      });
      if(open)throw new Error('gateway listener still open');
      if(evidence){evidence.serverClosed=true;Object.assign(evidence,client.stats());}
    }
  }
  try {
    await server.await();
    const origin = ctx.webServer.getOrigin(), address = new URL(origin);
    if(address.protocol!=='http:' || address.hostname!=='127.0.0.1' || !address.port)throw new Error('gateway bind boundary');
    listenPort=Number(address.port);
    release=ctx.webServer.register({kind:'exact',path:'/',handler:(request,response)=>{
      if(ctx.connection.authorizeIndex(request,response)){response.writeHead(200,{'content-type':'text/plain'});response.end('migration inspection');}
    }});
    const launch = new URL(ctx.connection.authenticatedUrl(origin+'/'));
    if(launch.origin!==origin || launch.pathname!=='/')throw new Error('gateway authentication boundary');
    const authenticated = await fetch(launch,{redirect:'manual'});
    const cookies=authenticated.headers.getSetCookie();
    await authenticated.body?.cancel();
    if(authenticated.status!==303 || cookies.length!==1)throw new Error('gateway launch authentication');
    const cookie=cookies.map(value=>value.split(';')[0]).join('; ');
    if(!cookie)throw new Error('gateway authentication cookie absent');
    client=createHttpController(origin,cookie);
    const envelope=(rpcId,args)=>({type:'client-request',rpcId,method:'session/list',payload:{args}});
    async function post(headers,body) {
      return fetch(origin+'/api/session/list',{method:'POST',redirect:'manual',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
    }
    const unauthenticated=await post({},envelope('no-cookie',{_request:{}}));
    const invalidCookie=await post({cookie:cookie.split('=')[0]+'=invalid-migration-cookie'},envelope('bad-cookie',{_request:{}}));
    const foreignOrigin=await post({cookie,origin:'http://migration-untrusted.invalid'},envelope('foreign-origin',{_request:{}}));
    for(const response of [unauthenticated,invalidCookie,foreignOrigin])await response.body?.cancel();
    if(unauthenticated.status!==401 || invalidCookie.status!==401 || foreignOrigin.status!==403)throw new Error('gateway HTTP admission did not refuse');
    const invalidArgs=await post({cookie},envelope('bad-args',{_request:{},unexpected:true}));
    const invalidBody=await invalidArgs.json();
    if(invalidArgs.status!==200 || invalidBody.rpcId!=='bad-args' || invalidBody.result?.ok!==false || invalidBody.result.error?.code!=='gateway/arguments-invalid')throw new Error('gateway argument boundary');
    const malformed=await post({cookie},{args:{_request:{}}});const malformedBody=await malformed.json();
    if(malformed.status!==200 || malformedBody.result?.ok!==false || malformedBody.result.error?.code!=='gateway/bad-request')throw new Error('gateway envelope boundary');
    const handler=ctx.connection.createSharedFetchHandler('/api');
    const owner=ctx.connection.createPeer({principal:{kind:'owner'},interactions:'none'});
    const denied=ctx.connection.createPeer({principal:{kind:'migration-unregistered'},interactions:'none'});
    peers.push(owner,denied);
    async function carrier(method,args,peer,rpcId) {
      const endpoint='session/'+method;
      const response=await handler.fetch(new Request(origin+'/api/'+endpoint,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({type:'client-request',rpcId,method:endpoint,payload:{args}})}),peer);
      if(response.status!==200)throw new Error('gateway peer carrier status');
      const body=await response.json();if(body.rpcId!==rpcId)throw new Error('gateway peer correlation');return body.result;
    }
    const ownerRead=await carrier('list',{_request:{}},owner,'owner-peer');
    const deniedRead=await carrier('list',{_request:{}},denied,'denied-peer');
    const deniedWrite=await carrier('prompt',{request:{sessionId,content:[{type:'text',text:'synthetic-write-must-not-run'}]}},denied,'denied-write');
    if(ownerRead?.ok!==true || deniedRead?.ok!==false || deniedRead.error?.code!=='remote-access/denied' ||
      deniedWrite?.ok!==false || deniedWrite.error?.code!=='remote-access/denied')throw new Error('gateway peer access boundary');
    await owner.dispose();
    const disposed=await carrier('list',{_request:{}},owner,'disposed-peer');
    if(disposed?.ok!==false || disposed.error?.code!=='gateway/peer-disposed')throw new Error('gateway peer lifetime boundary');
    evidence={bindHost:'127.0.0.1',ephemeralPort:true,authentication:'launch-token-cookie',serverClosed:false,
      unauthenticatedStatus:unauthenticated.status,invalidCookieStatus:invalidCookie.status,foreignOriginStatus:foreignOrigin.status,
      malformedEnvelopeCode:malformedBody.result.error.code,invalidArgumentsCode:invalidBody.result.error.code,
      deniedReadCode:deniedRead.error.code,deniedWriteCode:deniedWrite.error.code,disposedPeerCode:disposed.error.code,
      authorizationCarrier:'connection-fetch-with-explicit-peer',descriptorMode:ctx.typert.local.get('session/list')===undefined?'src':'generated'};
    if(WebSocket){
      websocket=await require('./dsh-ws-inspection.cjs').createWebSocketInspection(WebSocket,origin,cookie);
      evidence.websocket=websocket.evidence;
    }
    if(createClient){official=await createClient({origin,cookie});client=official;evidence.officialClient=official.evidence;}
    return {controller:client.controller,close,evidence,inspectWebSocket:websocket?.inspectSession,inspectClient:official?.inspectSession};
  }catch(error){await close();throw error;}
}
module.exports={openHttpGateway};
