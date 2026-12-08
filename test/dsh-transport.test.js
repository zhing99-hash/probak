import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access } from 'node:fs/promises';
import { createHttpController, parseReply } from '../src/dsh-http-client.cjs';
import { inspectDshInstall } from '../src/dsh-native.js';
import { checkDshTransport } from '../src/dsh-host.js';
import { checkDshPrepared } from '../src/dsh-prepare.js';
import { proveDshTransport, withSyntheticDshCandidate } from '../scripts/prove-dsh-host.js';

test('读取适配器限定本机地址和四个端点，序列化命名参数并传递取消信号',async()=>{
  let called=0;const signal=new AbortController().signal;
  for(const origin of ['http://0.0.0.0:1234','http://example.invalid:1234','https://127.0.0.1:1234','http://127.0.0.1:1234/path','http://user:pw@127.0.0.1:1234'])assert.throws(()=>createHttpController(origin,'fixture'));
  const client=createHttpController('http://127.0.0.1:1234','fixture-cookie',async(url,options)=>{
    called++;assert.equal(new URL(url).hostname,'127.0.0.1');assert.equal(options.signal,signal);assert.equal(options.redirect,'manual');
    const body=JSON.parse(options.body),method=body.method.split('/')[1];
    assert.equal(body.type,'client-request');assert.deepEqual(Object.keys(body.payload.args),[method==='list'?'_request':'request']);
    return new Response(JSON.stringify({type:'server-response',rpcId:body.rpcId,result:{ok:true,value:{fixture:true}}}));
  });
  for(const method of ['list','events','state','projections'])assert.deepEqual(await client.controller[method]({},signal),{fixture:true});
  await assert.rejects(client.call('prompt',{},signal),/not allowed/);assert.equal(called,4);assert.equal(client.stats().readRequests,4);
});

test('传输响应拒绝错误 ID、失败状态和非法 JSON，不回显服务端诊断',async()=>{
  assert.throws(()=>parseReply({type:'server-response',rpcId:'wrong',result:{ok:true,value:{}}},'expected'),/envelope/);
  assert.throws(()=>parseReply({type:'server-response',rpcId:'id',result:{ok:false,error:{code:'denied',message:'synthetic-private-value'}}},'id'),error=>error.code==='denied'&&!error.message.includes('private'));
  for(const response of [()=>new Response('synthetic-private-value',{status:401}),()=>new Response('not-json-private')]){
    const client=createHttpController('http://127.0.0.1:1234','fixture',async()=>response());
    await assert.rejects(client.controller.list({}),error=>!error.message.includes('private'));
  }
});

test('HTTP 响应超过 64 MiB 时停止读取并取消响应流',async()=>{
  let cancelled=false;
  const body=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(64*1024*1024+1));},cancel(){cancelled=true;}});
  const client=createHttpController('http://127.0.0.1:1234','fixture',async()=>new Response(body));
  await assert.rejects(client.controller.list({}),/limit/);assert.equal(cancelled,true);
});

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 真实本机 HTTP 准入、Gateway 授权及历史回读',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshTransport({install,compression,turns});
  assert.equal(report.status,'dsh-transport-roundtrip-passed');assert.equal(report.events,6*turns+1);assert.equal(report.transport,'http-loopback');
  assert.equal(report.gateway.authentication,'launch-token-cookie');assert.equal(report.gateway.unauthenticatedStatus,401);
  assert.equal(report.gateway.invalidCookieStatus,401);assert.equal(report.gateway.foreignOriginStatus,403);
  assert.equal(report.gateway.deniedReadCode,'remote-access/denied');assert.equal(report.gateway.deniedWriteCode,'remote-access/denied');
  assert.equal(report.gateway.disposedPeerCode,'gateway/peer-disposed');assert.equal(report.gateway.serverClosed,true);
  assert.equal(report.webServerMounted,false);assert.equal(report.agentsCreated,0);assert.equal(report.liveSessionsCreated,0);assert.equal(report.nativeResume,'unverified');
  if(turns===26){assert.ok(report.historyPages>1);assert.ok(report.gateway.readRequests>=5);}
});

native('HTTP 投影失败时不修复日志或改变候选，进程退出后仍能重新检查',async()=>
  withSyntheticDshCandidate({install,compression:'none',omitTurnReason:true},async options=>{
    await assert.rejects(checkDshTransport(options),error=>/未通过/.test(error.message)&&!error.message.includes('kind'));
    assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');
  }));
