const METHODS = new Set(['list','events','state','projections']);

async function readResponseBytes(response) {
  const reader=response.body?.getReader();
  if(!reader)throw new Error('gateway HTTP response absent');
  const parts=[];let bytes=0;
  try{while(true){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;
    if(bytes>64*1024*1024)throw new Error('gateway HTTP response limit');parts.push(Buffer.from(value));}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return Buffer.concat(parts,bytes);
}

function parseReply(body, rpcId) {
  if (!body || body.type !== 'server-response' || body.rpcId !== rpcId || !body.result || typeof body.result.ok !== 'boolean') throw new Error('gateway response envelope');
  if (!body.result.ok) {
    // Never forward server diagnostics, which can contain values from a request or stored event.
    const error = new Error('gateway request refused');
    error.code = typeof body.result.error?.code === 'string' ? body.result.error.code : 'invalid-error';
    throw error;
  }
  if (!Object.hasOwn(body.result,'value')) throw new Error('gateway response value');
  return body.result.value;
}

function createHttpController(origin,cookie,fetchRequest = fetch) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('gateway must use ephemeral IPv4 loopback');
  let sequence = 0; const completed = new Set();
  async function call(method,request,signal) {
    if (!METHODS.has(method)) throw new Error('inspection endpoint not allowed');
    const rpcId = 'migration-'+(++sequence), endpoint = 'session/'+method;
    const response = await fetchRequest(new URL('/api/'+endpoint,url),{method:'POST',redirect:'manual',signal,
      headers:{'content-type':'application/json',cookie},body:JSON.stringify({type:'client-request',rpcId,method:endpoint,
        payload:{args:{[method === 'list' ? '_request' : 'request']:request}}})});
    if (response.status !== 200) throw new Error('gateway HTTP request refused');
    // The worker already limits source logs; also bound the encoded HTTP reply before JSON parsing.
    const bytes=await readResponseBytes(response);
    let body;try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
    catch{throw new Error('gateway HTTP response invalid');}
    const value=parseReply(body,rpcId);completed.add(method);return value;
  }
  return {controller:Object.fromEntries([...METHODS].map(method=>[method,(request,signal)=>call(method,request,signal)])),call,
    stats:()=>({readRequests:sequence,methods:[...completed].sort()})};
}
module.exports = { createHttpController, parseReply, readResponseBytes };
