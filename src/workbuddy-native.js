import path from 'node:path';
import {open,lstat,mkdir,readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {WORKBUDDY_VERSION,summarizeWorkbuddy} from './workbuddy.js';
import {readExact,stableFile} from './file-io.js';
import {verifyRestored} from './restore.js';
import {withPrivateTemp} from './temp.js';
import {jsonlLines} from './jsonl.js';
import {readIndex} from './workbuddy-native-evidence.cjs';

export const WORKBUDDY_BUILD=Object.freeze({archive:'8c2d0f605073d1c3bff211cb5df86cbbd257f0954f81ac6665f5c60f49c4301e',
  executable:'4596b1af23c30a8c86c9b1bd7175bc4653326f7fe5a48965a2baa37cc2883d9d'});
export const WORKBUDDY_NATIVE_LIMITS=Object.freeze({stage:128*1024*1024,database:32*1024*1024,log:16*1024*1024,logs:64*1024*1024,files:10000,sessions:100,records:100000});
const WORKER=fileURLToPath(new URL('./workbuddy-native-worker.cjs',import.meta.url));
async function unlinkedDirectory(directory){
  const resolved=path.resolve(directory);let current=path.parse(resolved).root;
  for(const part of resolved.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);const stat=await lstat(current);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('WorkBuddy 安装目录或祖先包含链接/类型不符');}
  return resolved;
}
export async function inspectWorkbuddyInstall(install){
  if(process.platform!=='win32'||typeof install!=='string'||!install.trim())throw Error('请使用 Windows 并显式指定可信 WorkBuddy 安装目录');
  const root=await unlinkedDirectory(install),executable=path.join(root,'WorkBuddy-app.exe'),archive=path.join(root,'resources','app.asar');
  await unlinkedDirectory(path.dirname(archive));
  for(const file of [executable,archive]){const stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('WorkBuddy 安装文件类型不符或包含链接');}
  const handle=await open(archive,'r');let info,modules;
  try{
    const stat=await handle.stat(),initial=await readExact(handle,16,0),headerBytes=initial.readUInt32LE(4),jsonBytes=initial.readUInt32LE(12);
    if(jsonBytes>16*1024*1024||jsonBytes>headerBytes-8||headerBytes+8>stat.size)throw Error('WorkBuddy 安装归档头无效');
    const header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readExact(handle,jsonBytes,16))),entry=header.files?.['package.json'];
    const offset=Number(entry?.offset),size=entry?.size;
    if(entry?.unpacked||entry?.link||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(size)||size<1||size>65536||8+headerBytes+offset+size>stat.size)throw Error('WorkBuddy 安装清单位置无效');
    info=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readExact(handle,size,8+headerBytes+offset)));
    modules=Object.entries(header.files?.main?.files||{}).filter(([name,item])=>/^[a-zA-Z0-9_.-]+\.(?:js|json)$/.test(name)&&!item.unpacked&&!item.link&&typeof item.offset==='string').map(([name])=>name);
    if(modules.length>5000||!['storage.js','sqlite.js'].every(name=>modules.includes(name)))throw Error('WorkBuddy 存储模块布局不受支持');
  }finally{await handle.close();}
  if(info.name!=='@genie/workbuddy-desktop'||info.version!==WORKBUDDY_VERSION)throw Error('WorkBuddy 原生读取仅准入固定 5.12.3 构建；当前安装不匹配');
  const files=[];
  for(const [file,expected] of [[executable,WORKBUDDY_BUILD.executable],[archive,WORKBUDDY_BUILD.archive]]){
    const value=await stableFile(file,{maxBytes:512*1024*1024});if(value.sha256!==expected)throw Error('WorkBuddy 安装字节与受测固定构建不匹配');files.push({path:file,...value});
  }
  return {root,executable,version:info.version,modules,files};
}
export async function runWorkbuddyWorker(runtime,script,request,temporary,{timeout=30000}={}){
  const home=path.join(temporary,'isolated-user');await mkdir(home,{recursive:true});
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(SystemRoot|WINDIR|COMSPEC)$/i.test(key)));
  Object.assign(env,{ELECTRON_RUN_AS_NODE:'1',USERPROFILE:home,HOME:home,APPDATA:home,LOCALAPPDATA:home,TEMP:temporary,TMP:temporary,
    WORKBUDDY_CONFIG_DIR:request.home||home,WORKBUDDY_USER_DATA_DIR:path.join(home,'app'),XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home});
  const input=JSON.stringify(request);if(Buffer.byteLength(input)>256*1024)throw Error('WorkBuddy 检查请求超出上限');
  return new Promise((resolve,reject)=>{
    const child=execFile(runtime.executable,['--max-old-space-size=256',script],{cwd:temporary,env,windowsHide:true,timeout,killSignal:'SIGKILL',maxBuffer:1024*1024,encoding:'utf8'},(error,stdout)=>{
      if(error)return reject(Error('WorkBuddy 原生读取未通过、超时或资源受限；未输出原生错误正文'));
      try{resolve(JSON.parse(stdout));}catch{reject(Error('WorkBuddy 原生读取返回无效报告'));}
    });child.stdin.on('error',()=>{});child.stdin.end(input);
  });
}
export function describeWorkbuddyFiles(entries){
  const limits=WORKBUDDY_NATIVE_LIMITS,files=entries.filter(e=>e.kind==='file'),database=files.find(e=>e.path==='workbuddy.db');
  if(entries.length>limits.files||files.reduce((n,e)=>n+e.size,0)>limits.stage)throw Error('WorkBuddy 原生副本超过 128 MiB 或 10000 条目检查上限');
  if(!database||database.size>limits.database)throw Error('WorkBuddy 索引超过 32 MiB 检查上限或缺失');
  const logs=files.filter(e=>/^(projects|sessions)\/.+\.jsonl$/i.test(e.path)).map(entry=>({entry,path:entry.path,id:path.posix.basename(entry.path,'.jsonl')}));
  if(!logs.length||logs.length>limits.sessions||logs.some(log=>log.entry.size>limits.log)||logs.reduce((n,log)=>n+log.entry.size,0)>limits.logs)throw Error('WorkBuddy JSONL 超过单个 16 MiB/总计 64 MiB/100 会话上限或缺失');
  if(new Set(logs.map(log=>log.id)).size!==logs.length)throw Error('WorkBuddy 会话文件标识重复，无法核对索引关联');
  return {files,logs,database};
}
async function checkLogs(home,logs){
  let records=0;
  try{for(const log of logs){let count=0;for await(const line of jsonlLines(createReadStream(path.join(home,...log.path.split('/'))))){
    if(!line.newline)throw Error('tail');const record=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line.bytes));
    if(!record||typeof record!=='object'||Array.isArray(record))throw Error('record');
    if(++records>WORKBUDDY_NATIVE_LIMITS.records)throw Error('limit');count++;
  }if(!count)throw Error('empty');}}catch{throw Error('WorkBuddy JSONL 损坏、截断、非 UTF-8、空记录或超过 100000 记录上限；未输出正文');}
  return records;
}
export async function verifyWorkbuddyCopy(home,entries){
  const expected=new Map(entries.map(e=>[e.path,e.kind]));
  async function visit(directory,prefix=''){for(const name of await readdir(directory)){
    const relative=prefix?prefix+'/'+name:name,stat=await lstat(path.join(directory,name));
    const kind=expected.get(relative);if(stat.isSymbolicLink()||!kind||(kind==='directory'?!stat.isDirectory():!stat.isFile()))throw Error('WorkBuddy 检查副本出现额外文件或类型变化');expected.delete(relative);
    if(stat.isDirectory())await visit(path.join(directory,name),relative);
  }}await visit(home);if(expected.size)throw Error('WorkBuddy 检查副本条目缺失');
  for(const entry of entries.filter(e=>e.kind==='file')){const value=await stableFile(path.join(home,...entry.path.split('/')),{maxBytes:entry.size});if(value.size!==entry.size||value.sha256!==entry.sha256)throw Error('WorkBuddy 原生读取改变了检查副本');}
}
export async function verifyWorkbuddyRuntime(runtime){for(const file of runtime.files){if((await stableFile(file.path,{maxBytes:file.size})).sha256!==file.sha256)throw Error('WorkBuddy 安装在检查期间变化');}}
export async function readWorkbuddyHome(runtime,home,entries,temporary){
  const layout=describeWorkbuddyFiles(entries),records=await checkLogs(home,layout.logs),db=new DatabaseSync(path.join(home,'workbuddy.db'),{readOnly:true,allowExtension:false,defensive:true,timeout:1000});
  let index;try{index=readIndex(db);}catch{throw Error('WorkBuddy 索引读取、行数或本地会话结构不满足有限检查准入；未输出原生诊断');}finally{db.close();}
  if(index.sessions!==layout.logs.length||layout.logs.some(log=>!index.ids.has(log.id)))throw Error('WorkBuddy 索引与已归档会话文件不是完整的一一关联；仅保留原样归档');
  const report=await runWorkbuddyWorker(runtime,WORKER,{install:runtime.root,home,modules:runtime.modules,logs:layout.logs.map(({path,id})=>({path,id}))},temporary);
  if(report.sessions!==index.sessions||report.workspaces!==index.workspaces||report.indexSha256!==index.indexSha256||report.jsonlFiles!==layout.logs.length||
    report.cwdMatchesIndex!==layout.logs.length||report.blockedOperations!==0||report.initialization!=='not-run'||!/^[0-9a-f]{64}$/.test(report.nativeMetadataSha256||''))throw Error('WorkBuddy 原生读取报告与预期不一致');
  return {layout,index,records,report};
}
export async function withWorkbuddyNativeCopy(prepared,{restored,install}={},callback){
  const {snapshot}=prepared;summarizeWorkbuddy(snapshot);
  const entries=snapshot.entries.filter(e=>e.dataset==='workbuddy'),layout=describeWorkbuddyFiles(entries);
  if(!restored)throw Error('请指定已完成的 WorkBuddy 恢复容器');
  await verifyRestored(snapshot,restored);const runtime=await inspectWorkbuddyInstall(install);
  return withPrivateTemp(async temporary=>{
    const home=path.join(temporary,'workbuddy-copy');await mkdir(home);
    for(const entry of entries){const destination=path.join(home,...entry.path.split('/'));
      if(entry.kind==='directory'){await mkdir(destination,{recursive:true});continue;}
      await mkdir(path.dirname(destination),{recursive:true});const value=await stableFile(path.join(restored,'workbuddy',...entry.path.split('/')),{destination,maxBytes:entry.size});
      if(value.size!==entry.size||value.sha256!==entry.sha256)throw Error('WorkBuddy 副本与已认证快照不一致');
    }
    try{
    const {index:expected,records,report}=await readWorkbuddyHome(runtime,home,entries,temporary);
    const result={status:'workbuddy-native-read-passed',runtimeVersion:runtime.version,reader:'installed-sqlite-and-jsonl-metadata',...report,syntaxRecords:records,
      cwdMapping:'未映射，仅比较原索引与会话元数据；没有访问旧机器路径',nativeResume:'unverified',
      limitations:['仅官方只读 SQLite 包装器、数据库预检及 JSONL 元数据提取；没有执行数据库初始化、迁移或修复。',
        '完整 JSONL 只检查语法和字节；官方元数据提取仅采样头部/尾部，不证明全部历史语义、附件闭包或原生续聊。',
        '仅限索引与本地 JSONL 一一关联的有限样本；不启用账号、自动化、模型、技能/MCP、插件或客户端。',
        '固定构建字节门禁不是签名认证；JavaScript 网络/进程拒绝钩子与环境隔离不是操作系统沙箱。']};
    return await callback({home,temporary,runtime,layout,index:expected,result});
    }finally{
      await verifyWorkbuddyCopy(home,entries);await verifyWorkbuddyRuntime(runtime);await verifyRestored(snapshot,restored);
    }
  });
}
export async function checkWorkbuddyNative(prepared,options){return withWorkbuddyNativeCopy(prepared,options,async({result})=>result);}
