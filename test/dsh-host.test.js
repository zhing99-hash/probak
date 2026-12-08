import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, writeFile, readFile } from 'node:fs/promises';
import { readHostHistory } from '../src/dsh-host-history.cjs';
import { checkDshHost } from '../src/dsh-host.js';
import { checkDshPrepared } from '../src/dsh-prepare.js';
import { inspectDshInstall } from '../src/dsh-native.js';
import { withPrivateTemp } from '../src/temp.js';
import { proveDshHost, withSyntheticDshCandidate } from '../scripts/prove-dsh-host.js';

const signal = new AbortController().signal, rows = Array.from({length:5},(_,seq)=>({type:'fixture',seq,time:seq,data:{text:'synthetic-private-'+seq}}));
test('Host 分页按固定游标读取全部历史，覆盖倒序分页和空日志',async()=>{
  const calls=[];
  const controller={events:async request=>{
    calls.push(request);
    const tail=request.beforeSeq===undefined;
    return {cursor:4,records:(tail?rows.slice(3):rows.slice(0,3)).map(event=>({type:'event',event})),hasMore:tail};
  }};
  const result=await readHostHistory(controller,'fixture',rows,signal);
  assert.deepEqual(result.events,rows);assert.equal(result.pages,2);
  assert.equal(calls[0].throughSeq,4);assert.equal(calls[1].beforeSeq,3);assert.equal(calls[1].throughSeq,4);
  const empty=await readHostHistory({events:async()=>({cursor:-1,records:[],hasMore:false})},'empty',[],signal);
  assert.deepEqual(empty.events,[]);
});

test('Host 分页拒绝游标移动、遗漏、重叠、正文变化和无进展，不回显内容',async()=>{
  const record=event=>({type:'event',event});
  for(const response of [
    {cursor:3,records:rows.map(record),hasMore:false},
    {cursor:4,records:rows.slice(1).map(record),hasMore:false},
    {cursor:4,records:[],hasMore:true},
    {cursor:4,records:[...rows.slice(0,4),{...rows[4],data:{text:'unexpected-private'}}].map(record),hasMore:false}
  ])await assert.rejects(readHostHistory({events:async()=>response},'fixture',rows,signal),error=>!error.message.includes('private'));
  let page=0;
  await assert.rejects(readHostHistory({events:async()=>({cursor:4,records:(page++?rows.slice(1,4):rows.slice(3)).map(record),hasMore:true})},'fixture',rows,signal),/changed/);
});

test('不完整候选在加载 Host 前拒绝',async()=>withPrivateTemp(async temporary=>{
  await writeFile(path.join(temporary,'.awbackup-dsh-native.json'),JSON.stringify({format:'deepseek-harness-native-v1',status:'incomplete'}));
  await assert.rejects(checkDshHost({home:temporary,install:'must-not-run'}),/未完成/);
}));

const install=process.env.AWB_DSH_INSTALL || path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');
let runtime;
if(process.platform==='win32'){
  let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}
  if(present)runtime=await inspectDshInstall(install);
}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 备份→恢复→候选→Host 冷读取，完整历史与目录投影保持',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshHost({install,compression,turns});
  assert.equal(report.historyMatched,true);assert.equal(report.events,6*turns+1);assert.equal(report.surfaceEvents,2*turns);
  assert.equal(report.agentsCreated,0);assert.equal(report.liveSessionsCreated,0);assert.equal(report.llmProviders,0);
  assert.equal(report.webServerMounted,false);assert.equal(report.searchIndexOpened,false);assert.equal(report.nativeResume,'unverified');
  if(turns===26)assert.ok(report.historyPages>1);
});

native('持久化可读但 turn 原因缺失时，Host 拒绝投影且候选保持；额外配置不执行',async()=>
  withSyntheticDshCandidate({install,compression:'none',omitTurnReason:true},async options=>{
    await checkDshPrepared(options);
    await assert.rejects(checkDshHost(options),error=>/未通过/.test(error.message)&&!error.message.includes('synthetic-private'));
    await checkDshPrepared(options);
    const extra=path.join(options.home,'profile-must-not-run.yml');await writeFile(extra,'synthetic-private-config');
    await assert.rejects(checkDshHost(options),/未知文件/);
    assert.equal(await readFile(extra,'utf8'),'synthetic-private-config');
  }));
