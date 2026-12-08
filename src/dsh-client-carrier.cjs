const {readResponseBytes}=require('./dsh-http-client.cjs');
const {decodeFrame}=require('./dsh-ws-frames.cjs');
const {socketAddress}=require('./dsh-ws-client.cjs');
const READS=new Set(['list','events','state','projections']);
const STREAMS=new Set(['session/follow','session/observeState','session/observeProjections']);

function createClientCarrier(origin,cookie,WebSocket,fetchRequest=fetch) {
  const wsAddress=socketAddress(origin),sockets=new Set(),methods=new Set();
  let requests=0,opened=0,closed=0,cancels=0,stopped=false;
  async function boundedFetch(input,init) {
    if(stopped)throw new Error('official client carrier closed');
    const url=new URL(input,origin),method=url.pathname.slice('/api/session/'.length);
    if(url.origin!==origin || url.username || url.password || !READS.has(method) || url.pathname!=='/api/session/'+method || url.search || url.hash || init?.method!=='POST')throw new Error('official client HTTP target refused');
    let body;try{body=JSON.parse(init.body);}catch{throw new Error('official client request invalid');}
    if(body.type!=='client-request'||body.method!=='session/'+method||typeof body.rpcId!=='string')throw new Error('official client request envelope');
    requests++;
    const response=await fetchRequest(url,{...init,redirect:'manual',headers:{'content-type':'application/json',cookie}});
    if(response.status!==200){await response.body?.cancel();throw new Error('official client HTTP refused');}
    const bytes=await readResponseBytes(response);
    // Keep correlation, JSON parsing and generated codecs inside the installed Connection/Gateway.
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    methods.add(method);return new Response(bytes,{status:200,headers:{'content-type':'application/json'}});
  }
  function createWebSocket(url) {
    if(stopped||url!==wsAddress)throw new Error('official client socket target refused');
    const socket=new WebSocket(url,{headers:{cookie},perMessageDeflate:false,maxPayload:64*1024*1024,handshakeTimeout:5000});
    sockets.add(socket);opened++;let received=0,count=0;const listeners=new Map();
    const dispatch=(type,event)=>{for(const entry of [...(listeners.get(type)||[])]){if(entry.once)listeners.get(type).delete(entry);entry.listener(event);}};
    socket.on('open',()=>dispatch('open',{}));socket.on('error',()=>dispatch('error',{}));
    socket.on('close',()=>{closed++;dispatch('close',{});});
    socket.on('message',(data,binary)=>{
      try{decodeFrame(data,binary);received+=data.length;if(received>64*1024*1024||++count>4096)throw new Error('limit');}
      catch{socket.terminate();return;}
      dispatch('message',{data:data.toString('utf8')});
    });
    return {
      get readyState(){return socket.readyState;},
      send(value){
        let frame;try{frame=JSON.parse(value);}catch{throw new Error('official client outbound frame invalid');}
        if(frame.type==='open'){
          if(!STREAMS.has(frame.endpoint)||frame.endpoint==='session/follow'&&frame.payload?.args?.request?.activate!==false)throw new Error('official client stream must be passive');
        }else if(frame.type==='cancel'){}
        else if(!['end'].includes(frame.type))throw new Error('official client uplink refused');
        socket.send(value);if(frame.type==='cancel')cancels++;
      },
      close:(code,reason)=>socket.close(code,reason),
      addEventListener(type,listener,options){if(!listeners.has(type))listeners.set(type,new Set());listeners.get(type).add({listener,once:options?.once===true});},
      removeEventListener(type,listener){for(const entry of listeners.get(type)||[])if(entry.listener===listener)listeners.get(type).delete(entry);}
    };
  }
  async function close(){
    stopped=true;
    const results=await Promise.allSettled([...sockets].map(socket=>new Promise((resolve,reject)=>{
      if(socket.readyState===3){resolve();return;}
      const timer=setTimeout(()=>{socket.terminate();reject(new Error('official client socket close timeout'));},5000);
      socket.once('close',()=>{clearTimeout(timer);resolve();});socket.close(1000,'inspection complete');
    })));
    if(results.some(result=>result.status==='rejected'))throw new Error('official client carrier cleanup failed');
  }
  return {transport:{fetch:boundedFetch,streamBaseUrl:origin+'/',createWebSocket},close,
    stats:()=>({readRequests:requests,methods:[...methods].sort(),socketsOpened:opened,socketsClosed:closed,cancelSent:cancels})};
}
module.exports={createClientCarrier,READS,STREAMS};
