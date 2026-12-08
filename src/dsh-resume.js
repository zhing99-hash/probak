import path from 'node:path';
import {mkdir,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {withDshPreparedCopy} from './dsh-prepare.js';
import {runDshWorker} from './dsh-native.js';
import {stableFile} from './file-io.js';
import {isInside,validateRelative} from './policy.js';
import {REJECTIONS} from './dsh-resume-evidence.cjs';
import {MAX_INPUT,MAX_OUTPUT,projectPath,readProjectText,artifactText} from './dsh-project-files.cjs';
import {repackProjectProbe} from './dsh-project-roundtrip.js';

const PREPARE=fileURLToPath(new URL('./dsh-prepare-worker.cjs',import.meta.url));
const WORKER=fileURLToPath(new URL('./dsh-resume-worker.cjs',import.meta.url));
const PROJECT_WORKER=fileURLToPath(new URL('./dsh-project-worker.cjs',import.meta.url));
function runProbe(options,projectProbe){
  return withDshPreparedCopy(options,async({runtime,temporary,copy,entries,plan,reading,request,root})=>{
    if(reading.sessions!==1)throw new Error('本地模拟续聊暂只支持单会话候选');
    const project=path.join(temporary,'offline-project'),home=path.join(temporary,'offline-dsh');
    await mkdir(project);
    for(const mapping of plan.mappings){
      const relative=path.relative(plan.project,mapping.target);if(relative)validateRelative(relative.split(path.sep).join('/'));
      const destination=path.join(project,relative);if(!isInside(project,destination))throw new Error('模拟项目映射越界');await mkdir(destination,{recursive:true});
    }
    const nonce=randomBytes(16).toString('hex');let selected,sourceText,projectInput,projectOutput;
    if(projectProbe){
      selected=await projectPath(plan.project,options.projectFile);projectInput=selected.relative;
      sourceText=await readProjectText(plan.project,projectInput,MAX_INPUT);
      projectOutput='awb-probe-output-'+nonce+'.txt';
      const destination=path.join(project,...projectInput.split('/'));await mkdir(path.dirname(destination),{recursive:true});
      if((await stableFile(selected.file,{destination,maxBytes:MAX_INPUT,rejectSqlite:true})).sha256!==sourceText.sha256)throw new Error('项目探针复制期间源文件发生变化');
    }
    for(const entry of entries.filter(row=>row.kind==='file'&&row.path.startsWith('attachments/'))){
      const destination=path.join(home,...entry.path.split('/'));await mkdir(path.dirname(destination),{recursive:true});
      if((await stableFile(path.join(copy,...entry.path.split('/')),{destination,maxBytes:entry.size})).sha256!==entry.sha256)throw new Error('模拟附件复制变化');
    }
    const mapped=await runDshWorker(runtime,PREPARE,{...request,outputHome:home,projectTarget:project},temporary);
    if(!mapped.contentPreserved||mapped.report.sessions!==1||mapped.report.events!==reading.events)throw new Error('模拟目录准备证据不足');
    const relativeFiles=async()=>{const names=await readdir(project,{recursive:true,withFileTypes:true});
      if(names.some(entry=>entry.isSymbolicLink()||!(entry.isDirectory()||projectProbe&&entry.isFile())))throw new Error('模拟项目出现额外文件或链接');
      return names.map(entry=>path.relative(project,path.join(entry.parentPath,entry.name))).sort();};
    const directories=await relativeFiles(),phases=[];
    let expectedHistorySha256=mapped.report.historySha256,expectedEvents=mapped.report.events;
    let expectedProjectSha256=sourceText?.sha256;
    for(const phase of [1,2]){
      // Each call is a fresh native process; only the private persisted files bridge the two calls.
      const report=await runDshWorker(runtime,projectProbe?PROJECT_WORKER:WORKER,{...request,home,projectSource:project,phase,nonce,expectedHistorySha256,
        ...(projectProbe?{projectInput,projectOutput,expectedProjectSha256}:{})},temporary);
      if(report.status==='dsh-offline-resume-rejected'&&Object.hasOwn(REJECTIONS,report.reason))throw new Error(REJECTIONS[report.reason]);
      if(report.phase!==phase||report.modelCalls!==(projectProbe?3:1)||report.historicalMessagesMatched<2||!report.historyPrefixPreserved||!report.replyPersisted||
        report.historyBeforeSha256!==expectedHistorySha256||!/^[0-9a-f]{64}$/.test(report.historyAfterSha256)||report.toolsExecuted!==(projectProbe?2:0)||
        report.agentsCreated!==1||report.agentsDisposed!==1||report.liveAgents!==0||report.liveSessions!==0||
        report.eventsBefore!==expectedEvents||report.eventsAfter<=expectedEvents||report.eventsAfter>expectedEvents+1000||
        report.reading?.events!==report.eventsAfter||report.reading.historySha256!==report.historyAfterSha256)throw new Error('模拟续聊未返回完整历史或清理证据');
      if(projectProbe){
        const task=report.projectTask;
        if(!task||task.reads!==1||task.writes!==1||task.readSha256!==expectedProjectSha256||!/^[0-9a-f]{64}$/.test(task.sha256)||task.bytes>MAX_OUTPUT)throw new Error('项目任务缺少读写证据');
        expectedProjectSha256=task.sha256;
      }
      phases.push(report);expectedHistorySha256=report.historyAfterSha256;expectedEvents=report.eventsAfter;
    }
    for(const entry of entries.filter(row=>row.kind==='file')){
      if((await stableFile(path.join(copy,...entry.path.split('/')),{maxBytes:entry.size})).sha256!==entry.sha256)throw new Error('模拟续聊改变了输入副本');
      if(entry.path.startsWith('attachments/')&&(await stableFile(path.join(home,...entry.path.split('/')),{maxBytes:entry.size})).sha256!==entry.sha256)throw new Error('模拟续聊改变了附件');
    }
    let roundtrip,artifact;
    if(projectProbe){
      const expectedNames=[...directories,projectOutput].sort();
      if(JSON.stringify(expectedNames)!==JSON.stringify(await relativeFiles()))throw new Error('项目任务生成了非预期文件');
      artifact=await readProjectText(project,projectOutput,MAX_OUTPUT);
      if(artifact.sha256!==expectedProjectSha256||artifact.text!==artifactText(2,artifactText(1,sourceText.text))||
        (await readProjectText(project,projectInput)).sha256!==sourceText.sha256)throw new Error('项目任务内容核对失败');
      roundtrip=await repackProjectProbe({runtime,temporary,project,home,input:projectInput,output:projectOutput,inputSha256:sourceText.sha256,
        artifact,reading:phases[1].reading});
      if((await readProjectText(plan.project,projectInput)).sha256!==sourceText.sha256)throw new Error('项目任务期间源文件发生变化');
    }else if(JSON.stringify(directories)!==JSON.stringify(await relativeFiles()))throw new Error('模拟项目目录发生变化');
    return {status:projectProbe?'dsh-offline-project-passed':'dsh-offline-resume-passed',home:root,runtimeVersion:runtime.version,runtimeCommit:runtime.commit,
      modelMode:'in-process-synthetic',offlineResume:'passed',nativeResume:'unverified',projectMode:projectProbe?'isolated-selected-text':'isolated-empty-directories',
      ...(projectProbe?{projectFile:projectInput,inputSha256:sourceText.sha256,artifact:{bytes:artifact.bytes,sha256:artifact.sha256},roundtrip}:{}),
      originalEvents:reading.events,phases,limitations:[projectProbe?'两个独立原生进程使用本地模拟模型和原生工具执行器；只注册固定临时路径的两个读写工具。':'只在工具临时副本运行两个独立原生进程，注册本地模拟模型和拒绝执行的空工具执行器。',
        projectProbe?'仅复制用户选定的普通 UTF-8 文本数据文件；新产物与会话再次加密备份、恢复和原生读取。':'临时项目仅重建已知工作目录，不复制或运行真实项目文件；未加载真实账号、技能、MCP 或完整配置。',
        projectProbe?'仅单会话、有受保护系统头、完整且无待处理输入的候选；未验证完整客户端、真实模型、通用项目工具、技能/MCP 或助手状态多机同步。':
          '仅单会话、有受保护系统头、完整且无待处理输入的候选；未验证完整客户端、真实模型续聊、工具任务或助手状态多机同步。']};
  });
}
export const checkDshResume=options=>runProbe(options,false);
export const checkDshProject=options=>runProbe(options,true);
