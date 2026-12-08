import {withSyntheticDshCandidate} from './prove-dsh-host.js';
import {runProofProcess} from './run-proof-process.js';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
export function proveDshResume(options){
  return withSyntheticDshCandidate({...options,withProtectedHead:true},async({home,install,fixture})=>{
    const cli=fileURLToPath(new URL('../src/cli.js',import.meta.url));
    const result=await runProofProcess(cli,['dsh-resume-check','--home',home,'--dsh-install',install],{timeout:120000});
    assert.equal(result.status,0,'DSH 本地模拟续聊 CLI 未通过');
    const report=JSON.parse(result.stdout);assert.equal(report.status,'dsh-offline-resume-passed');assert.equal(report.originalEvents,fixture.events);
    return {...report,compression:options.compression??'zstd',fixture:'原生生成→加密备份→恢复→候选→临时映射→两个独立原生进程模拟续聊'};
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  if(process.argv.length<3||process.argv.length>5){console.error('用法：node scripts/prove-dsh-resume.js <可信 DSH 安装目录> [none|zstd] [1–30轮]');process.exitCode=1;}
  else proveDshResume({install:process.argv[2],compression:process.argv[3]??'zstd',turns:Number(process.argv[4]??1)})
    .then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('DSH 本地模拟续聊证明未通过；未输出原生响应或会话内容。');process.exitCode=1;});
}
