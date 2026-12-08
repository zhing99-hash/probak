import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {access,mkdir,writeFile,readFile,symlink,unlink} from 'node:fs/promises';
import {withPrivateTemp} from '../src/temp.js';
import {MAX_INPUT,MAX_OUTPUT,hash,projectPath,readProjectText,artifactText,writeProjectArtifact} from '../src/dsh-project-files.cjs';
import {READ,WRITE,createProjectTask} from '../src/dsh-project-task.cjs';
import {inspectDshInstall} from '../src/dsh-native.js';
import {checkDshProject} from '../src/dsh-resume.js';
import {checkDshPrepared} from '../src/dsh-prepare.js';
import {proveDshProject} from '../scripts/prove-dsh-project.js';
import {withSyntheticDshCandidate} from '../scripts/prove-dsh-host.js';

test('项目文本路径拒绝越界、排除项、Git 内部及祖先链接',async()=>withPrivateTemp(async temp=>{
  const root=path.join(temp,'project'),outside=path.join(temp,'outside');await mkdir(root);await mkdir(outside);await writeFile(path.join(outside,'data.txt'),'synthetic-outside');
  for(const relative of ['../outside/data.txt','/outside','C:/outside','a:stream','.env','.git/config','node_modules/data.txt'])await assert.rejects(projectPath(root,relative));
  await symlink(outside,path.join(root,'link'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(readProjectText(root,'link/data.txt'),/链接/);
  assert.equal(await readFile(path.join(outside,'data.txt'),'utf8'),'synthetic-outside');
}));

test('项目文本保持 UTF-8/BOM/换行字节，拒绝超限与二进制输入',async()=>withPrivateTemp(async root=>{
  const bytes=Buffer.from('\ufeff中文\r\n');await writeFile(path.join(root,'data.txt'),bytes);
  const result=await readProjectText(root,'data.txt');assert.equal(result.text,'\ufeff中文\r\n');assert.equal(result.sha256,hash(bytes));assert.equal(result.bytes,bytes.length);
  for(const [name,data] of [['large.txt',Buffer.alloc(MAX_INPUT+1,97)],['invalid.txt',Buffer.from([0xc3,0x28])],['binary.txt',Buffer.from('a\0b')]]){
    await writeFile(path.join(root,name),data);await assert.rejects(readProjectText(root,name));assert.deepEqual(await readFile(path.join(root,name)),data);
  }
}));

test('项目产物只允许首次新建或按前序摘要更新，失败不覆盖已有数据',async()=>withPrivateTemp(async root=>{
  const first=artifactText(1,'original\n'),one=await writeProjectArtifact(root,'result.txt',first,1);
  await assert.rejects(writeProjectArtifact(root,'result.txt','bad',1),/已存在/);
  await assert.rejects(writeProjectArtifact(root,'result.txt','bad',2,'0'.repeat(64)),/发生变化/);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),first);
  const second=artifactText(2,first),two=await writeProjectArtifact(root,'result.txt',second,2,one.sha256);
  assert.equal(two.sha256,hash(Buffer.from(second)));assert.equal((await readProjectText(root,'result.txt',MAX_OUTPUT)).text,second);
}));

test('项目模型必须收到真实读写结果后才能继续，工具只写派生产物',async()=>withPrivateTemp(async root=>{
  const text='selected data\n',nonce='a'.repeat(32);await writeFile(path.join(root,'input.txt'),text);
  const counter={calls:0},task=createProjectTask({projectSource:root,projectInput:'input.txt',projectOutput:'result.txt',phase:1,nonce,expectedProjectSha256:hash(Buffer.from(text))},counter);
  assert.equal([...task.stream({messages:[]},1,'reply')].find(frame=>frame.type==='block-end').block.name,READ);
  assert.throws(()=>[...task.stream({messages:[]},2,'reply')],/not executed/);
  const signal=new AbortController().signal,value=await task.definitions[0].execute({},{signal});
  const readMessage={role:'tool',toolCallId:'awb-read-'+nonce+'-1',content:[{type:'text',text:JSON.stringify(value)}]};
  const call=[...task.stream({messages:[readMessage]},2,'reply')].find(frame=>frame.type==='block-end').block;
  assert.equal(call.name,WRITE);const written=await task.definitions[1].execute(JSON.parse(call.arguments),{signal});
  const writeMessage={role:'tool',toolCallId:'awb-write-'+nonce+'-1',content:[{type:'text',text:JSON.stringify(written)}]};
  assert.equal([...task.stream({messages:[readMessage,writeMessage]},3,'reply')].at(-1).reason.kind,'stop');
  assert.equal(counter.calls,2);assert.equal(task.evidence().writes,1);assert.equal(await readFile(path.join(root,'input.txt'),'utf8'),text);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),artifactText(1,text));
}));

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'},fn);
for(const compression of ['none','zstd'])native('DSH '+compression+' 原生项目工具两进程读写，产物与会话再次加密备份恢复',async()=>{
  const turns=compression==='none'?26:1,report=await proveDshProject({install,compression,turns});
  assert.equal(report.status,'dsh-offline-project-passed');assert.equal(report.projectMode,'isolated-selected-text');assert.equal(report.nativeResume,'unverified');
  assert.equal(report.originalEvents,6*turns+2);assert.equal(report.phases.length,2);
  for(const [index,phase] of report.phases.entries()){
    assert.equal(phase.modelCalls,3);assert.equal(phase.toolsExecuted,2);assert.equal(phase.projectTask.reads,1);assert.equal(phase.projectTask.writes,1);
    assert.equal(phase.historicalMessagesMatched,2*turns+4*index);assert.equal(phase.historyPrefixPreserved,true);assert.equal(phase.replyPersisted,true);
    assert.equal(phase.agentsCreated,1);assert.equal(phase.agentsDisposed,1);assert.equal(phase.liveAgents,0);assert.equal(phase.liveSessions,0);
  }
  assert.equal(report.phases[0].projectTask.readSha256,report.inputSha256);assert.equal(report.phases[1].projectTask.readSha256,report.phases[0].projectTask.sha256);
  assert.equal(report.roundtrip.status,'project-and-session-roundtrip-passed');assert.equal(report.roundtrip.nativeReadingStatus,'dsh-prepared-read-passed');
  assert.equal(report.roundtrip.inputSha256,report.inputSha256);assert.equal(report.roundtrip.artifactSha256,report.artifact.sha256);assert.equal(report.roundtrip.events,report.phases[1].eventsAfter);
});

native('项目文件超过限额时停止，原候选和源文件保持',async()=>withSyntheticDshCandidate({install,compression:'zstd',withProtectedHead:true},async options=>{
  const file=path.join(options.restored,'project','oversized-probe.txt'),data=Buffer.alloc(MAX_INPUT+1,97);await writeFile(file,data,{flag:'wx'});
  try{await assert.rejects(checkDshProject({...options,projectFile:'oversized-probe.txt'}),/上限/);assert.deepEqual(await readFile(file),data);assert.equal((await checkDshPrepared(options)).status,'dsh-prepared-read-passed');}
  finally{await unlink(file);}
}));
