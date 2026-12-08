const {inputJson}=require('./dsh-native-runtime.cjs');
const {inspectOfflineProject}=require('./dsh-resume-runtime.cjs');
const {ResumeAdmissionError,REJECTIONS}=require('./dsh-resume-evidence.cjs');
(async()=>process.stdout.write(JSON.stringify(await inspectOfflineProject(await inputJson()))))().catch(error=>{
  if(error instanceof ResumeAdmissionError&&Object.hasOwn(REJECTIONS,error.reason)){process.stdout.write(JSON.stringify({status:'dsh-offline-resume-rejected',reason:error.reason}));return;}
  process.stderr.write('DSH 隔离项目任务未通过；未输出原生响应或文件内容。\n');process.exitCode=1;
});
