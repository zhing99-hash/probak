import path from 'node:path';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withPrivateTemp } from '../src/temp.js';
import { inspectDshInstall, runDshWorker } from '../src/dsh-native.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';
import { planDshPreparation, prepareDshNative } from '../src/dsh-prepare.js';
import { DSH_FIXTURE_WORKER, FIXTURE_PASSWORD } from './prove-dsh-roundtrip.js';
import { runProofProcess } from './run-proof-process.js';

export async function withSyntheticDshCandidate({ install, compression = 'zstd', turns = 1, omitTurnReason = false, withProtectedHead = false, pendingInput = false }, callback) {
  if (!['none','zstd'].includes(compression) || !Number.isSafeInteger(turns) || turns < 1 || turns > 30) throw new Error('合成证明仅支持 none/zstd 和 1–30 轮');
  const runtime = await inspectDshInstall(install);
  return withPrivateTemp(async temporary => {
    const project = path.join(temporary,'项目'), source = path.join(temporary,'source-dsh'), restored = path.join(temporary,'restored'), home = path.join(temporary,'candidate');
    const fixture = await runDshWorker(runtime,DSH_FIXTURE_WORKER,{install:runtime.root,home:source,project,compression,turns,omitTurnReason,withProtectedHead,pendingInput,withCwdChanges:true},temporary);
    const output = path.join(temporary,'source.awbackup');
    await createStreamBackup({project,dshHome:source,dshVersion:runtime.version,output,quiescent:true},FIXTURE_PASSWORD);
    return withOpenedPackage(output,FIXTURE_PASSWORD,async prepared => {
      await restoreSnapshot(prepared.snapshot,restored,{apply:true,writeEntry:prepared.writeEntry});
      const options = {restored,target:home,install:runtime.root}, plan = await planDshPreparation(prepared,options);
      await prepareDshNative(prepared,{...options,expectedPlan:plan.planToken,apply:true});
      const result = await callback({home,install:runtime.root,restored,project,fixture,prepared,packageFile:output});
      await verifyRestored(prepared.snapshot,restored);
      return result;
    });
  });
}

function proveCandidateRead(options,transport) {
  return withSyntheticDshCandidate(options,async ({home,install,fixture}) => {
    const cli = fileURLToPath(new URL('../src/cli.js',import.meta.url));
    const websocket=transport==='websocket',client=transport==='client';
    const execution = await runProofProcess(cli,[client?'dsh-client-check':websocket?'dsh-websocket-check':transport?'dsh-transport-check':'dsh-host-check','--home',home,'--dsh-install',install],{timeout:90000});
    assert.equal(execution.status,0,'Host CLI 证明未通过'); assert.equal(execution.timedOut,false);
    const report = JSON.parse(execution.stdout), state = JSON.parse(await readFile(path.join(home,'.awbackup-dsh-native.json'),'utf8'));
    assert.equal(report.status,client?'dsh-client-read-passed':websocket?'dsh-websocket-read-passed':transport?'dsh-transport-read-passed':'dsh-host-read-passed'); assert.equal(report.historySha256,state.plan.preparedHistorySha256);
    assert.equal(report.events,fixture.events); assert.equal(report.surfaceEvents,2*(options.turns ?? 1));
    assert.equal(report.projectedDirectories,1); assert.equal(report.agentsCreated,0); assert.equal(report.liveSessionsCreated,0);
    assert.equal(report.surfaceFileReferences,options.turns ?? 1); assert.equal(report.surfaceImageReferences,options.turns ?? 1);
    return {...report,status:client?'dsh-client-roundtrip-passed':websocket?'dsh-websocket-roundtrip-passed':transport?'dsh-transport-roundtrip-passed':'dsh-host-roundtrip-passed',historyMatched:true,compression:options.compression ?? 'zstd',
      fixture:'原生 API 生成合成会话，经备份/恢复/路径映射后调用真实 Host 服务；无真实账号和模型'};
  });
}
export function proveDshHost(options) { return proveCandidateRead(options,false); }
export function proveDshTransport(options) { return proveCandidateRead(options,true); }
export function proveDshWebSocket(options) { return proveCandidateRead(options,'websocket'); }
export function proveDshClient(options) { return proveCandidateRead(options,'client'); }

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length < 3 || process.argv.length > 5) { console.error('用法：node scripts/prove-dsh-host.js <可信 DSH 安装目录> [none|zstd] [1–30轮]'); process.exitCode=1; }
  else proveDshHost({install:process.argv[2],compression:process.argv[3] ?? 'zstd',turns:Number(process.argv[4] ?? 1)})
    .then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('DSH Host 合成往返证明未通过；未输出原生错误或会话内容。');process.exitCode=1;});
}
