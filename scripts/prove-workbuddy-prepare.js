import path from 'node:path';
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {withSyntheticWorkbuddyRestored,WORKBUDDY_FIXTURE_LOG} from './prove-workbuddy-roundtrip.js';
import {planWorkbuddyPreparation,prepareWorkbuddyNative,checkWorkbuddyPrepared} from '../src/workbuddy-prepare.js';
import {verifyRestored} from '../src/restore.js';
export async function withSyntheticWorkbuddyPreparation({install,subdirectory='',mutate}={},callback){
  return withSyntheticWorkbuddyRestored({install,mutate:async fixture=>{
    const cwd=path.join(fixture.project,subdirectory);await mkdir(cwd,{recursive:true});
    const file=path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/')),rows=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    rows[0].cwd=cwd;rows[0].content[0].text='Literal old path stays: '+cwd;
    await writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    const db=new DatabaseSync(fixture.database);try{
      db.exec('DELETE FROM automations; DELETE FROM future_unknown_table');db.prepare('UPDATE sessions SET cwd=?').run(cwd);
      if(cwd!==fixture.project)db.prepare('INSERT INTO workspaces(path,last_opened_at) VALUES (?,?)').run(cwd,3);
    }finally{db.close();}
    if(mutate)await mutate(fixture);
  }},async options=>{
    const base=path.resolve(path.dirname(options.restored)),source=path.resolve(options.fixture.project),moved=path.join(base,'source-project-unavailable');
    if(path.dirname(source)!==base||path.dirname(moved)!==base)throw Error('合成源项目移动边界不符');await rename(source,moved);
    return callback({...options,target:path.join(base,'workbuddy-candidate')});
  });
}
export async function proveWorkbuddyPreparation({install,subdirectory=''}={}){
  return withSyntheticWorkbuddyPreparation({install,subdirectory},async options=>{
    const plan=await planWorkbuddyPreparation(options.prepared,options);
    const result=await prepareWorkbuddyNative(options.prepared,{...options,apply:true,quiescent:true,expectedPlan:plan.planToken});
    const checked=await checkWorkbuddyPrepared({home:result.target,install});await verifyRestored(options.prepared.snapshot,options.restored);
    if(checked.status!=='workbuddy-prepared-read-passed'||checked.projectSelection!=='native-cwd'||result.planToken!==plan.planToken)throw Error('WorkBuddy 合成候选回读不一致');
    const rows=(await readFile(path.join(result.target,'projects',plan.projectKeys[0].target,'fixture-session.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    if(rows[0].content[0].text!=='Literal old path stays: '+path.join(options.fixture.project,subdirectory)||rows[0].cwd!==plan.mappings.find(item=>item.source===path.join(options.fixture.project,subdirectory)).target)throw Error('WorkBuddy 结构化路径或正文保持不一致');
    return {status:'workbuddy-preparation-roundtrip-passed',sessions:checked.sessions,records:checked.records,mappedFields:plan.mappedFields,mappings:plan.mappings.length,
      sourceProjectUnavailable:true,literalPreserved:true,projectSelection:checked.projectSelection,nativeResume:'unverified'};
  });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  proveWorkbuddyPreparation({install:process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3'}).then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('WorkBuddy 合成候选准备未通过；未输出索引或会话正文。');process.exitCode=1;});
}
