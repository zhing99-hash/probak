import path from 'node:path';
import {writeFile,rename} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {withSyntheticWorkbuddyRestored,WORKBUDDY_FIXTURE_LOG} from './prove-workbuddy-roundtrip.js';
import {checkWorkbuddyHistory} from '../src/workbuddy-history.js';
import {digest} from '../src/workbuddy-native-evidence.cjs';
export async function proveWorkbuddyHistory({install,turns=40}={}){
  if(!Number.isSafeInteger(turns)||turns<1||turns>1000)throw Error('合成轮次超出范围');
  let rows;
  return withSyntheticWorkbuddyRestored({install,mutate:async fixture=>{
    rows=[];for(let i=0;i<turns;i++){
      rows.push({type:'message',role:'user',cwd:fixture.project,timestamp:i*2+1,content:[{type:'input_text',text:'合成问题数据'.repeat(200)+i}]});
      rows.push({type:'message',role:'assistant',timestamp:i*2+2,content:'合成回复数据'.repeat(200)+i});
    }rows.push({type:'custom-title',timestamp:turns*2+1,customTitle:'synthetic-native-history-title'});
    await writeFile(path.join(fixture.home,...WORKBUDDY_FIXTURE_LOG.split('/')),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  }},async options=>{
    const base=path.resolve(path.dirname(options.restored)),source=path.resolve(options.fixture.project),moved=path.join(base,'source-project-unavailable');
    if(path.dirname(source)!==base||path.dirname(moved)!==base)throw Error('合成源项目移动边界不符');
    await rename(source,moved); // Only our synthetic source becomes unavailable; archived cwd strings stay unchanged.
    const report=await checkWorkbuddyHistory(options.prepared,options),expected=digest([{path:WORKBUDDY_FIXTURE_LOG,records:rows.length,sha256:digest(rows)}]);
    if(report.records!==rows.length||report.userMessages!==turns||report.assistantMessages!==turns||report.titleRecords!==1||report.historySha256!==expected)throw Error('WorkBuddy 官方历史读取与独立合成预期不一致');
    return {...report,status:'workbuddy-history-roundtrip-passed',turns,historyMatched:true,sourceProjectUnavailable:true};
  });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  proveWorkbuddyHistory({install:process.env.AWB_WORKBUDDY_INSTALL||'C:\\Program Files\\WorkBuddy\\versions\\5.12.3'}).then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('WorkBuddy 官方历史合成往返未通过；未输出原生诊断或历史正文。');process.exitCode=1;});
}
