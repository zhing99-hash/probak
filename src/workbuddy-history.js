import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {withWorkbuddyNativeCopy,runWorkbuddyWorker} from './workbuddy-native.js';
import {readHistoryEvidence} from './workbuddy-history-evidence.cjs';
import {createCodeVerifier} from './workbuddy-code-integrity.cjs';
const WORKER=fileURLToPath(new URL('./workbuddy-history-worker.cjs',import.meta.url));
export async function checkWorkbuddyHistory(prepared,options){
  return withWorkbuddyNativeCopy(prepared,options,context=>readWorkbuddyHistoryHome(context));
}
export async function readWorkbuddyHistoryHome({home,temporary,runtime,layout,index,result},{lookupByCwd=false}={}){
    let expected;try{expected=readHistoryEvidence(home,layout.logs,index);}catch{throw Error('WorkBuddy 完整读取只准入已验证的平面文本消息/标题；分支、压缩、工具、附件或未知字段仍仅归档');}
    const report=await runWorkbuddyWorker(runtime,WORKER,{install:runtime.root,home,lookupByCwd,logs:expected.sessions.map(({path,id,cwd})=>({path,id,cwd}))},temporary);
    for(const key of ['records','users','assistants','titles','historySha256'])if(report[key]!==expected[key])throw Error('WorkBuddy 官方完整历史数量或摘要与原日志不一致');
    if(report.sessions!==expected.sessions.length||report.activeAgents!==false||report.blockedOperations!==0||!Array.isArray(report.dependencies)||!report.dependencies.length||report.dependencies.length>1000)throw Error('WorkBuddy 官方历史读取范围或加载证据不一致');
    const verifier=createCodeVerifier(path.join(runtime.root,'resources','app.asar'),fs);let codeBytes=0;const names=new Set();
    for(const dependency of report.dependencies){
      if(typeof dependency?.path!=='string'||names.has(dependency.path))throw Error('WorkBuddy 代码复核清单不符');names.add(dependency.path);
      const found=verifier.verifyFile(path.join(verifier.root,...dependency.path.split('/')));
      if(found.path!==dependency.path||found.size!==dependency.size||found.sha256!==dependency.sha256)throw Error('WorkBuddy 外置代码与受测安装清单不一致');codeBytes+=found.size;
    }
    if(report.codeBytes!==codeBytes)throw Error('WorkBuddy 外置代码复核字节不符');
    return {status:'workbuddy-history-read-passed',runtimeVersion:runtime.version,reader:'installed-server-readSession',baseReading:result.status,
      sessions:report.sessions,records:report.records,userMessages:report.users,assistantMessages:report.assistants,titleRecords:report.titles,historySha256:report.historySha256,
      codeFilesVerified:report.dependencies.length,codeBytesVerified:codeBytes,activeAgents:false,blockedOperations:0,nativeResume:'unverified',cwdMapping:result.cwdMapping,
      ...(lookupByCwd?{projectSelection:'native-cwd'}:{}),limitations:['通过官方 readSession 与原日志逐条比较；未设置历史窗口，不接受截断、分支、压缩、工具或附件。',
        '外置 CJS/ESM 的实际加载源码及包清单按已门禁 ASAR 的摘要校验，结束后再次检查；不是软件签名认证。',
        '未初始化 WorkBuddy 数据库、激活 Agent、运行模型/工具或加载完整客户端；原候选及恢复项目不写入。',
        '仅有限文本历史读取，不代表原生续聊、路径转换、完整配置或完整助手状态多机同步；JavaScript 拒绝钩子不是操作系统沙箱。']};
}
