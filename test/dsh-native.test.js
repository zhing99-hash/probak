import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { withPrivateTemp } from '../src/temp.js';
import { inspectDshInstall, runDshWorker, checkDshNative } from '../src/dsh-native.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { createDshFixture } from '../scripts/dsh-fixture.js';
import { DSH_FIXTURE_WORKER, FIXTURE_PASSWORD, proveDshRoundtrip } from '../scripts/prove-dsh-roundtrip.js';

const install = process.env.AWB_DSH_INSTALL || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness');
let runtime;
if (process.platform === 'win32') {
  let present = false;
  try { await access(path.join(install,'resources','app.asar')); present = true; } catch {}
  if (present) runtime = await inspectDshInstall(install); // An installed but incompatible/corrupt build must fail, not silently skip.
}
const native = (name, fn) => test(name, { skip: runtime ? false : '需要 Windows 上固定构建的 DeepSeek Harness 0.2.2-rc.5' }, fn);
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('原生运行器剥离凭据、Node 注入和真实用户目录，超时终止自身进程', async () => withPrivateTemp(async temporary => {
  const script = path.join(temporary, 'inspect.cjs');
  await writeFile(script, "process.stdout.write(JSON.stringify({home:process.env.USERPROFILE,key:process.env.OPENAI_API_KEY,nodeOptions:process.env.NODE_OPTIONS,dsh:process.env.DSH_HOME}));");
  const previousKey = process.env.OPENAI_API_KEY, previousOptions = process.env.NODE_OPTIONS;
  process.env.OPENAI_API_KEY = 'synthetic-private-key'; process.env.NODE_OPTIONS = '--not-a-real-node-option';
  try {
    const report = await runDshWorker({ executable: process.execPath }, script, {}, temporary);
    assert.equal(report.key, undefined); assert.equal(report.nodeOptions, undefined);
    assert.equal(report.home, path.join(temporary, 'isolated-user')); assert.equal(report.dsh, report.home);
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousKey;
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousOptions;
  }
  const marker = path.join(temporary, 'pid');
  await writeFile(script, "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",String(process.pid));setInterval(()=>{},1000);");
  await assert.rejects(runDshWorker({ executable: process.execPath }, script, {}, temporary, { timeout: 1500 }), /超时/);
  const pid = Number(await readFile(marker, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
}));

test('原生检查拒绝仅历史代际、当前双编码和资源上限，保留归档能力', async () => withPrivateTemp(async temporary => {
  const f = await createDshFixture(temporary), output = path.join(temporary,'pack.awbackup');
  const { snapshot } = await createStreamBackup({ project:f.project,dshHome:f.home,dshVersion:'0.2.2-rc.5',output,quiescent:true }, FIXTURE_PASSWORD);
  await assert.rejects(checkDshNative({ snapshot }, {}), /恰有一个 v4/);
  const raw = structuredClone(snapshot), log = raw.entries.find(e => e.path.endsWith('session.v1.jsonl'));
  log.path = log.path.replace('session.v1.jsonl','session.v4.jsonl');
  const compressed = raw.entries.find(e => e.path.endsWith('session.v3.jsonl.zstd'));
  const single = structuredClone(raw);
  await assert.rejects(checkDshNative({ snapshot:single }, {}), /所有日志代际/);
  compressed.path = compressed.path.replace('session.v3.jsonl.zstd','session.v4.jsonl.zstd');
  await assert.rejects(checkDshNative({ snapshot:raw }, {}), /恰有一个 v4/);
  log.size = 129 * 1024 * 1024;
  await assert.rejects(checkDshNative({ snapshot:raw }, {}), /128 MiB/);
}));

test('安装门禁在执行代码前拒绝错误构建提交', { skip: process.platform !== 'win32' }, async () => withPrivateTemp(async temporary => {
  await mkdir(path.join(temporary,'resources')); await writeFile(path.join(temporary,'DeepSeek Harness.exe'), 'never execute this');
  const data = Buffer.from(JSON.stringify({name:'@deepseek-ai/dsh-desktop',version:'0.2.2-rc.5',dshBuildCommit:'0'.repeat(40),dshBuildDirty:false}));
  const index = Buffer.from(JSON.stringify({files:{'package.json':{size:data.length,offset:'0'}}}));
  const initial = Buffer.alloc(16); initial.writeUInt32LE(index.length+8,4); initial.writeUInt32LE(index.length,12);
  await writeFile(path.join(temporary,'resources','app.asar'),Buffer.concat([initial,index,data]));
  await assert.rejects(inspectDshInstall(temporary), /不匹配/);
}));

for (const compression of ['none','zstd']) native('DSH 同版原生 '+compression+' 历史消息和规范化附件加密往返一致', async () => {
  const report = await proveDshRoundtrip({ install, compression });
  assert.equal(report.status,'dsh-native-roundtrip-passed'); assert.equal(report.historyMatched,true);
  assert.equal(report.events,6); assert.equal(report.nativeResume,'unverified'); assert.equal(report.outsideSourceProject,0);
});

native('CLI 原生检查贯通，损坏尾部、继承、超限和丢失附件拒绝且不泄露对话', async () => withPrivateTemp(async temporary => {
  const project = path.join(temporary,'项目'), home = path.join(temporary,'source');
  const before = await runDshWorker(runtime, DSH_FIXTURE_WORKER, {install:runtime.root,home,project,compression:'none'},temporary);
  let index = 0;
  async function backupAndRestore(callback) {
    const output=path.join(temporary,++index+'.awbackup'), restored=path.join(temporary,'restored-'+index);
    await createStreamBackup({project,dshHome:home,dshVersion:runtime.version,output,quiescent:true},FIXTURE_PASSWORD);
    return withOpenedPackage(output,FIXTURE_PASSWORD,async prepared=>{
      await restoreSnapshot(prepared.snapshot,restored,{apply:true,writeEntry:prepared.writeEntry});
      await callback(prepared,restored,output);
      await verifyRestored(prepared.snapshot,restored);
    });
  }
  await backupAndRestore(async (prepared,restored,output)=>{
    const result=spawnSync(process.execPath,[CLI,'dsh-check','--package',output,'--restored',restored,'--dsh-install',install,'--password-stdin'],{
      input:FIXTURE_PASSWORD+'\n',encoding:'utf8',timeout:45000,windowsHide:true,maxBuffer:1024*1024});
    assert.equal(result.status,0,result.stderr); assert.equal(JSON.parse(result.stdout).historySha256,before.historySha256);
    assert.ok(!result.stdout.includes('native-fixture-private'));
    const projectFile=path.join(restored,'project','未提交产物.txt');
    await writeFile(projectFile,'unexpected edit');
    await assert.rejects(checkDshNative(prepared,{restored,install}), /内容校验/);
    await writeFile(projectFile,'synthetic project output\n');
  });
  const log=path.join(home,...before.sessionsPaths[0].split('/'),'session.v4.jsonl'), original=await readFile(log);
  await writeFile(log,Buffer.concat([original,Buffer.from(JSON.stringify({type:'unknown-native-fixture-private-event',seq:6,time:20,data:{}})+'\n')]));
  await backupAndRestore(async (prepared,restored)=>{
    await assert.rejects(checkDshNative(prepared,{restored,install}), error => /原生读取未通过/.test(error.message) && !error.message.includes('private-event'));
  });
  await writeFile(log,Buffer.concat([original,Buffer.from('{"type":"fixture-private-torn-tail"')]));
  await backupAndRestore(async (prepared,restored)=>{
    await assert.rejects(checkDshNative(prepared,{restored,install}), error => /完整、连续/.test(error.message) && !error.message.includes('private-torn-tail'));
  });
  const lines=original.toString('utf8').trimEnd().split('\n'), header=JSON.parse(lines[0]);
  lines[0]=JSON.stringify({...header,parentSession:'fixture-private-parent'});
  await writeFile(log,lines.join('\n')+'\n');
  await backupAndRestore(async (prepared,restored)=>{
    await assert.rejects(checkDshNative(prepared,{restored,install}), /原生读取未通过/);
  });
  await rm(log);
  await writeFile(log+'.zstd',zstdCompressSync(Buffer.alloc(17*1024*1024,32)));
  await backupAndRestore(async (prepared,restored)=>{
    await assert.rejects(checkDshNative(prepared,{restored,install}), /解压后超过原生检查上限/);
  });
  await rm(log+'.zstd');
  await writeFile(log,original);
  const attachments=path.join(home,'attachments','v1');
  for (const kind of ['files','file-objects']) {
    const target=path.resolve(attachments,kind); assert.equal(path.dirname(target),path.resolve(attachments));
    await rm(target,{recursive:true});
  }
  await backupAndRestore(async (prepared,restored)=>{
    await assert.rejects(checkDshNative(prepared,{restored,install}), /原生读取未通过/);
  });
  assert.ok(!(await readdir(temporary)).some(name=>name.endsWith('.partial')));
}));
