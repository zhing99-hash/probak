import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createWorkbuddyFixture} from './workbuddy-fixture.js';
import {withPrivateTemp} from '../src/temp.js';
import {createStreamBackup,withOpenedPackage} from '../src/stream-package.js';
import {restoreSnapshot,verifyRestored} from '../src/restore.js';
import {checkWorkbuddyNative} from '../src/workbuddy-native.js';
import {digest} from '../src/workbuddy-native-evidence.cjs';

export const WORKBUDDY_FIXTURE_PASSWORD='Synthetic-WorkBuddy-Native-Only-123';
export const WORKBUDDY_FIXTURE_LOG='projects/fixture-project/fixture-session.jsonl';
export async function withSyntheticWorkbuddyRestored({install,mutate},callback){
  return withPrivateTemp(async temporary=>{
    const fixture=await createWorkbuddyFixture(temporary);fixture.close();
    const rows=[{type:'message',role:'user',cwd:fixture.project,timestamp:1,content:[{type:'input_text',text:'synthetic-private-question'}]},
      {type:'message',role:'assistant',timestamp:2,content:'synthetic-private-answer'},
      {type:'custom-title',timestamp:3,customTitle:'synthetic-native-title'}];
    await writeFile(path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/')),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    if(mutate)await mutate(fixture);
    const output=path.join(temporary,'workbuddy.awbackup'),restored=path.join(temporary,'restored');
    await createStreamBackup({project:fixture.project,workbuddyHome:fixture.home,workbuddyVersion:'5.12.3',output,quiescent:true},WORKBUDDY_FIXTURE_PASSWORD);
    return withOpenedPackage(output,WORKBUDDY_FIXTURE_PASSWORD,async prepared=>{
      await restoreSnapshot(prepared.snapshot,restored,{apply:true,writeEntry:prepared.writeEntry});
      const expectedMetadataSha256=digest([{path:WORKBUDDY_FIXTURE_LOG,value:{cwd:fixture.project,aiTitle:'synthetic-native-title',customTitle:'synthetic-native-title',firstTimestamp:1,lastTimestamp:3}}]);
      return callback({prepared,restored,install,output,fixture,expectedMetadataSha256});
    });
  });
}
export async function proveWorkbuddyRoundtrip({install}){
  return withSyntheticWorkbuddyRestored({install},async options=>{
    const report=await checkWorkbuddyNative(options.prepared,options);
    if(report.sessions!==1||report.workspaces!==1||report.syntaxRecords!==3||report.nativeMetadataSha256!==options.expectedMetadataSha256)throw Error('WorkBuddy 合成原生读取与预期不一致');
    await verifyRestored(options.prepared.snapshot,options.restored);
    return {...report,status:'workbuddy-native-roundtrip-passed',metadataMatched:true};
  });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const install=process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3';
  proveWorkbuddyRoundtrip({install}).then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('WorkBuddy 合成原生往返未通过；未输出原生错误或会话正文。');process.exitCode=1;});
}
