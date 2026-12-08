async function inputJson(){let bytes=0,parts=[];for await(const chunk of process.stdin){bytes+=chunk.length;if(bytes>256*1024)throw Error('input-limit');parts.push(chunk);}return JSON.parse(Buffer.concat(parts).toString('utf8'));}
function denyOperations(){
  let attempts=0;const deny=()=>{attempts++;throw Error('forbidden-operation');};
  for(const name of ['node:http','node:https']){const api=require(name);api.request=api.get=deny;}
  const net=require('node:net');net.connect=net.createConnection=deny;net.Socket.prototype.connect=deny;net.Server.prototype.listen=deny;
  require('node:tls').connect=deny;require('node:http2').connect=deny;require('node:dgram').createSocket=deny;
  const dns=require('node:dns');for(const name of Object.keys(dns))if(/^(lookup|resolve|reverse)/.test(name)&&typeof dns[name]==='function')dns[name]=deny;
  for(const name of Object.keys(dns.promises))if(typeof dns.promises[name]==='function')dns.promises[name]=deny;
  for(const name of ['spawn','exec','execFile','fork','spawnSync','execSync','execFileSync'])require('node:child_process')[name]=deny;
  require('node:worker_threads').Worker=deny;globalThis.fetch=deny;globalThis.WebSocket=deny;
  require('node:module').syncBuiltinESMExports();
  return ()=>attempts;
}
module.exports={inputJson,denyOperations};
