const path=require('node:path'),fs=require('node:fs'),raw=require('original-fs'),Module=require('node:module'),{isDeepStrictEqual}=require('node:util');
const {inputJson,denyOperations}=require('./workbuddy-native-runtime.cjs');
const {readHistoryEvidence}=require('./workbuddy-history-evidence.cjs');
const {createCodeVerifier,installCodeHooks}=require('./workbuddy-code-integrity.cjs');
(async()=>{
  const request=await inputJson(),index={ids:new Map(request.logs.map(log=>[log.id,log.cwd]))};
  const expected=readHistoryEvidence(request.home,request.logs,index);
  Object.assign(process.env,{CODEBUDDY_CONFIG_DIR:request.home,WORKBUDDY_CONFIG_DIR:request.home});
  const attempts=denyOperations();console.log=console.info=console.warn=console.error=console.debug=()=>{};
  const verifier=createCodeVerifier(path.join(request.install,'resources','app.asar'),raw);installCodeHooks(verifier,Module);
    const server=require(path.join(verifier.root,'node_modules','@genie','agent-harness','cli','server.cjs'));
    for(const session of expected.sessions){
      const result=await server.readSession(session.id,{cwd:session.cwd,...(request.lookupByCwd?{}:{projectKey:session.projectKey}),includeSubagents:false,signal:AbortSignal.timeout(15000)});
      if(!result||!isDeepStrictEqual(Object.keys(result).sort(),['cwd','history','sessionId'])||result.sessionId!==session.id||result.cwd!==session.cwd||!isDeepStrictEqual(result.history,session.rows))throw Error('history-mismatch');
    }
    if(server.hasAgentWork()!==false||attempts()!==0)throw Error('history-activation');
    const code=verifier.verifyAll();
    process.stdout.write(JSON.stringify({sessions:expected.sessions.length,records:expected.records,users:expected.users,assistants:expected.assistants,titles:expected.titles,
      historySha256:expected.historySha256,activeAgents:false,blockedOperations:attempts(),dependencies:code.files,codeBytes:code.bytes}),()=>process.exit(0));
})().catch(()=>{process.stderr.write('WorkBuddy 官方完整会话读取未通过；未输出历史正文或原生诊断。\n');process.exitCode=1;});
