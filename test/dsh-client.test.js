import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import {access} from 'node:fs/promises';
import {createClientCarrier} from '../src/dsh-client-carrier.cjs';
import {inspectDshInstall} from '../src/dsh-native.js';
import {checkDshClient} from '../src/dsh-host.js';
import {checkDshPrepared} from '../src/dsh-prepare.js';
import {proveDshClient,withSyntheticDshCandidate} from '../scripts/prove-dsh-host.js';

class FixtureSocket extends EventEmitter {
  static last;
  constructor(){super();this.readyState=0;this.sent=[];FixtureSocket.last=this;queueMicrotask(()=>{if(this.readyState===0){this.readyState=1;this.emit('open');}});}
  send(value){this.sent.push(JSON.parse(value));}
  close(){if(this.readyState===3)return;this.readyState=3;this.emit('close');}
  terminate(){this.close();}
}
const request=(method='list')=>({method:'POST',body:JSON.stringify({type:'client-request',rpcId:'fixture-id',method:'session/'+method,payload:{args:{}}})});

test('官方客户端传输只接受本机四个 HTTP 读取接口，保留原始信封给官方库',async()=>{
  let calls=0;const abort=new AbortController();
  const carrier=createClientCarrier('http://127.0.0.1:1234','fixture-cookie',FixtureSocket,async(url,init)=>{
    calls++;assert.equal(url.origin,'http://127.0.0.1:1234');assert.equal(init.redirect,'manual');assert.equal(init.signal,abort.signal);assert.equal(init.headers.cookie,'fixture-cookie');
    return new Response(JSON.stringify({type:'server-response',rpcId:'fixture-id',result:{ok:true,value:{raw:true}}}));
  });
  for(const url of ['https://127.0.0.1:1234/api/session/list','http://example.invalid/api/session/list','http://u:p@127.0.0.1:1234/api/session/list','api/session/prompt','api/session/list?extra=1'])await assert.rejects(carrier.transport.fetch(url,request()),/target/);
  for(const method of ['list','events','state','projections']){
    const response=await carrier.transport.fetch('api/session/'+method,{...request(method),signal:abort.signal});
    assert.deepEqual(await response.json(),{type:'server-response',rpcId:'fixture-id',result:{ok:true,value:{raw:true}}});
  }
  assert.equal(calls,4);assert.deepEqual(carrier.stats().methods,['events','list','projections','state']);await carrier.close();
  await assert.rejects(carrier.transport.fetch('api/session/list',request()),/closed/);
});

test('官方客户端 HTTP 超限时取消源响应流，拒绝非法 UTF-8',async()=>{
  let cancelled=false;
  const carrier=createClientCarrier('http://127.0.0.1:1234','fixture',FixtureSocket,async()=>new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(64*1024*1024+1));},cancel(){cancelled=true;}})));
  await assert.rejects(carrier.transport.fetch('api/session/list',request()),/limit/);assert.equal(cancelled,true);await carrier.close();
  const bad=createClientCarrier('http://127.0.0.1:1234','fixture',FixtureSocket,async()=>new Response(new Uint8Array([0xc3,0x28])));
  await assert.rejects(bad.transport.fetch('api/session/list',request()));await bad.close();
});

test('官方客户端载体拒绝激活、写入和畸形帧，关闭所有已创建连接',async()=>{
  const carrier=createClientCarrier('http://127.0.0.1:1234','fixture',FixtureSocket);
  assert.throws(()=>carrier.transport.createWebSocket('ws://example.invalid/api/remote.mux'),/target/);
  const socket=carrier.transport.createWebSocket('ws://127.0.0.1:1234/api/remote.mux'),physical=FixtureSocket.last;let messages=0;
  socket.addEventListener('message',()=>messages++);await Promise.resolve();
  const open=(endpoint,request)=>JSON.stringify({type:'open',streamId:'fixture',endpoint,payload:{args:{request}}});
  assert.throws(()=>socket.send(open('session/prompt',{})),/passive/);assert.throws(()=>socket.send(open('session/follow',{activate:true})),/passive/);
  assert.throws(()=>socket.send(JSON.stringify({type:'item',streamId:'fixture',value:'private-value'})),/uplink/);
  socket.send(open('session/follow',{activate:false}));socket.send(JSON.stringify({type:'cancel',streamId:'fixture'}));
  physical.emit('message',Buffer.from(JSON.stringify({type:'item',streamId:'fixture',value:{raw:true}})),false);assert.equal(messages,1);
  physical.emit('message',Buffer.from('private-invalid-frame'),false);assert.equal(messages,1);assert.equal(physical.readyState,3);
  carrier.transport.createWebSocket('ws://127.0.0.1:1234/api/remote.mux');await Promise.resolve();await carrier.close();
  assert.equal(carrier.stats().socketsOpened,2);assert.equal(carrier.stats().socketsClosed,2);assert.equal(carrier.stats().cancelSent,1);
});

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 官方 Node 客户端、生成式 schema 与真实 HTTP/WebSocket 回读',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshClient({install,compression,turns}),client=report.gateway.officialClient;
  assert.equal(report.status,'dsh-client-roundtrip-passed');assert.equal(report.events,6*turns+1);assert.equal(report.transport,'http-official-client-loopback');
  assert.equal(client.implementation,'installed-node-client');assert.equal(client.descriptorMode,'generated-client');assert.equal(client.inputCodecRejected,true);assert.equal(client.resultCodecRejected,true);
  assert.equal(client.snapshots,1);assert.equal(client.stateBaselines,1);assert.equal(client.projectionReadiness,1);assert.ok(client.cancelSent>=3);
  assert.equal(client.closed,true);assert.ok(client.socketsOpened>=1);assert.equal(client.socketsOpened,client.socketsClosed);assert.equal(report.gateway.serverClosed,true);
  assert.equal(report.agentsCreated,0);assert.equal(report.liveSessionsCreated,0);assert.equal(report.llmProviders,0);assert.equal(report.nativeResume,'unverified');
  if(turns===26)assert.ok(report.historyPages>1);
});

native('官方客户端投影失败不修复日志，原候选仍可原生回读',async()=>
  withSyntheticDshCandidate({install,compression:'none',omitTurnReason:true},async options=>{
    await assert.rejects(checkDshClient(options),error=>/未通过/.test(error.message)&&!error.message.includes('kind'));
    assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');
  }));
