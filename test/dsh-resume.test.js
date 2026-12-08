import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {access} from 'node:fs/promises';
import {PROVIDER,MODEL,assertResumeRequest,emptyToolExecutor} from '../src/dsh-resume-evidence.cjs';
import {inspectDshInstall} from '../src/dsh-native.js';
import {checkDshResume} from '../src/dsh-resume.js';
import {checkDshPrepared} from '../src/dsh-prepare.js';
import {proveDshResume} from '../scripts/prove-dsh-resume.js';
import {withSyntheticDshCandidate} from '../scripts/prove-dsh-host.js';

const prior=[{id:'old-user',role:'user',source:{kind:'user'},content:[{type:'text',text:'synthetic-private-history'}]},
  {id:'old-assistant',role:'assistant',source:{kind:'model',provider:'old',model:'old'},content:[{type:'text',text:'synthetic-private-reply'}]}];
const message={id:'new-user',role:'user',source:{kind:'user'},content:[{type:'text',text:'synthetic-new-input'}]};
const request=()=>({provider:PROVIDER,model:MODEL,sessionId:'fixture',messages:structuredClone([...prior,message])});

test('模拟模型核对完整用户/助手历史及新消息的身份、内容和顺序',()=>{
  const value=request();value.messages.unshift({id:'system',role:'system',content:[]});
  assert.equal(assertResumeRequest(value,prior,message,'fixture'),2);
  assert.deepEqual(value.messages.slice(1),[...prior,message]);
});

test('模拟续聊拒绝缺失、改写、重复、乱序、模型路由和工具变化且不回显正文',()=>{
  const variants=[];
  let value=request();value.messages.shift();variants.push(value);
  value=request();value.messages[0].content[0].text='changed';variants.push(value);
  value=request();value.messages.push(structuredClone(message));variants.push(value);
  value=request();value.messages=[value.messages[2],...value.messages.slice(0,2)];variants.push(value);
  value=request();value.provider='real-provider';variants.push(value);
  value=request();value.tools=[{name:'write-file'}];variants.push(value);
  for(const variant of variants)assert.throws(()=>assertResumeRequest(variant,prior,message,'fixture'),error=>!error.message.includes('synthetic-private'));
});

test('模拟续聊工具执行器只接受空定义，任何执行都会失败且可观察',async()=>{
  const counter={calls:0},executor=emptyToolExecutor(counter);
  assert.deepEqual(executor.describe([]),{schemas:[],knownNames:[]});assert.throws(()=>executor.describe([{name:'write-file'}]),/tools present/);
  assert.equal(counter.calls,0);await assert.rejects(executor.execute({calls:[]}),/refused/);assert.equal(counter.calls,1);
});

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 真实 Agent 两次独立进程模拟续聊并持久化回复',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshResume({install,compression,turns});
  assert.equal(report.status,'dsh-offline-resume-passed');assert.equal(report.offlineResume,'passed');assert.equal(report.nativeResume,'unverified');
  assert.equal(report.modelMode,'in-process-synthetic');assert.equal(report.projectMode,'isolated-empty-directories');assert.equal(report.originalEvents,6*turns+2);assert.equal(report.phases.length,2);
  for(const [index,phase] of report.phases.entries()){
    assert.equal(phase.phase,index+1);assert.equal(phase.modelCalls,1);assert.equal(phase.historicalMessagesMatched,2*turns+2*index);
    assert.equal(phase.replyPersisted,true);assert.equal(phase.historyPrefixPreserved,true);assert.ok(phase.eventsAfter>phase.eventsBefore);
    assert.equal(phase.toolsExecuted,0);assert.equal(phase.agentsCreated,1);assert.equal(phase.agentsDisposed,1);assert.equal(phase.liveAgents,0);assert.equal(phase.liveSessions,0);
    assert.equal(phase.reading.fileReferences,turns);assert.equal(phase.reading.imageReferences,turns);
  }
  assert.equal(report.phases[1].eventsBefore,report.phases[0].eventsAfter);assert.equal(report.phases[1].historyBeforeSha256,report.phases[0].historyAfterSha256);
});

native('没有受保护系统头的可读日志拒绝模拟续聊，原候选仍可读取',async()=>
  withSyntheticDshCandidate({install,compression:'none'},async options=>{
    await assert.rejects(checkDshResume(options),error=>/受保护系统头/.test(error.message));
    assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');
  }));

native('持久化待处理输入不被模拟消费，拒绝后原候选仍可读取',async()=>
  withSyntheticDshCandidate({install,compression:'zstd',withProtectedHead:true,pendingInput:true},async options=>{
    await assert.rejects(checkDshResume(options),error=>/待处理输入/.test(error.message)&&!error.message.includes('synthetic'));
    assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');
  }));
