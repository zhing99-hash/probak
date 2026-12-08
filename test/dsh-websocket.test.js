import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import {access} from 'node:fs/promises';
import {decodeFrame} from '../src/dsh-ws-frames.cjs';
import {openMux,socketAddress} from '../src/dsh-ws-client.cjs';
import {inspectDshInstall} from '../src/dsh-native.js';
import {checkDshWebSocket} from '../src/dsh-host.js';
import {checkDshPrepared} from '../src/dsh-prepare.js';
import {proveDshWebSocket,withSyntheticDshCandidate} from '../scripts/prove-dsh-host.js';

class FixtureSocket extends EventEmitter {
  static last;
  constructor(url,options){super();this.url=url;this.options=options;this.sent=[];this.readyState=0;FixtureSocket.last=this;queueMicrotask(()=>{this.readyState=1;this.emit('open');});}
  send(value){this.sent.push(JSON.parse(value));}
  close(){if(this.readyState===3)return;this.readyState=3;this.emit('close',1000);}
  terminate(){this.close();}
  frame(value){this.emit('message',Buffer.from(JSON.stringify(value)),false);}
}

test('WebSocket 信封严格校验 UTF-8、类型、字段和大小，诊断不回显正文',()=>{
  for(const value of [{type:'item',streamId:'s',value:{count:1}},{type:'end',streamId:'s'},{type:'error',streamId:'s',error:{code:'denied',message:'private-value'}}]){
    assert.deepEqual(decodeFrame(Buffer.from(JSON.stringify(value)),false),value);
  }
  const invalid=[Buffer.from('private-value'),Buffer.from([0xc3,0x28]),Buffer.from('[]'),Buffer.from(JSON.stringify({type:'open',streamId:'s'})),
    Buffer.from(JSON.stringify({type:'end',streamId:'s',extra:'private-value'})),Buffer.from(JSON.stringify({type:'error',streamId:'s',error:{}}))];
  for(const bytes of invalid)assert.throws(()=>decodeFrame(bytes,false),error=>!error.message.includes('private-value'));
  assert.throws(()=>decodeFrame(Buffer.from('{}'),true),/binary/);
  assert.throws(()=>decodeFrame(Buffer.alloc(64*1024*1024+1),false),/limit/);
});

test('WebSocket 只允许本机被动读取，逻辑取消不影响其他流并忽略迟到帧',async()=>{
  for(const origin of ['http://0.0.0.0:1234','http://example.invalid:1234','https://127.0.0.1:1234','http://127.0.0.1:1234/path','http://u:p@127.0.0.1:1234'])assert.throws(()=>socketAddress(origin));
  const mux=await openMux(FixtureSocket,'http://127.0.0.1:1234','fixture-cookie'),socket=FixtureSocket.last;
  try{
    assert.equal(socket.url,'ws://127.0.0.1:1234/api/remote.mux');assert.equal(socket.options.headers.cookie,'fixture-cookie');
    assert.throws(()=>mux.open('session/prompt',{}),/not allowed/);
    for(const activate of [undefined,true])assert.throws(()=>mux.open('session/follow',{activate}),/passive/);
    const history=mux.open('session/follow',{activate:false}),state=mux.open('session/observeState',{sessionId:'fixture'});
    assert.equal(socket.sent[0].payload.args.request.activate,false);
    const cancelled=mux.next(history);mux.cancel(history);await assert.rejects(cancelled,/cancelled/);
    socket.frame({type:'item',streamId:history,value:'late'});
    socket.frame({type:'item',streamId:state,value:{active:false}});
    assert.deepEqual(await mux.next(state),{active:false});mux.cancel(state);
    assert.deepEqual(mux.stats(),{opened:2,cancelSent:2});
  }finally{await mux.close();}
  assert.equal(socket.readyState,3);
});

test('WebSocket 未知流和远端失败不会泄漏正文，等待中的读取随物理断开结束',async()=>{
  const mux=await openMux(FixtureSocket,'http://127.0.0.1:1234','fixture'),socket=FixtureSocket.last;
  try{
    const id=mux.open('session/observeState',{});
    socket.frame({type:'error',streamId:id,error:{code:'fixture/denied',message:'private-value'}});
    await assert.rejects(mux.next(id),error=>error.code==='fixture/denied'&&!error.message.includes('private'));
    const pending=mux.next(id);
    socket.frame({type:'item',streamId:'unknown',value:'private-value'});
    await assert.rejects(pending,error=>/rejected/.test(error.message)&&!error.message.includes('private'));
    assert.equal(socket.readyState,3);
  }finally{await mux.close();}
});

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 真实 WebSocket 被动快照、准入、多路取消和物理重连',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshWebSocket({install,compression,turns}),w=report.gateway.websocket;
  assert.equal(report.status,'dsh-websocket-roundtrip-passed');assert.equal(report.transport,'http-websocket-loopback');assert.equal(report.events,6*turns+1);
  assert.equal(w.unauthenticatedStatus,401);assert.equal(w.invalidCookieStatus,401);assert.equal(w.foreignOriginStatus,403);
  assert.equal(w.snapshots,2);assert.equal(w.reconnectSnapshots,1);assert.equal(w.stateBaselines,2);assert.equal(w.projectionReadiness,1);
  assert.equal(w.cancelSent,5);assert.equal(w.physicalDisconnects,1);assert.equal(w.closed,true);assert.equal(report.gateway.serverClosed,true);
  assert.equal(report.webServerMounted,false);assert.equal(report.agentsCreated,0);assert.equal(report.liveSessionsCreated,0);assert.equal(report.llmProviders,0);assert.equal(report.nativeResume,'unverified');
});

native('WebSocket 完成后投影失败仍关闭本次进程，原候选可继续原生检查',async()=>
  withSyntheticDshCandidate({install,compression:'none',omitTurnReason:true},async options=>{
    await assert.rejects(checkDshWebSocket(options),error=>/未通过/.test(error.message)&&!error.message.includes('kind'));
    assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');
  }));
