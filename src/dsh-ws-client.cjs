const {decodeFrame}=require('./dsh-ws-frames.cjs');
const ALLOWED=new Set(['session/follow','session/observeState','session/observeProjections']);

function socketAddress(origin) {
  const url=new URL(origin);
  if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash || url.pathname!=='/')throw new Error('websocket requires ephemeral IPv4 loopback');
  url.protocol='ws:';url.pathname='/api/remote.mux';return url.href;
}

async function openMux(WebSocket,origin,cookie) {
  const socket=new WebSocket(socketAddress(origin),{headers:{cookie},perMessageDeflate:false,maxPayload:64*1024*1024,handshakeTimeout:5000});
  const streams=new Map(),retired=new Set();let nextId=0,queued=0,failure,cancels=0,closed=false;
  let closeResolve;const ended=new Promise(resolve=>{closeResolve=resolve;});
  function fail(error) {
    failure=error;
    for(const entry of streams.values()){entry.waiter?.reject(error);entry.waiter=undefined;}
  }
  socket.on('error',()=>{fail(new Error('websocket carrier failed'));});
  socket.on('close',(code)=>{closed=true;closeResolve(code);fail(new Error('websocket carrier closed'));});
  socket.on('message',(data,isBinary)=>{
    try{
      const frame=decodeFrame(data,isBinary),entry=streams.get(frame.streamId);
      if(!entry){if(retired.has(frame.streamId))return;throw new Error('websocket unknown stream');}
      const item={frame,bytes:data.length};
      if(entry.waiter){const waiter=entry.waiter;entry.waiter=undefined;waiter.resolve(item);}
      else{queued+=item.bytes;if(queued>64*1024*1024 || entry.queue.length>=1000)throw new Error('websocket inbox limit');entry.queue.push(item);}
    }catch{fail(new Error('websocket response rejected'));socket.terminate();}
  });
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{socket.terminate();reject(new Error('websocket open timeout'));},5500);
      socket.once('open',()=>{clearTimeout(timer);resolve();});
      socket.once('error',()=>{clearTimeout(timer);reject(new Error('websocket open failed'));});
      socket.once('unexpected-response',(_,response)=>{response.resume();clearTimeout(timer);socket.terminate();reject(new Error('websocket admission refused'));});
    });
  }catch(error){socket.terminate();throw error;}
  function open(endpoint,request) {
    if(!ALLOWED.has(endpoint))throw new Error('websocket endpoint not allowed');
    if(endpoint==='session/follow' && request.activate!==false)throw new Error('websocket follow must be passive');
    if(failure || socket.readyState!==1)throw new Error('websocket carrier unavailable');
    const id='migration-stream-'+(++nextId);
    streams.set(id,{queue:[],waiter:undefined});
    socket.send(JSON.stringify({type:'open',streamId:id,endpoint,payload:{args:{request}}}));return id;
  }
  async function next(id) {
    if(failure)throw failure;
    const entry=streams.get(id);if(!entry)throw new Error('websocket stream unavailable');
    let item;
    if(entry.queue.length){item=entry.queue.shift();queued-=item.bytes;}
    else{
      if(entry.waiter)throw new Error('websocket concurrent read');
      item=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{entry.waiter=undefined;reject(new Error('websocket item timeout'));},5000);
        entry.waiter={resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}};
      });
    }
    if(item.frame.type==='error'){const error=new Error('websocket stream refused');error.code=item.frame.error.code;throw error;}
    if(item.frame.type!=='item')throw new Error('websocket stream ended before expected item');
    return item.frame.value;
  }
  function cancel(id) {
    const entry=streams.get(id);if(!entry)return;
    for(const item of entry.queue)queued-=item.bytes;
    entry.waiter?.reject(new Error('websocket stream cancelled'));streams.delete(id);retired.add(id);
    if(socket.readyState===1){socket.send(JSON.stringify({type:'cancel',streamId:id}));cancels++;}
  }
  async function close(abrupt=false) {
    if(!closed){if(abrupt)socket.terminate();else socket.close(1000,'migration inspection complete');}
    let timer;
    try{return await Promise.race([ended,new Promise((_,reject)=>{timer=setTimeout(()=>{socket.terminate();reject(new Error('websocket close timeout'));},5000);})]);}
    finally{clearTimeout(timer);}
  }
  return {open,next,cancel,close,stats:()=>({opened:nextId,cancelSent:cancels})};
}

async function expectRefusal(WebSocket,origin,headers,expectedStatus) {
  const socket=new WebSocket(socketAddress(origin),{headers,handshakeTimeout:5000,perMessageDeflate:false});
  socket.on('error',()=>{});
  let timer;
  try{
    return await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(new Error('websocket refusal timeout')),5500);
      socket.once('open',()=>reject(new Error('websocket unexpectedly admitted')));
      socket.once('unexpected-response',(_,response)=>{response.resume();if(response.statusCode===expectedStatus)resolve(response.statusCode);else reject(new Error('websocket refusal status'));});
      socket.once('error',()=>reject(new Error('websocket refusal missing HTTP status')));
    });
  }finally{clearTimeout(timer);socket.terminate();}
}
module.exports={openMux,expectRefusal,socketAddress};
