const path=require('node:path'),Module=require('node:module');
const {digest,readIndex}=require('./workbuddy-native-evidence.cjs');
const {inputJson,denyOperations}=require('./workbuddy-native-runtime.cjs');
(async()=>{
  const request=await inputJson(),archive=path.join(request.install,'resources','app.asar');
  const attempts=denyOperations();
  console.log=console.info=console.warn=console.error=console.debug=()=>{};
  const allowed=new Set(request.modules.map(name=>path.join(archive,'main',name).toLowerCase()));
  const load=Module._load;
  Module._load=function(name,parent,isMain){
    if(!Module.isBuiltin(name)){const resolved=Module._resolveFilename(name,parent,isMain);if(typeof resolved!=='string'||!allowed.has(path.normalize(resolved).toLowerCase()))throw Error('module-boundary');}
    return load.apply(this,arguments);
  };
  const sqlite=require(path.join(archive,'main','sqlite.js')),storage=require(path.join(archive,'main','storage.js'));
  if(storage.r()!==false)throw Error('preflight');
  const service=storage.t({configDir:request.home,dbPath:path.join(request.home,'workbuddy.db')});
  // No initialize/openDatabase/recovery, repository activation, app boot or profile loading.
  const db=sqlite.r(path.join(request.home,'workbuddy.db'),{readonly:true});
  let index;try{index=readIndex(db);}finally{db.close();}
  const metadata=[];
  for(const log of request.logs){
    const value=service.extractSessionInfoFromJsonl(path.join(request.home,...log.path.split('/')));
    if(!index.ids.has(log.id)||value.cwd!==index.ids.get(log.id))throw Error('metadata-cwd');
    metadata.push({path:log.path,value});
  }
  if(attempts()!==0||metadata.length!==index.sessions)throw Error('scope');
  process.stdout.write(JSON.stringify({sessions:index.sessions,workspaces:index.workspaces,indexSha256:index.indexSha256,
    jsonlFiles:metadata.length,nativeMetadataSha256:digest(metadata),cwdMatchesIndex:metadata.length,blockedOperations:attempts(),initialization:'not-run'}));
})().catch(()=>{process.stderr.write('WorkBuddy 原生只读检查失败；未输出可能含索引或对话的原生诊断。\n');process.exitCode=1;});
