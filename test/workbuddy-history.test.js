import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {mkdir,writeFile,readFile,access,symlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {withPrivateTemp} from '../src/temp.js';
import {verifyRestored} from '../src/restore.js';
import {checkWorkbuddyHistory} from '../src/workbuddy-history.js';
import {inspectWorkbuddyInstall} from '../src/workbuddy-native.js';
import {parseFlatHistory} from '../src/workbuddy-history-evidence.cjs';
import {createCodeVerifier} from '../src/workbuddy-code-integrity.cjs';
import {withSyntheticWorkbuddyRestored,WORKBUDDY_FIXTURE_LOG,WORKBUDDY_FIXTURE_PASSWORD} from '../scripts/prove-workbuddy-roundtrip.js';
import {proveWorkbuddyHistory} from '../scripts/prove-workbuddy-history.js';
import {runProofProcess} from '../scripts/run-proof-process.js';
const CLI=fileURLToPath(new URL('../src/cli.js',import.meta.url)),CODE=fileURLToPath(new URL('../src/workbuddy-code-integrity.cjs',import.meta.url));
const install=process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3';let runtime;
if(process.platform==='win32'){let present=false;try{await access(path.join(install,'resources','app.asar'));present=true;}catch{}if(present)runtime=await inspectWorkbuddyInstall(install);}
const native=(name,fn)=>test(name,{skip:runtime?false:'需要 Windows 上受测固定构建的 WorkBuddy 5.12.3'},fn);
const encode=rows=>Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n');

test('WorkBuddy 完整历史准入拒绝分支、工具、附件和未知字段，保留纯文本原值',()=>{
  const rows=[{type:'message',role:'user',cwd:'C:\\source',timestamp:1,content:[{type:'input_text',text:'中文\ntext'}]},
    {type:'message',role:'assistant',timestamp:2,content:'answer'},{type:'custom-title',timestamp:3,customTitle:'title'}];
  const parsed=parseFlatHistory(encode(rows),'C:\\source');assert.deepEqual(parsed.rows,rows);assert.equal(parsed.users,1);assert.equal(parsed.assistants,1);assert.equal(parsed.titles,1);
  for(const changed of [{...rows[0],parentId:'branch'},{...rows[0],type:'compaction'},{...rows[0],role:'tool'},
    {...rows[0],content:[{type:'input_image',image_url:'unused'}]},{...rows[0],future:'unknown'},{...rows[0],cwd:'C:\\outside'}])assert.throws(()=>parseFlatHistory(encode([changed,rows[1]]),'C:\\source'),/history-/);
  assert.throws(()=>parseFlatHistory(encode([{...rows[0],id:'same'},{...rows[1],id:'same'}]),'C:\\source'),/history-identity/);
  assert.throws(()=>parseFlatHistory(encode(rows).subarray(0,-1),'C:\\source'),/history-bytes/);
  assert.throws(()=>parseFlatHistory(Buffer.from([255,10]),'C:\\source'));
});

async function fakeInstall(base,mode){
  const archive=path.join(base,'fixture.asar'),root=archive+'.unpacked',marker=path.join(base,'executed');
  const files={
    'node_modules/probe/package.json':'{"type":"module"}',
    'node_modules/probe/entry.mjs':"import {value} from './nested.js'; import c from './value.cjs'; export default value+c;",
    'node_modules/probe/nested.js':"import {extra} from './deep.mjs'; export const value=extra;",
    'node_modules/probe/deep.mjs':'export const extra=2;',
    'node_modules/probe/value.cjs':'module.exports=3;'
  };
  if(mode==='external'){
    const outside=path.join(base,'outside.mjs');await writeFile(outside,'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+',"bad");');
    files['node_modules/probe/entry.mjs']='import '+JSON.stringify(pathToFileURL(outside).href)+'; export default 5;';
  }
  const index={files:{}};
  for(const [relative,source]of Object.entries(files)){
    const file=path.join(root,...relative.split('/'));await mkdir(path.dirname(file),{recursive:true});await writeFile(file,source);
    const parts=relative.split('/');let node=index;for(const part of parts.slice(0,-1))node=(node.files[part]??={files:{}});
    const content=Buffer.from(source);node.files[parts.at(-1)]={unpacked:true,size:content.length,integrity:{algorithm:'SHA256',hash:createHash('sha256').update(content).digest('hex')}};
  }
  const header=Buffer.from(JSON.stringify(index)),initial=Buffer.alloc(16);initial.writeUInt32LE(header.length+8,4);initial.writeUInt32LE(header.length,12);await writeFile(archive,Buffer.concat([initial,header]));
  if(mode==='tampered')await writeFile(path.join(root,'node_modules/probe/deep.mjs'),'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+',"bad");export const extra=2;');
  if(mode==='package')await writeFile(path.join(root,'node_modules/probe/package.json'),'{"type":"module","private":true}');
  const script=path.join(base,'proof.cjs');await writeFile(script,
    'const fs=require("node:fs"),Module=require("node:module"),{pathToFileURL}=require("node:url");const {createCodeVerifier,installCodeHooks}=require('+JSON.stringify(CODE)+');'+
    '(async()=>{const verifier=createCodeVerifier('+JSON.stringify(archive)+',fs),hooks=installCodeHooks(verifier,Module);try{const result=await import(pathToFileURL('+JSON.stringify(path.join(root,'node_modules/probe/entry.mjs'))+').href);const proof=verifier.verifyAll();process.stdout.write(JSON.stringify({value:result.default,files:proof.files.length}));}catch(error){process.stdout.write(JSON.stringify({error:error.message}));}finally{hooks.deregister();}})();');
  return {archive,root,marker,script};
}

test('代码摘要钩子同时覆盖 CJS、ESM 和嵌套 ESM，使用原始源码',async()=>withPrivateTemp(async temporary=>{
  const fixture=await fakeInstall(temporary,'valid'),child=await runProofProcess(fixture.script,[]);
  assert.equal(child.status,0,child.stderr);const report=JSON.parse(child.stdout);assert.equal(report.value,5);assert.equal(report.files,5);
}));

test('嵌套 ESM 或包清单篡改均在执行前拒绝，外部模块也不能执行',async()=>{
  for(const mode of ['tampered','package','external'])await withPrivateTemp(async temporary=>{
    const fixture=await fakeInstall(temporary,mode),child=await runProofProcess(fixture.script,[]);
    assert.equal(child.status,0,child.stderr);assert.match(JSON.parse(child.stdout).error,/code-/);await assert.rejects(access(fixture.marker));
  });
});

test('外置代码复核拒绝校验后的内容变化和目录连接',{skip:process.platform!=='win32'},async()=>withPrivateTemp(async temporary=>{
  const fixture=await fakeInstall(temporary,'valid'),file=path.join(fixture.root,'node_modules/probe/value.cjs'),verifier=createCodeVerifier(fixture.archive,fs);
  verifier.verifyFile(file);await writeFile(file,'module.exports=4;');assert.throws(()=>verifier.verifyAll(),/code-integrity/);
  // A catalog root reached through an observed directory link cannot be trusted.
  const linkedArchive=path.join(temporary,'linked.asar');await writeFile(linkedArchive,await readFile(fixture.archive));
  await symlink(fixture.root,linkedArchive+'.unpacked','junction');
  assert.throws(()=>createCodeVerifier(linkedArchive,fs).verifyFile(path.join(linkedArchive+'.unpacked','node_modules/probe/deep.mjs')),/code-link/);
}));

native('WorkBuddy 40 轮原生完整历史超出元数据采样范围，全部记录逐条一致',async()=>{
  const report=await proveWorkbuddyHistory({install,turns:40});assert.equal(report.status,'workbuddy-history-roundtrip-passed');assert.equal(report.records,81);
  assert.equal(report.userMessages,40);assert.equal(report.assistantMessages,40);assert.equal(report.titleRecords,1);assert.equal(report.historyMatched,true);
  assert.equal(report.sourceProjectUnavailable,true);
  assert.ok(report.codeFilesVerified>100);assert.ok(report.codeBytesVerified>25*1024*1024);assert.equal(report.activeAgents,false);assert.equal(report.blockedOperations,0);assert.equal(report.nativeResume,'unverified');
});

native('WorkBuddy 完整历史真实 CLI 保持索引、文件和原始文本，报告不含正文或账号',async()=>withSyntheticWorkbuddyRestored({install},async options=>{
  const direct=await checkWorkbuddyHistory(options.prepared,options);assert.equal(direct.records,3);assert.equal(direct.baseReading,'workbuddy-native-read-passed');
  const child=await runProofProcess(CLI,['workbuddy-history-check','--package',options.output,'--restored',options.restored,'--workbuddy-install',install,'--password-stdin'],{input:WORKBUDDY_FIXTURE_PASSWORD+'\n'});
  assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),direct);
  for(const value of ['synthetic-private','fixture-account',WORKBUDDY_FIXTURE_PASSWORD])assert.ok(!child.stdout.includes(value));
  await verifyRestored(options.prepared.snapshot,options.restored);
}));

native('未知历史依赖在完整读取前拒绝，原有归档和元数据检查范围不扩展',async()=>withSyntheticWorkbuddyRestored({install,mutate:async fixture=>{
  const file=path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/')),rows=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  rows[0].parentId='synthetic-private-parent';await writeFile(file,encode(rows));
}},async options=>{
  await assert.rejects(checkWorkbuddyHistory(options.prepared,options),/平面文本/);await verifyRestored(options.prepared.snapshot,options.restored);
}));
