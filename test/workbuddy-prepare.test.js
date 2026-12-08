import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir,writeFile,readFile,access,symlink,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {withPrivateTemp} from '../src/temp.js';
import {verifyRestored} from '../src/restore.js';
import {stableFile} from '../src/file-io.js';
import {workbuddyProjectKey,mapWorkbuddyCwd,readWorkbuddyMappingIndex,mapWorkbuddyDatabase} from '../src/workbuddy-mapping.js';
import {planWorkbuddyPreparation,prepareWorkbuddyNative,checkWorkbuddyPrepared,resolveWorkbuddyTarget} from '../src/workbuddy-prepare.js';
import {inspectWorkbuddyInstall} from '../src/workbuddy-native.js';
import {withSyntheticWorkbuddyPreparation,proveWorkbuddyPreparation} from '../scripts/prove-workbuddy-prepare.js';
import {WORKBUDDY_FIXTURE_LOG,WORKBUDDY_FIXTURE_PASSWORD} from '../scripts/prove-workbuddy-roundtrip.js';
import {runProofProcess} from '../scripts/run-proof-process.js';
const CLI=fileURLToPath(new URL('../src/cli.js',import.meta.url)),MARKER='.awbackup-workbuddy-native.json';
const install=process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3';let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectWorkbuddyInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要 Windows 上受测固定构建的 WorkBuddy 5.12.3'},fn);

test('WorkBuddy cwd 仅映射源项目内路径，目录编码覆盖中文、长路径及冲突',()=>{
  assert.equal(mapWorkbuddyCwd('C:\\old\\project','F:\\restored\\project','C:\\old\\project\\sub'),path.join('F:\\restored\\project','sub'));
  assert.equal(mapWorkbuddyCwd('\\\\offline-host\\share\\project','F:\\restored\\project','\\\\offline-host\\share\\project'),path.join('F:\\restored\\project'));
  for(const cwd of ['C:\\old\\project-other','D:\\other','relative','C:relative','\\rooted','\\\\?\\C:\\old\\project'])assert.throws(()=>mapWorkbuddyCwd('C:\\old\\project','F:\\restored\\project',cwd),/Windows|之外/);
  assert.equal(workbuddyProjectKey('C:\\one--two\\目录\\'),'C-one-two-目录');
  assert.equal(workbuddyProjectKey('C:\\a-b'),workbuddyProjectKey('C:\\a\\b'));
  const first=workbuddyProjectKey('C:\\'+('中'.repeat(120))+'a'),second=workbuddyProjectKey('C:\\'+('中'.repeat(120))+'b');
  assert.ok(Buffer.byteLength(first)<=188);assert.notEqual(first,second);assert.match(first,/-[a-z0-9]+$/);
});

test('WorkBuddy 索引事务只更改 cwd/path，额外表、触发器和映射冲突拒绝',async()=>withPrivateTemp(async temporary=>{
  const file=path.join(temporary,'index.db'),db=new DatabaseSync(file);
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT,user_id TEXT,note TEXT); CREATE TABLE workspaces(path TEXT PRIMARY KEY,last_opened_at INTEGER); CREATE TABLE extra(data TEXT)');
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('id','C:\\old\\project','same-account','Literal C:\\old\\project');db.prepare('INSERT INTO workspaces VALUES (?,?)').run('C:\\old\\project',2);db.close();
  const model=readWorkbuddyMappingIndex(file),result=mapWorkbuddyDatabase(file,model,new Map([['C:\\old\\project','F:\\new\\project']]));assert.equal(result.fields,2);
  const after=readWorkbuddyMappingIndex(file);assert.equal(after.schemaSha256,model.schemaSha256);assert.equal(after.sessions[0].user_id,'same-account');assert.equal(after.sessions[0].note,'Literal C:\\old\\project');assert.equal(after.workspaces[0].last_opened_at,2);
  const writer=new DatabaseSync(file);writer.exec("INSERT INTO extra VALUES ('must remain')");writer.close();await assert.rejects(async()=>readWorkbuddyMappingIndex(file),/额外表/);
  const clean=new DatabaseSync(file);clean.exec('DELETE FROM extra');clean.prepare('INSERT INTO workspaces VALUES (?,?)').run('F:\\other',3);clean.close();
  const collision=readWorkbuddyMappingIndex(file),before=await stableFile(file,{maxBytes:1024*1024});
  assert.throws(()=>mapWorkbuddyDatabase(file,collision,new Map(collision.workspaces.map(row=>[row.path,'X:\\same']))),/事务/);assert.deepEqual(await stableFile(file,{maxBytes:1024*1024}),before);
  const trigger=new DatabaseSync(file);trigger.exec("CREATE TRIGGER forbidden AFTER UPDATE ON sessions BEGIN UPDATE sessions SET note='changed'; END");trigger.close();assert.throws(()=>readWorkbuddyMappingIndex(file),/触发器/);
}));

test('WorkBuddy 新候选边界拒绝恢复/源/安装重叠和目录连接',{skip:process.platform!=='win32'},async()=>withPrivateTemp(async temporary=>{
  const restored=path.join(temporary,'restored'),source=path.join(temporary,'source'),binary=path.join(temporary,'install');for(const dir of [restored,source,binary])await mkdir(dir);
  const snapshot={datasets:[{source},{source:'\\\\offline-host\\share\\old'}]};
  for(const target of [path.join(restored,'new'),path.join(source,'new'),path.join(binary,'new')])await assert.rejects(resolveWorkbuddyTarget(snapshot,restored,target,binary),/之外/);
  const target=path.join(temporary,'new');assert.equal(await resolveWorkbuddyTarget(snapshot,restored,target,binary),target);await assert.rejects(access(target));
  const alias=path.join(temporary,'alias');await symlink(temporary,alias,'junction');await assert.rejects(resolveWorkbuddyTarget(snapshot,restored,path.join(alias,'other'),binary),/链接/);
}));

test('WorkBuddy 执行要求预览/停止写入，未完成候选不会被接管',async()=>withPrivateTemp(async temporary=>{
  assert.throws(()=>prepareWorkbuddyNative({},{}),/预览/);assert.throws(()=>prepareWorkbuddyNative({},{apply:true,expectedPlan:'0'.repeat(64)}),/quiescent/);
  if(process.platform==='win32'){
    const home=path.join(temporary,'incomplete');await mkdir(home);const marker={format:'workbuddy-native-v1',status:'incomplete'};await writeFile(path.join(home,MARKER),JSON.stringify(marker));
    await assert.rejects(checkWorkbuddyPrepared({home,install:'unused'}),/未完成/);assert.deepEqual(JSON.parse(await readFile(path.join(home,MARKER),'utf8')),marker);
  }
  const child=await runProofProcess(CLI,['workbuddy-prepare','--package','unused','--restored','unused','--target','unused','--workbuddy-install','unused','--expected-plan','0'.repeat(64)]);
  assert.notEqual(child.status,0);assert.match(child.stderr,/--quiescent/);
}));

native('WorkBuddy 真实 CLI 预览绑定、创建、无密码按 cwd 检查，正文与原恢复数据保持',async()=>withSyntheticWorkbuddyPreparation({install},async options=>{
  const args=['--package',options.output,'--restored',options.restored,'--target',options.target,'--workbuddy-install',install,'--password-stdin'];
  const execute=(command,extra=[])=>runProofProcess(CLI,[command,...args,...extra],{input:WORKBUDDY_FIXTURE_PASSWORD+'\n'});
  const preview=await execute('workbuddy-prepare-plan');assert.equal(preview.status,0,preview.stderr);const plan=JSON.parse(preview.stdout);assert.match(plan.planToken,/^[0-9a-f]{64}$/);assert.equal(plan.mappedFields,3);await assert.rejects(access(options.target));
  const other=path.join(path.dirname(options.target),'changed-target');await assert.rejects(prepareWorkbuddyNative(options.prepared,{...options,target:other,apply:true,quiescent:true,expectedPlan:plan.planToken}),/预览标识/);await assert.rejects(access(other));await assert.rejects(access(options.target));
  const applied=await execute('workbuddy-prepare',['--expected-plan',plan.planToken,'--apply','--quiescent']);assert.equal(applied.status,0,applied.stderr);const result=JSON.parse(applied.stdout);assert.equal(result.status,'workbuddy-native-prepared');assert.equal(result.planToken,plan.planToken);
  const check=await runProofProcess(CLI,['workbuddy-prepared-check','--home',options.target,'--workbuddy-install',install]);assert.equal(check.status,0,check.stderr);const reading=JSON.parse(check.stdout);assert.equal(reading.status,'workbuddy-prepared-read-passed');assert.equal(reading.projectSelection,'native-cwd');assert.equal(reading.records,3);
  for(const text of [preview.stdout,applied.stdout,check.stdout])for(const value of ['fixture-account','synthetic-private',WORKBUDDY_FIXTURE_PASSWORD])assert.ok(!text.includes(value));
  const file=path.join(options.target,'projects',plan.projectKeys[0].target,'fixture-session.jsonl'),original=await readFile(file),rows=original.toString('utf8').trim().split('\n').map(row=>JSON.parse(row));assert.equal(rows[0].content[0].text,'Literal old path stays: '+options.fixture.project);assert.equal(rows[0].cwd,plan.project);
  const db=new DatabaseSync(path.join(options.target,'workbuddy.db'),{readOnly:true});try{assert.equal(db.prepare('SELECT user_id FROM sessions').get().user_id,'fixture-account');}finally{db.close();}
  assert.equal(await readFile(path.join(options.target,'workspace','fixture-output','产物.txt'),'utf8'),'synthetic generated project output');
  await assert.rejects(prepareWorkbuddyNative(options.prepared,{...options,apply:true,quiescent:true,expectedPlan:plan.planToken}),/已存在/);
  await writeFile(file,Buffer.concat([original,Buffer.from('\n')]));await assert.rejects(checkWorkbuddyPrepared({home:options.target,install}),/文件变化/);await writeFile(file,original);
  const extra=path.join(options.target,'workspace','extra.txt');await writeFile(extra,'extra');await assert.rejects(checkWorkbuddyPrepared({home:options.target,install}),/额外文件/);await rm(extra);
  await verifyRestored(options.prepared.snapshot,options.restored);
}));

native('WorkBuddy 长中文子目录映射由官方默认 cwd 查找回读，旧机器路径不可用',async()=>{
  const report=await proveWorkbuddyPreparation({install,subdirectory:'长目录'.repeat(25)});assert.equal(report.status,'workbuddy-preparation-roundtrip-passed');assert.equal(report.mappings,2);assert.equal(report.mappedFields,4);assert.equal(report.projectSelection,'native-cwd');assert.equal(report.literalPreserved,true);assert.equal(report.sourceProjectUnavailable,true);
});

native('WorkBuddy 非空额外表、额外项目、源外 cwd 和编码碰撞不发布候选',async()=>{
  for(const mode of ['table','extra','outside','collision'])await withSyntheticWorkbuddyPreparation({install,mutate:async fixture=>{
    if(mode==='extra'){await mkdir(path.join(fixture.home,'projects','unrelated'));return;}
    const db=new DatabaseSync(fixture.database);try{
      if(mode==='table'){db.exec("INSERT INTO automations VALUES ('id','private payload','active')");return;}
      const file=path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/')),rows=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      if(mode==='outside'){rows[0].cwd='C:\\not-selected';db.prepare('UPDATE sessions SET cwd=?').run(rows[0].cwd);}else{
        const first=path.join(fixture.project,'a-b'),second=path.join(fixture.project,'a','b');await mkdir(first,{recursive:true});await mkdir(second,{recursive:true});rows[0].cwd=first;db.prepare('UPDATE sessions SET cwd=?').run(first);
        const next=rows.map(row=>row.cwd?{...row,cwd:second}:row);await mkdir(path.join(fixture.home,'projects','other-project'));await writeFile(path.join(fixture.home,'projects','other-project','other-session.jsonl'),next.map(row=>JSON.stringify(row)).join('\n')+'\n');
        db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)').run('other-session',second,'fixture-account','title',1,2);
      }
      await writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    }finally{db.close();}
  }},async options=>{
    await assert.rejects(planWorkbuddyPreparation(options.prepared,options),mode==='table'?/额外表/:mode==='extra'?/额外项目/:mode==='outside'?/之外/:/冲突/);await assert.rejects(access(options.target));await verifyRestored(options.prepared.snapshot,options.restored);
  });
});
