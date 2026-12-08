const {isDeepStrictEqual}=require('node:util');
const PROVIDER='awbackup-offline-probe',MODEL='synthetic-text';
const REJECTIONS={
  'missing-protected-head':'候选缺少原生续聊所需的受保护系统头；仍可归档和读取，不自动补写。',
  'pending-input':'候选存在待处理输入，不能运行模拟续聊；原输入保持。',
  'incomplete-history':'候选存在未完成轮次，模拟续聊不自动修复历史。',
  'conversation-absent':'模拟续聊需要已有用户和助手消息。'
};
class ResumeAdmissionError extends Error{constructor(reason){super('offline resume admission rejected');this.reason=reason;}}
function assertProbeControls(request,sessionId,allowedTools=[]){
  if(request.provider!==PROVIDER||request.model!==MODEL||request.sessionId!==sessionId||request.signal?.aborted||
    !Array.isArray(request.messages)||JSON.stringify((request.tools||[]).map(tool=>tool.name).sort())!==JSON.stringify([...allowedTools].sort()))throw new Error('offline resume request controls mismatch');
}
function assertResumeRequest(request,history,message,sessionId,allowedTools=[]){
  assertProbeControls(request,sessionId,allowedTools);
  const prior=history.filter(row=>['user','assistant'].includes(row.role));
  if(!prior.some(row=>row.role==='user')||!prior.some(row=>row.role==='assistant'))throw new Error('offline resume needs prior conversation');
  const ids=new Set(prior.map(row=>row.id));
  if(ids.size!==prior.length||ids.has(message.id))throw new Error('offline resume duplicate message identity');
  const actual=request.messages.filter(row=>ids.has(row.id)),next=request.messages.filter(row=>row.id===message.id);
  if(!isDeepStrictEqual(actual,prior))throw new Error('offline resume historical messages mismatch');
  if(!isDeepStrictEqual(next,[message]))throw new Error('offline resume new message mismatch');
  const newIndex=request.messages.findIndex(row=>row.id===message.id);
  if(request.messages.some((row,index)=>ids.has(row.id)&&index>=newIndex))throw new Error('offline resume message ordering mismatch');
  return prior.length;
}
function emptyToolExecutor(counter){
  return {describe(definitions){if(definitions.length)throw new Error('offline resume tools present');return {schemas:[],knownNames:[]};},
    async execute(){counter.calls++;throw new Error('offline resume tool execution refused');}};
}
module.exports={PROVIDER,MODEL,REJECTIONS,ResumeAdmissionError,assertProbeControls,assertResumeRequest,emptyToolExecutor};
