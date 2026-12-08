import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, mkdir, writeFile, readFile, lstat, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { zstdDecompressSync, zstdCompressSync } from 'node:zlib';
import { mapDshSession } from '../src/dsh-mapping.js';
import { planDshPreparation, prepareDshNative, checkDshPrepared, resolveDshPreparationTarget } from '../src/dsh-prepare.js';
import { inspectDshInstall, runDshWorker } from '../src/dsh-native.js';
import { withPrivateTemp } from '../src/temp.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { DSH_FIXTURE_WORKER, FIXTURE_PASSWORD } from '../scripts/prove-dsh-roundtrip.js';
import { runProofProcess } from '../scripts/run-proof-process.js';

const source = path.resolve('fixture-source'), destination = path.resolve('fixture-restored','project');
const header = {version:4,id:'synthetic',createdAt:1,cwd:path.join(source,'child'),isSeeded:false,delegationDepth:0};
const rows = [{type:'working-directory/change',seq:0,time:2,data:{cwd:source}},
  {type:'user/message',seq:1,time:3,data:{text:'keep literal '+source,arguments:{cwd:source}}}];

test('仅映射头部与目录变更 cwd，保留正文、工具参数和原始对象', () => {
  const before = structuredClone({header,rows}), result = mapDshSession(header,rows,source,destination);
  assert.equal(result.header.cwd,path.join(destination,'child')); assert.equal(result.events[0].data.cwd,destination);
  assert.deepEqual(result.events[1],rows[1]); assert.deepEqual({header,rows},before);
  assert.equal(result.mappedFields,2); assert.equal(result.mappings.length,2);
});

test('源外、相对 cwd、继承、额外头部与未来目录事件字段拒绝转换', () => {
  for (const changed of [{...header,cwd:path.resolve('outside')},{...header,cwd:'relative'},
    {...header,parentSession:'parent'},{...header,agentPreset:'external'},{...header,isSeeded:true}]) {
    assert.throws(()=>mapDshSession(changed,rows,source,destination));
  }
  assert.throws(()=>mapDshSession(header,[{...rows[0],data:{cwd:source,unknown:'future'}}],source,destination),/未知字段/);
  assert.throws(()=>mapDshSession(header,[{...rows[0],data:{cwd:path.resolve('outside')}}],source,destination),/范围外/);
  assert.throws(()=>mapDshSession(header,[{...rows[0],future:true}],source,destination),/未知事件/);
});

test('候选边界拒绝源、恢复、当前 home、安装目录与父连接别名，不覆盖已有目标', async () => withPrivateTemp(async temporary => {
  const restored=path.join(temporary,'restored'), project=path.join(temporary,'source-project'), current=path.join(temporary,'current'), install=path.join(temporary,'install');
  for (const root of [restored,project,current,install]) await mkdir(root);
  const snapshot={datasets:[{id:'project',source:project}]}, previous=process.env.DSH_HOME;
  process.env.DSH_HOME=current;
  try {
    assert.equal(await resolveDshPreparationTarget(snapshot,restored,path.join(temporary,'new'),install),path.join(temporary,'new'));
    for (const root of [restored,project,current,install]) await assert.rejects(resolveDshPreparationTarget(snapshot,restored,path.join(root,'new'),install),/之外/);
    const alias=path.join(temporary,'alias'); await symlink(restored,alias,process.platform==='win32'?'junction':'dir');
    await assert.rejects(resolveDshPreparationTarget(snapshot,restored,path.join(alias,'new'),install),/之外/);
    const existing=path.join(temporary,'existing'); await writeFile(existing,'preserve');
    await assert.rejects(resolveDshPreparationTarget(snapshot,restored,existing,install),/已存在/);
    assert.equal(await readFile(existing,'utf8'),'preserve');
  } finally { if(previous===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=previous; }
}));

test('缺少执行确认或计划标识、不完整候选均拒绝；CLI 在读取密码前检查 apply', async () => withPrivateTemp(async temporary => {
  assert.throws(()=>prepareDshNative({},{}),/先预览/);
  assert.throws(()=>prepareDshNative({},{apply:true,expectedPlan:'bad'}),/先预览/);
  const marker=path.join(temporary,'.awbackup-dsh-native.json'); await writeFile(marker,JSON.stringify({format:'deepseek-harness-native-v1',status:'incomplete'}));
  await assert.rejects(checkDshPrepared({home:temporary}),/未完成/);
  const cli=fileURLToPath(new URL('../src/cli.js',import.meta.url));
  const result=spawnSync(process.execPath,[cli,'dsh-prepare','--package','missing','--restored','missing','--target',path.join(temporary,'new'),
    '--dsh-install','missing','--expected-plan','0'.repeat(64)],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,1); assert.match(result.stderr,/--apply/);
  await assert.rejects(access(path.join(temporary,'new')));
}));

const install=process.env.AWB_DSH_INSTALL || path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');
let runtime;
if(process.platform==='win32') {
  let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}
  if(present)runtime=await inspectDshInstall(install);
}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
async function fixture(temporary,compression) {
  const project=path.join(temporary,'项目'),home=path.join(temporary,'source-dsh');
  const before=await runDshWorker(runtime,DSH_FIXTURE_WORKER,{install:runtime.root,home,project,compression,withCwdChanges:true},temporary);
  const folder=path.join(home,...before.sessionsPaths[0].split('/'));
  const historical=Buffer.from('historical opaque bytes\n');
  await writeFile(path.join(folder,compression==='zstd'?'session.v1.jsonl.zstd':'session.v1.jsonl'),compression==='zstd'?zstdCompressSync(historical):historical);
  return {project,home,before,folder};
}
async function backed(temporary,f,callback) {
  const output=path.join(temporary,'source.awbackup'),restored=path.join(temporary,'restored');
  await createStreamBackup({project:f.project,dshHome:f.home,dshVersion:runtime.version,output,quiescent:true},FIXTURE_PASSWORD);
  return withOpenedPackage(output,FIXTURE_PASSWORD,async prepared=>{
    await restoreSnapshot(prepared.snapshot,restored,{apply:true,writeEntry:prepared.writeEntry});
    await callback(prepared,restored,output);
    await verifyRestored(prepared.snapshot,restored);
  });
}

for(const compression of ['none','zstd'])native('DSH '+compression+' 预览绑定、独立目录准备、两处 cwd 映射与原生回读',async()=>withPrivateTemp(async temporary=>{
  const f=await fixture(temporary,compression);
  await backed(temporary,f,async(prepared,restored,output)=>{
    const target=path.join(temporary,'candidate'),options={restored,target,install};
    const cli=fileURLToPath(new URL('../src/cli.js',import.meta.url));
    const selection=['--package',output,'--restored',restored,'--target',target,'--dsh-install',install,'--password-stdin'];
    async function cliRequest(command,args,password=true) {
      const response=await runProofProcess(cli,[command,...args],{input:password?FIXTURE_PASSWORD+'\n':undefined,timeout:90000});
      assert.equal(response.status,0,response.stderr); assert.equal(response.timedOut,false);
      return JSON.parse(response.stdout);
    }
    const plan=compression==='none'?await cliRequest('dsh-prepare-plan',selection):await planDshPreparation(prepared,options);
    await assert.rejects(access(target)); assert.equal(plan.mappedFields,2); assert.equal(plan.mappings.length,2);
    assert.equal(plan.historicalLogsKeptInArchive,1); assert.equal(plan.events,7);
    if(compression==='none') {
      await assert.rejects(prepareDshNative(prepared,{...options,apply:true,expectedPlan:'0'.repeat(64)}),/重新预览/);
      await assert.rejects(access(target));
    }
    const result=compression==='none'?await cliRequest('dsh-prepare',[...selection,'--expected-plan',plan.planToken,'--apply']):
      await prepareDshNative(prepared,{...options,apply:true,expectedPlan:plan.planToken});
    assert.equal(result.status,'dsh-native-prepared'); assert.equal(result.planToken,plan.planToken);
    const report=compression==='none'?await cliRequest('dsh-prepared-check',['--home',target,'--dsh-install',install],false):await checkDshPrepared({home:target,install});
    assert.equal(report.status,'dsh-prepared-read-passed'); assert.equal(report.events,7); assert.equal(report.imageReferences,1);
    const state=JSON.parse(await readFile(path.join(target,'.awbackup-dsh-native.json'),'utf8'));
    const log=state.plan.entries.find(e=>e.kind==='file' && e.path.endsWith(compression==='zstd'?'session.v4.jsonl.zstd':'session.v4.jsonl'));
    const physical=await readFile(path.join(target,...log.path.split('/'))),lines=(compression==='zstd'?zstdDecompressSync(physical):physical).toString('utf8').trimEnd().split('\n').map(JSON.parse);
    assert.equal(lines[0].cwd,path.join(restored,'project'));
    assert.equal(lines.at(-1).data.cwd,path.join(restored,'project','子目录'));
    assert.ok(lines[1].data.content.some(part=>part.text==='Keep historical path literally: '+f.project));
    assert.ok(!state.plan.entries.some(e=>e.path.includes('session.v1.jsonl')));
    await assert.rejects(planDshPreparation(prepared,options),/已存在/);
    const actual=path.join(target,...log.path.split('/'));
    await writeFile(actual,Buffer.concat([physical,Buffer.from('changed')]));
    await assert.rejects(checkDshPrepared({home:target,install}),/已改变/);
    await writeFile(actual,physical);
    await writeFile(path.join(target,'unexpected.txt'),'keep');
    await assert.rejects(checkDshPrepared({home:target,install}),/未知文件/);
    assert.equal(await readFile(path.join(target,'unexpected.txt'),'utf8'),'keep');
  });
}));

native('源项目外的结构化 cwd 和未知物理头部不会创建候选目录',async()=>withPrivateTemp(async temporary=>{
  const f=await fixture(temporary,'none'),log=path.join(f.folder,'session.v4.jsonl');
  const original=await readFile(log,'utf8'),lines=original.trimEnd().split('\n').map(JSON.parse);
  lines.at(-1).data.cwd=path.join(temporary,'outside');
  await writeFile(log,lines.map(JSON.stringify).join('\n')+'\n');
  await backed(temporary,f,async(prepared,restored)=>{
    const target=path.join(temporary,'candidate');
    await assert.rejects(planDshPreparation(prepared,{restored,target,install}),/原生读取未通过/);
    await assert.rejects(access(target));
  });
  const physical=original.trimEnd().split('\n').map(JSON.parse);physical[0].futureUnknown='must not drop';
  await writeFile(log,physical.map(JSON.stringify).join('\n')+'\n');
  // A second independent container and package avoid overwriting the first proof.
  const base=path.join(temporary,'second');await mkdir(base);
  await backed(base,f,async(prepared,restored)=>{
    const target=path.join(base,'candidate');
    await assert.rejects(planDshPreparation(prepared,{restored,target,install}),/JSONL/);
    await assert.rejects(access(target));
  });
}));
