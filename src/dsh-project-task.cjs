const {isDeepStrictEqual}=require('node:util');
const {MAX_OUTPUT,readProjectText,artifactText,writeProjectArtifact}=require('./dsh-project-files.cjs');
const READ='awb_read_probe',WRITE='awb_write_probe',TOOL_NAMES=[READ,WRITE];
const outputSchema={type:'object',properties:{bytes:{type:'integer'},sha256:{type:'string'}},required:['bytes','sha256'],additionalProperties:false};
const readSchema={...outputSchema,properties:{...outputSchema.properties,text:{type:'string'}},required:['bytes','sha256','text']};
function createProjectTask(request,counter){
  const {projectSource:root,projectInput,projectOutput,phase,nonce,expectedProjectSha256}=request;
  if(typeof projectInput!=='string'||typeof projectOutput!=='string'||projectInput.toLowerCase()===projectOutput.toLowerCase()||!/^[0-9a-f]{64}$/.test(expectedProjectSha256||''))throw new Error('project task parameters');
  const readId='awb-read-'+nonce+'-'+phase,writeId='awb-write-'+nonce+'-'+phase;
  let readValue,written,reads=0,writes=0;
  const render=(_args,value)=>[{type:'text',text:JSON.stringify(value)}];
  const definitions=[
    {name:READ,description:'Read the fixed private probe text file.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:readSchema,render},
      async execute(args,exec){
        counter.calls++;if(++reads!==1||Object.keys(args).length)throw new Error('project read call rejected');exec.signal.throwIfAborted();
        readValue=await readProjectText(root,phase===1?projectInput:projectOutput,MAX_OUTPUT);
        if(readValue.sha256!==expectedProjectSha256)throw new Error('project read digest mismatch');exec.signal.throwIfAborted();return readValue;
      }},
    {name:WRITE,description:'Write only the fixed private probe output file.',parameters:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},output:{schema:outputSchema,render},
      async execute(args,exec){
        counter.calls++;if(++writes!==1||reads!==1||!readValue||Object.keys(args).length!==1||args.text!==artifactText(phase,readValue.text))throw new Error('project write call rejected');exec.signal.throwIfAborted();
        written=await writeProjectArtifact(root,projectOutput,args.text,phase,expectedProjectSha256);exec.signal.throwIfAborted();return written;
      }}
  ];
  function result(request,id,expected){
    const matches=request.messages.filter(message=>message.role==='tool'&&message.toolCallId===id);
    if(matches.length!==1||matches[0].content.length!==1||matches[0].content[0].type!=='text')throw new Error('project tool result absent');
    let value;try{value=JSON.parse(matches[0].content[0].text);}catch{throw new Error('project tool result invalid');}
    if(!isDeepStrictEqual(value,expected))throw new Error('project tool result mismatch');
  }
  function* call(id,name,args){
    const block={type:'tool-call',id,name,arguments:JSON.stringify(args)};
    yield {type:'block-start',index:0,blockType:'tool-call'};
    yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:block.arguments};
    yield {type:'block-end',index:0,block};yield {type:'finish',reason:{kind:'tool-calls'}};
  }
  function* stream(options,number,reply){
    if(number===1){yield* call(readId,READ,{});return;}
    if(number===2){if(!readValue)throw new Error('project native read not executed');result(options,readId,readValue);yield* call(writeId,WRITE,{text:artifactText(phase,readValue.text)});return;}
    if(number!==3||!written)throw new Error('project native write not executed');result(options,writeId,written);
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:reply};
    yield {type:'block-end',index:0,block:{type:'text',text:reply}};yield {type:'finish',reason:{kind:'stop'}};
  }
  return {definitions,stream,evidence:()=>{if(reads!==1||writes!==1||!written)throw new Error('project task incomplete');return {reads,writes,readSha256:readValue.sha256,...written};}};
}
module.exports={READ,WRITE,TOOL_NAMES,createProjectTask};
