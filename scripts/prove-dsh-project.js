import {withSyntheticDshCandidate} from './prove-dsh-host.js';
import {runProofProcess} from './run-proof-process.js';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
export function proveDshProject(options){
  return withSyntheticDshCandidate({...options,withProtectedHead:true},async({home,install,fixture})=>{
    const result=await runProofProcess(fileURLToPath(new URL('../src/cli.js',import.meta.url)),[
      'dsh-project-check','--home',home,'--dsh-install',install,'--project-file','未提交产物.txt'],{timeout:180000});
    assert.equal(result.status,0,'DSH 隔离项目任务 CLI 未通过');
    const report=JSON.parse(result.stdout);assert.equal(report.status,'dsh-offline-project-passed');assert.equal(report.originalEvents,fixture.events);
    assert.equal(report.roundtrip.status,'project-and-session-roundtrip-passed');
    return {...report,compression:options.compression??'zstd',fixture:'原生会话与项目经备份恢复，模拟模型驱动原生文本工具，再备份恢复并原生回读'};
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  if(process.argv.length<3||process.argv.length>5){console.error('用法：node scripts/prove-dsh-project.js <可信 DSH 安装目录> [none|zstd] [1–30轮]');process.exitCode=1;}
  else proveDshProject({install:process.argv[2],compression:process.argv[3]??'zstd',turns:Number(process.argv[4]??1)})
    .then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('DSH 隔离项目任务证明未通过；未输出文件或会话内容。');process.exitCode=1;});
}
