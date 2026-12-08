const {inputJson}=require('./dsh-native-runtime.cjs');
const {inspectOfflineResume}=require('./dsh-resume-runtime.cjs');
const {ResumeAdmissionError,REJECTIONS}=require('./dsh-resume-evidence.cjs');
(async()=>process.stdout.write(JSON.stringify(await inspectOfflineResume(await inputJson()))))()
  .catch(error=>{
    if(error instanceof ResumeAdmissionError&&Object.hasOwn(REJECTIONS,error.reason)){
      process.stdout.write(JSON.stringify({status:'dsh-offline-resume-rejected',reason:error.reason}));return;
    }
    process.stderr.write('DSH 本地模拟续聊未通过；未输出原生响应或会话内容。\n');process.exitCode=1;
  });
