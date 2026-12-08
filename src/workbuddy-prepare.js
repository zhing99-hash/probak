import path from 'node:path';
import {homedir} from 'node:os';
import {lstat,realpath,mkdir,readdir,open,rename} from 'node:fs/promises';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {withWorkbuddyNativeCopy,readWorkbuddyHome,inspectWorkbuddyInstall,verifyWorkbuddyCopy,verifyWorkbuddyRuntime,WORKBUDDY_NATIVE_LIMITS} from './workbuddy-native.js';
import {readWorkbuddyHistoryHome} from './workbuddy-history.js';
import {readWorkbuddyMappingIndex,mapWorkbuddyDatabase,mapWorkbuddyCwd,workbuddyProjectKey} from './workbuddy-mapping.js';
import {readHistoryEvidence} from './workbuddy-history-evidence.cjs';
import {digest} from './workbuddy-native-evidence.cjs';
import {WORKBUDDY_DIRECTORIES,WORKBUDDY_VERSION} from './workbuddy.js';
import {stableFile,readExact,writeAll} from './file-io.js';
import {validateRelative,isInside} from './policy.js';
import {ensureSpace} from './space.js';
import {withPrivateTemp} from './temp.js';
import {verifyRestored} from './restore.js';

const MARKER='.awbackup-workbuddy-native.json',MAX_STATE=16*1024*1024;
const local=value=>typeof value==='string'&&/^[a-z]:[\\/]/i.test(value);
async function absent(target){try{await lstat(target);}catch(error){if(error.code==='ENOENT')return;throw error;}throw Error('WorkBuddy 候选目标已存在；只允许全新独立目录');}
async function directory(value){
  if(!local(value))throw Error('WorkBuddy 候选与恢复项目仅支持本地盘符路径');
  const resolved=path.resolve(value);let current=path.parse(resolved).root;
  for(const part of resolved.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);const stat=await lstat(current);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('WorkBuddy 目录或祖先包含链接/类型不符');}
  return realpath(resolved);
}
export async function resolveWorkbuddyTarget(snapshot,restored,target,installRoot){
  if(!local(target)||!local(restored))throw Error('请指定本地恢复容器和全新 WorkBuddy 候选目录');
  const requested=path.resolve(target),parent=await directory(path.dirname(requested));validateRelative(path.basename(requested));
  const destination=path.join(parent,path.basename(requested)),roots=[await directory(restored),installRoot];
  for(const root of [path.join(homedir(),'.workbuddy'),process.env.WORKBUDDY_CONFIG_DIR].filter(value=>local(value))){
    roots.push(path.resolve(root));try{roots.push(await realpath(root));}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  // Archived roots are strings from another machine. Never probe or resolve them.
  roots.push(...snapshot.datasets.map(item=>item.source).filter(value=>path.win32.isAbsolute(value)));
  if(roots.some(root=>isInside(root,destination)||isInside(destination,root)))throw Error('WorkBuddy 候选须位于恢复、源数据、当前助手与安装目录之外');
  await absent(destination);return destination;
}
async function validateProject(project,mappings){
  if(await directory(project)!==project||!Array.isArray(mappings)||!mappings.length||mappings.length>1000)throw Error('WorkBuddy 候选项目或映射范围无效');
  for(const mapping of mappings){if(!local(mapping?.target)||!isInside(project,mapping.target)||await directory(mapping.target)!==mapping.target)throw Error('WorkBuddy 映射目录须在恢复项目内且存在，不能含链接');}
}
async function inventory(home,{marker=false}={}){
  const root=await directory(home),entries=[];let bytes=0;
  async function visit(folder,prefix=''){
    for(const name of (await readdir(folder)).sort()){
      if(!prefix&&marker&&name===MARKER)continue;const relative=prefix?prefix+'/'+name:name;validateRelative(relative);
      const file=path.join(folder,name),stat=await lstat(file),kind=stat.isDirectory()?'directory':'file';
      if(stat.isSymbolicLink()||!stat.isDirectory()&&!stat.isFile())throw Error('WorkBuddy 候选含链接或特殊文件');
      if(!prefix&&(name==='workbuddy.db'?kind!=='file':!WORKBUDDY_DIRECTORIES.has(name)||kind!=='directory'))throw Error('WorkBuddy 候选含配置或未知根条目');
      if(entries.length>=WORKBUDDY_NATIVE_LIMITS.files)throw Error('WorkBuddy 候选条目超过检查上限');
      if(kind==='directory'){entries.push({path:relative,kind});await visit(file,relative);}else{
        bytes+=stat.size;if(bytes>WORKBUDDY_NATIVE_LIMITS.stage)throw Error('WorkBuddy 候选超过 128 MiB');
        entries.push({path:relative,kind,...await stableFile(file,{maxBytes:WORKBUDDY_NATIVE_LIMITS.stage})});
      }
    }
  }await visit(root);entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);return entries;
}
async function writeNew(file,content){const output=await open(file,'wx',0o600);try{await writeAll(output,Buffer.from(content));await output.sync();}finally{await output.close();}}
async function readState(home){
  const file=path.join(home,MARKER),before=await lstat(file);if(!before.isFile()||before.isSymbolicLink()||before.size>MAX_STATE)throw Error('WorkBuddy 候选状态类型或大小无效');
  const input=await open(file,'r');try{const stat=await input.stat();if(stat.ino!==before.ino||stat.dev!==before.dev||stat.size!==before.size)throw Error('WorkBuddy 候选状态正在变化');
    const content=await readExact(input,stat.size,0),after=await input.stat();if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw Error('WorkBuddy 候选状态正在变化');
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(content));}catch{throw Error('WorkBuddy 候选状态无法解析或未完成');}
  }finally{await input.close();}
}
async function publish(home,entries,payload,token,reading){
  const target=payload.target,runId=randomUUID(),incomplete={format:'workbuddy-native-v1',status:'incomplete',runId};
  const complete={...incomplete,status:'complete',plan:payload,planToken:token,reading},serialized=JSON.stringify(complete,null,2);
  if(Buffer.byteLength(serialized)>MAX_STATE)throw Error('WorkBuddy 候选状态超过上限');
  await ensureSpace(path.dirname(target),entries.reduce((n,e)=>n+(e.size||0),0)+Buffer.byteLength(serialized));
  await mkdir(target,{mode:0o700});const owned=await lstat(target);
  try{
    await writeNew(path.join(target,MARKER),JSON.stringify(incomplete));
    for(const entry of entries){let current=target;for(const part of ['',...entry.path.split('/').slice(0,-1)]){
      current=path.join(current,part);const stat=await lstat(current);if(!stat.isDirectory()||stat.isSymbolicLink()||current===target&&(stat.ino!==owned.ino||stat.dev!==owned.dev))throw Error('WorkBuddy 候选目录被替换或包含链接');
    }
      const destination=path.join(target,...entry.path.split('/'));
      if(entry.kind==='directory')await mkdir(destination,{mode:0o700});else{const value=await stableFile(path.join(home,...entry.path.split('/')),{destination,maxBytes:entry.size});if(value.size!==entry.size||value.sha256!==entry.sha256)throw Error('WorkBuddy 候选发布时内容变化');}
    }
    if(digest(await inventory(target,{marker:true}))!==digest(entries)||digest(await readState(target))!==digest(incomplete))throw Error('WorkBuddy 候选发布后内容不一致');
    const temporary=path.join(target,'.awbackup-workbuddy-state-'+runId+'.tmp');await writeNew(temporary,serialized);await rename(temporary,path.join(target,MARKER));
  }catch(error){throw Error('WorkBuddy 候选未完成；保留现场，不覆盖原数据。原因：'+error.message);}
}
async function mappingModel(snapshot,home,project){
  const model=readWorkbuddyMappingIndex(path.join(home,'workbuddy.db')),source=snapshot.datasets.find(item=>item.id==='project')?.source;
  const values=[...new Set([...model.sessions.map(row=>row.cwd),...model.workspaces.map(row=>row.path)])];if(!values.length||values.length>1000)throw Error('WorkBuddy 路径映射超过检查上限');
  const mappings=[];for(const old of values){const candidate=mapWorkbuddyCwd(source,project,old),target=await directory(candidate);if(!isInside(project,target))throw Error('WorkBuddy 映射越出恢复项目');mappings.push({source:old,target});}
  await validateProject(project,mappings);return {model,source,mappings,map:new Map(mappings.map(item=>[item.source,item.target]))};
}
async function stagePreparation(prepared,options){
  if(!local(options.restored)||!local(options.target))throw Error('请指定本地恢复容器和全新 WorkBuddy 候选目录');
  await absent(path.resolve(options.target));
  return withWorkbuddyNativeCopy(prepared,options,async context=>{
    const {snapshot}=prepared,{home,temporary,runtime,layout,index}=context;
    const target=await resolveWorkbuddyTarget(snapshot,options.restored,options.target,runtime.root),project=await directory(path.join(options.restored,'project'));
    const mapping=await mappingModel(snapshot,home,project),sourceReading=await readWorkbuddyHistoryHome(context);
    const history=readHistoryEvidence(home,layout.logs,index),folders=new Map(),destinations=new Map();
    for(const session of history.sessions){const next=workbuddyProjectKey(mapping.map.get(session.cwd)),old=session.projectKey;
      if(folders.has(old)&&folders.get(old)!==next||destinations.has(next.toLowerCase())&&destinations.get(next.toLowerCase())!==old)throw Error('WorkBuddy 项目目录映射发生冲突');
      folders.set(old,next);destinations.set(next.toLowerCase(),old);
    }
    const output=path.join(temporary,'prepared-workbuddy');await mkdir(output);const names=new Set(),paths=new Map();
    for(const entry of snapshot.entries.filter(item=>item.dataset==='workbuddy')){
      const parts=entry.path.split('/');if(parts[0]==='projects'&&parts.length>1){if(!folders.has(parts[1]))throw Error('WorkBuddy 额外项目目录未关联已验证会话');parts[1]=folders.get(parts[1]);}
      const relative=parts.join('/');validateRelative(relative);if(names.has(relative.toLowerCase()))throw Error('WorkBuddy 候选路径冲突');names.add(relative.toLowerCase());paths.set(entry.path,relative);
      const destination=path.join(output,...parts);if(entry.kind==='directory')await mkdir(destination,{recursive:true});else{
        await mkdir(path.dirname(destination),{recursive:true});const value=await stableFile(path.join(home,...entry.path.split('/')),{destination,maxBytes:entry.size});if(value.sha256!==entry.sha256)throw Error('WorkBuddy 映射前副本不一致');
      }
    }
    let fields=0;const expectedHistory=[];for(const session of history.sessions){const rows=session.rows.map(row=>{if(row.type==='message'&&row.cwd!==undefined){fields++;return {...row,cwd:mapping.map.get(session.cwd)};}return row;});
      expectedHistory.push({path:paths.get(session.path),records:rows.length,sha256:digest(rows)});
      await writeFile(path.join(output,...paths.get(session.path).split('/')),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    }
    const changed=mapWorkbuddyDatabase(path.join(output,'workbuddy.db'),mapping.model,mapping.map);fields+=changed.fields;
    const entries=await inventory(output),native=await readWorkbuddyHome(runtime,output,entries,temporary);
    if(native.index.indexSha256!==changed.indexSha256)throw Error('WorkBuddy 候选索引回读不一致');
    const reading=await readWorkbuddyHistoryHome({home:output,temporary,runtime,...native,result:{status:'workbuddy-native-read-passed',cwdMapping:'已映射到恢复项目；仅独立候选'}},{lookupByCwd:true});
    expectedHistory.sort((a,b)=>a.path.localeCompare(b.path,'en'));if(reading.historySha256!==digest(expectedHistory))throw Error('WorkBuddy 候选完整历史与只改写已知 cwd 的预期不一致');
    for(const name of ['sessions','records','userMessages','assistantMessages','titleRecords'])if(reading[name]!==sourceReading[name])throw Error('WorkBuddy 映射后历史数量变化');
    await verifyWorkbuddyCopy(output,entries);
    await verifyWorkbuddyCopy(home,snapshot.entries.filter(item=>item.dataset==='workbuddy'));await verifyRestored(snapshot,options.restored);
    const payload={format:'workbuddy-prepare-plan-v1',snapshotId:snapshot.id,snapshotDigest:digest(snapshot),target,project,sourceProject:mapping.source,runtimeVersion:runtime.version,
      runtimeFiles:runtime.files.map(({size,sha256})=>({size,sha256})),mappings:mapping.mappings,projectKeys:[...folders].map(([source,target])=>({source,target})),mappedFields:fields,
      sourceHistorySha256:sourceReading.historySha256,preparedHistorySha256:reading.historySha256,schemaSha256:mapping.model.schemaSha256,entries};
    const planToken=digest(payload),plan={status:'workbuddy-prepare-plan',target,project,snapshotId:snapshot.id,runtimeVersion:runtime.version,planToken,mappings:payload.mappings,projectKeys:payload.projectKeys,mappedFields:fields,
      files:entries.filter(item=>item.kind==='file').length,bytes:entries.reduce((n,e)=>n+(e.size||0),0),sessions:reading.sessions,records:reading.records,contentPreserved:true,nativeResume:'unverified',
      limitations:['仅全新独立候选，关联现有恢复项目，不接管真实助手。','只改写 sessions.cwd、workspaces.path、已知日志 cwd 和项目目录编码；正文与其他索引值保持。',
        '额外表必须为空，触发器、视图、生成列及未验证历史依赖拒绝。','未验证数据库启动迁移、账号、真实客户端、模型或完整助手状态轮换。']};
    if(options.apply&&options.expectedPlan!==planToken)throw Error('WorkBuddy 候选计划与已预览标识不一致；请重新预览');
    if(await resolveWorkbuddyTarget(snapshot,options.restored,options.target,runtime.root)!==target)throw Error('WorkBuddy 候选目标父目录变化');
    await validateProject(project,payload.mappings);await verifyWorkbuddyRuntime(runtime);
    if(!options.apply)return plan;await publish(output,entries,payload,planToken,reading);return {...plan,status:'workbuddy-native-prepared',reading};
  });
}
export function planWorkbuddyPreparation(prepared,options){return stagePreparation(prepared,{...options,apply:false});}
export function prepareWorkbuddyNative(prepared,options){
  if(!options?.apply||options.quiescent!==true||!/^[0-9a-f]{64}$/.test(options.expectedPlan||''))throw Error('请先预览 WorkBuddy 准备计划，提供 --expected-plan、--apply 和 --quiescent');
  return stagePreparation(prepared,options);
}
export async function checkWorkbuddyPrepared({home,install}){
  const root=await directory(home),state=await readState(root),plan=state.plan;
  if(state.format!=='workbuddy-native-v1'||state.status!=='complete'||plan?.format!=='workbuddy-prepare-plan-v1'||plan.target!==root||plan.runtimeVersion!==WORKBUDDY_VERSION||digest(plan)!==state.planToken||!Array.isArray(plan.entries))throw Error('WorkBuddy 候选未完成或状态/路径变化');
  const stateDigest=digest(state),entries=await inventory(root,{marker:true});if(digest(entries)!==digest(plan.entries))throw Error('WorkBuddy 候选文件变化或存在额外文件');
  await validateProject(plan.project,plan.mappings);const runtime=await inspectWorkbuddyInstall(install);
  if(digest(runtime.files.map(({size,sha256})=>({size,sha256})))!==digest(plan.runtimeFiles))throw Error('WorkBuddy 安装与候选准备时不一致');
  return withPrivateTemp(async temporary=>{
    const copy=path.join(temporary,'candidate-copy');await mkdir(copy);
    for(const entry of entries){const destination=path.join(copy,...entry.path.split('/'));if(entry.kind==='directory')await mkdir(destination,{recursive:true});else{
      await mkdir(path.dirname(destination),{recursive:true});const value=await stableFile(path.join(root,...entry.path.split('/')),{destination,maxBytes:entry.size});if(value.sha256!==entry.sha256)throw Error('WorkBuddy 候选复制时变化');
    }}
    try{
      const model=readWorkbuddyMappingIndex(path.join(copy,'workbuddy.db'));if(model.schemaSha256!==plan.schemaSha256)throw Error('WorkBuddy 候选结构变化');
      const mapped=new Set(plan.mappings.map(item=>item.target));if([...model.sessions.map(row=>row.cwd),...model.workspaces.map(row=>row.path)].some(value=>!mapped.has(value)))throw Error('WorkBuddy 候选索引越出已批准映射');
      const native=await readWorkbuddyHome(runtime,copy,entries,temporary),reading=await readWorkbuddyHistoryHome({home:copy,temporary,runtime,...native,result:{status:'workbuddy-native-read-passed',cwdMapping:'已映射到恢复项目；仅独立候选'}},{lookupByCwd:true});
      if(reading.historySha256!==plan.preparedHistorySha256||digest(reading)!==digest(state.reading))throw Error('WorkBuddy 候选官方回读与准备时不一致');
      return {home:root,project:plan.project,...reading,readingStatus:reading.status,status:'workbuddy-prepared-read-passed'};
    }finally{await verifyWorkbuddyCopy(copy,entries);await verifyWorkbuddyRuntime(runtime);if(digest(await inventory(root,{marker:true}))!==digest(entries)||digest(await readState(root))!==stateDigest)throw Error('WorkBuddy 候选在检查期间变化');await validateProject(plan.project,plan.mappings);}
  });
}
