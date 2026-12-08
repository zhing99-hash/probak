import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {access,mkdir,writeFile,readFile,symlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {withPrivateTemp} from '../src/temp.js';
import {verifyRestored} from '../src/restore.js';
import {checkWorkbuddyNative,describeWorkbuddyFiles,inspectWorkbuddyInstall,runWorkbuddyWorker} from '../src/workbuddy-native.js';
import {withSyntheticWorkbuddyRestored,WORKBUDDY_FIXTURE_LOG,WORKBUDDY_FIXTURE_PASSWORD} from '../scripts/prove-workbuddy-roundtrip.js';
import {runProofProcess} from '../scripts/run-proof-process.js';

const install=process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3';let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectWorkbuddyInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要 Windows 上受测固定构建的 WorkBuddy 5.12.3'},fn);
const CLI=fileURLToPath(new URL('../src/cli.js',import.meta.url));

test('WorkBuddy 原生副本限制数据库、JSONL 数量/字节和重复标识',()=>{
  const entries=[{kind:'file',path:'workbuddy.db',size:4096},{kind:'file',path:'projects/p/id.jsonl',size:128}];
  assert.equal(describeWorkbuddyFiles(entries).logs.length,1);
  assert.throws(()=>describeWorkbuddyFiles(entries.slice(1)),/索引/);
  assert.throws(()=>describeWorkbuddyFiles([{...entries[0],size:33*1024*1024},entries[1]]),/32 MiB/);
  assert.throws(()=>describeWorkbuddyFiles([entries[0],{...entries[1],size:17*1024*1024}]),/16 MiB/);
  assert.throws(()=>describeWorkbuddyFiles([...entries,{...entries[1],path:'sessions/p/id.jsonl'}]),/标识重复/);
  assert.throws(()=>describeWorkbuddyFiles([entries[0],...Array.from({length:101},(_,i)=>({...entries[1],path:`projects/p/${i}.jsonl`}))]),/100 会话/);
  assert.throws(()=>describeWorkbuddyFiles([...entries,{kind:'file',path:'blobs/a',size:129*1024*1024}]),/128 MiB/);
});

test('WorkBuddy 安装门禁在执行前拒绝版本、构建字节及祖先链接',{skip:process.platform!=='win32'},async()=>withPrivateTemp(async temporary=>{
  const root=path.join(temporary,'install');await mkdir(path.join(root,'resources'),{recursive:true});await writeFile(path.join(root,'WorkBuddy-app.exe'),'never execute');
  async function manifest(version){
    const data=Buffer.from(JSON.stringify({name:'@genie/workbuddy-desktop',version}));
    const header=Buffer.from(JSON.stringify({files:{'package.json':{size:data.length,offset:'0'},main:{files:{'storage.js':{size:0,offset:'0'},'sqlite.js':{size:0,offset:'0'}}}}}));
    const initial=Buffer.alloc(16);initial.writeUInt32LE(header.length+8,4);initial.writeUInt32LE(header.length,12);
    await writeFile(path.join(root,'resources','app.asar'),Buffer.concat([initial,header,data]));
  }
  await manifest('5.12.4');await assert.rejects(inspectWorkbuddyInstall(root),/不匹配/);
  await manifest('5.12.3');await assert.rejects(inspectWorkbuddyInstall(root),/字节/);
  const alias=path.join(temporary,'alias');await symlink(root,alias,'junction');await assert.rejects(inspectWorkbuddyInstall(alias),/祖先包含链接/);
}));

test('WorkBuddy 原生运行器隔离账号变量和 Node 注入，超时终止自己的进程',async()=>withPrivateTemp(async temporary=>{
  const script=path.join(temporary,'env.cjs');await writeFile(script,"process.stdout.write(JSON.stringify({home:process.env.USERPROFILE,config:process.env.WORKBUDDY_CONFIG_DIR,key:process.env.OPENAI_API_KEY,options:process.env.NODE_OPTIONS,old:process.env.WORKBUDDY_TOKEN}));");
  const saved=Object.fromEntries(['OPENAI_API_KEY','NODE_OPTIONS','WORKBUDDY_TOKEN','WORKBUDDY_CONFIG_DIR'].map(name=>[name,process.env[name]]));
  Object.assign(process.env,{OPENAI_API_KEY:'synthetic-key',NODE_OPTIONS:'--invalid-injection',WORKBUDDY_TOKEN:'synthetic-token',WORKBUDDY_CONFIG_DIR:'unused-real-home'});
  try{
    const result=await runWorkbuddyWorker({executable:process.execPath},script,{},temporary);
    assert.equal(result.home,path.join(temporary,'isolated-user'));assert.equal(result.config,result.home);
    assert.equal(result.key,undefined);assert.equal(result.options,undefined);assert.equal(result.old,undefined);
  }finally{for(const [name,value] of Object.entries(saved))if(value===undefined)delete process.env[name];else process.env[name]=value;}
  const marker=path.join(temporary,'pid');await writeFile(script,'require("node:fs").writeFileSync('+JSON.stringify(marker)+',String(process.pid));setInterval(()=>{},1000);');
  await assert.rejects(runWorkbuddyWorker({executable:process.execPath},script,{},temporary,{timeout:1500}),/超时/);
  const pid=Number(await readFile(marker,'utf8'));assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
}));

native('WorkBuddy 真实 CLI 官方索引/会话元数据读取与加密恢复保持，不初始化索引',async()=>withSyntheticWorkbuddyRestored({install},async options=>{
  const direct=await checkWorkbuddyNative(options.prepared,options);
  assert.equal(direct.status,'workbuddy-native-read-passed');assert.equal(direct.sessions,1);assert.equal(direct.workspaces,1);assert.equal(direct.syntaxRecords,3);
  assert.equal(direct.nativeMetadataSha256,options.expectedMetadataSha256);assert.equal(direct.initialization,'not-run');assert.equal(direct.nativeResume,'unverified');assert.equal(direct.blockedOperations,0);
  const child=await runProofProcess(CLI,['workbuddy-check','--package',options.output,'--restored',options.restored,'--workbuddy-install',install,'--password-stdin'],{input:WORKBUDDY_FIXTURE_PASSWORD+'\n'});
  assert.equal(child.status,0,child.stderr);const cli=JSON.parse(child.stdout);assert.deepEqual(cli,direct);
  assert.ok(!child.stdout.includes('synthetic-private'));assert.ok(!child.stdout.includes('fixture-account'));assert.ok(!child.stdout.includes(WORKBUDDY_FIXTURE_PASSWORD));
  await verifyRestored(options.prepared.snapshot,options.restored);
  const marker=path.join(options.restored,'workbuddy','extra');await writeFile(marker,'change');
  await assert.rejects(checkWorkbuddyNative(options.prepared,options),/未纳入快照/);
}));

native('WorkBuddy 拒绝截断、坏 UTF-8 和未关联索引；失败后原恢复容器保持',async()=>{
  for(const mode of ['tail','utf8','index'])await withSyntheticWorkbuddyRestored({install,mutate:async fixture=>{
    const file=path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/'));
    if(mode==='tail')await writeFile(file,(await readFile(file)).subarray(0,-1));
    else if(mode==='utf8')await writeFile(file,Buffer.from([123,34,120,34,58,34,255,34,125,10]));
    else{const db=new DatabaseSync(fixture.database);try{db.exec("UPDATE sessions SET id='different-session'");}finally{db.close();}}
  }},async options=>{
    await assert.rejects(checkWorkbuddyNative(options.prepared,options),mode==='index'?/一一关联/:/JSONL/);
    await verifyRestored(options.prepared.snapshot,options.restored);
  });
});

native('WorkBuddy 原生元数据 cwd 不符时 CLI 失败且不泄露正文、账号或密码',async()=>withSyntheticWorkbuddyRestored({install,mutate:async fixture=>{
  const file=path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/'));
  await writeFile(file,(await readFile(file,'utf8')).replaceAll(JSON.stringify(fixture.project),JSON.stringify('C:\\synthetic-private-outside')));
}},async options=>{
  const child=await runProofProcess(CLI,['workbuddy-check','--package',options.output,'--restored',options.restored,'--workbuddy-install',install,'--password-stdin'],{input:WORKBUDDY_FIXTURE_PASSWORD+'\n'});
  assert.notEqual(child.status,0);assert.match(child.stderr,/WorkBuddy 原生读取未通过/);
  for(const secret of ['synthetic-private','fixture-account',WORKBUDDY_FIXTURE_PASSWORD])assert.ok(!(child.stdout+child.stderr).includes(secret));
  await verifyRestored(options.prepared.snapshot,options.restored);
}));
