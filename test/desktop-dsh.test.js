import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {access} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {executeDesktopRequest as run} from '../src/desktop-service.js';
import {inspectDshInstall} from '../src/dsh-native.js';
import {withSyntheticDshCandidate} from '../scripts/prove-dsh-host.js';
import {FIXTURE_PASSWORD} from '../scripts/prove-dsh-roundtrip.js';
import {runProofProcess} from '../scripts/run-proof-process.js';

test('桌面 DSH 检查只接受固定类型，项目检查要求相对文件字段且无需包密码',async()=>{
  await assert.rejects(run({operation:'dsh-candidate-check',checkKind:'prompt'}),/支持的/);
  await assert.rejects(run({operation:'dsh-candidate-check',checkKind:'files'}),/候选目录/);
  await assert.rejects(run({operation:'dsh-candidate-check',checkKind:'project',home:'unused',dshInstall:'unused'}),/相对路径/);
});

test('桌面 DSH 创建在打开包前要求停止写入、审阅及有效预览标识',async()=>{
  const request={operation:'dsh-prepare',packageFile:'unused',password:FIXTURE_PASSWORD};
  await assert.rejects(run({...request,approved:true,previewToken:'0'.repeat(64)}),/停止/);
  await assert.rejects(run({...request,quiescent:true,previewToken:'0'.repeat(64)}),/审阅/);
  await assert.rejects(run({...request,quiescent:true,approved:true}),/重新预览/);
  await assert.rejects(run({operation:'dsh-prepare-preview'}),/密码/);
});

const install=process.env.AWB_DSH_INSTALL||path.join(process.env.LOCALAPPDATA||'','Programs','DeepSeek Harness');let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectDshInstall(install);}
test('桌面 DSH 真实预览绑定、确认创建及无密码文件/客户端/续聊检查',{
  skip:runtime?false:'需要固定构建的 Windows DSH 0.2.2-rc.5'
},async()=>withSyntheticDshCandidate({install,compression:'zstd',withProtectedHead:true},async options=>{
  const target=path.join(path.dirname(options.home),'desktop候选'),changed=path.join(path.dirname(options.home),'changed候选');
  const request={operation:'dsh-prepare-preview',packageFile:options.packageFile,password:FIXTURE_PASSWORD,restored:options.restored,target,dshInstall:install};
  const preview=await run(request);assert.equal(preview.ok,true);assert.equal(preview.canApply,true);assert.match(preview.previewToken,/^[0-9a-f]{64}$/);
  assert.match(preview.summary,/路径映射/);assert.ok(!JSON.stringify(preview).includes(FIXTURE_PASSWORD));await assert.rejects(access(target));
  const apply={...request,operation:'dsh-prepare',previewToken:preview.previewToken,quiescent:true,approved:true};
  await assert.rejects(run({...apply,target:changed}),/重新预览/);await assert.rejects(access(changed));await assert.rejects(access(target));
  const created=await run(apply);assert.equal(created.result.status,'dsh-native-prepared');assert.match(created.summary,/已创建独立/);assert.equal(created.canApply,false);
  await assert.rejects(run(apply),/已存在/);
  const check={operation:'dsh-candidate-check',home:target,dshInstall:install};
  const worker=fileURLToPath(new URL('../src/desktop-worker.js',import.meta.url));
  const execution=await runProofProcess(worker,[],{timeout:60000,input:JSON.stringify({...check,checkKind:'files'})});
  assert.equal(execution.status,0);const files=JSON.parse(execution.stdout);assert.equal(files.result.status,'dsh-prepared-read-passed');assert.match(files.summary,/一致性检查通过/);
  const client=await run({...check,checkKind:'client'});assert.equal(client.result.status,'dsh-client-read-passed');assert.match(client.summary,/读取兼容性检查通过/);
  const resume=await run({...check,checkKind:'resume'});assert.equal(resume.result.status,'dsh-offline-resume-passed');assert.equal(resume.result.phases.length,2);assert.match(resume.summary,/本地模拟续聊检查通过/);
  for(const response of [created,files,client,resume])assert.ok(!JSON.stringify(response).includes(FIXTURE_PASSWORD));
}));
