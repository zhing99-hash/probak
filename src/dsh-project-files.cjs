const path=require('node:path');
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const {createHash}=require('node:crypto');
const MAX_INPUT=64*1024,MAX_OUTPUT=128*1024;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function projectPath(root,relative){
  const {validateRelative,shouldExcludePath,isInside}=await import('./policy.js');
  if(typeof relative!=='string')throw new Error('请选择项目内普通文本文件');
  const portable=relative.replaceAll('\\','/');validateRelative(portable);
  const parts=portable.split('/');
  if(parts.some((part,index)=>part.toLowerCase()==='.git'||shouldExcludePath(part,index<parts.length-1)))throw new Error('项目探针不读取备份排除项或 Git 内部文件');
  let current=path.resolve(root);const base=await fs.lstat(current);
  if(!base.isDirectory()||base.isSymbolicLink())throw new Error('项目探针根目录无效或含链接');
  for(const part of parts.slice(0,-1)){
    current=path.join(current,part);const stat=await fs.lstat(current);
    if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('项目探针路径含链接或不是目录');
  }
  const file=path.join(current,parts.at(-1));if(!isInside(path.resolve(root),file))throw new Error('项目探针路径越界');
  return {file,relative:portable};
}
async function readProjectText(root,relative,maxBytes=MAX_INPUT){
  const {file}=await projectPath(root,relative),{stableFile,readExact}=await import('./file-io.js');
  const metadata=await stableFile(file,{maxBytes,rejectSqlite:true});
  let handle,data;
  try{handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    const stat=await handle.stat();if(!stat.isFile()||stat.size!==metadata.size||stat.size>maxBytes)throw new Error('项目探针文件类型或大小变化');
    data=await readExact(handle,metadata.size,0);
  }finally{await handle?.close();}
  await projectPath(root,relative);
  if(data.length!==metadata.size||hash(data)!==metadata.sha256)throw new Error('项目探针读取时文件发生变化');
  let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);}catch{throw new Error('项目探针仅支持 UTF-8 文本');}
  if(text.includes('\0'))throw new Error('项目探针不接受二进制文本');
  return {text,bytes:data.length,sha256:metadata.sha256};
}
function artifactText(phase,text){
  const result='AWBACKUP_PROJECT_PHASE:'+phase+'\n'+text;
  if(Buffer.byteLength(result)>MAX_OUTPUT)throw new Error('项目探针产物超过上限');return result;
}
async function writeProjectArtifact(root,relative,text,phase,previous){
  const {file}=await projectPath(root,relative);
  if(Buffer.byteLength(text)>MAX_OUTPUT)throw new Error('项目探针产物超过上限');
  if(phase===1){try{await fs.lstat(file);throw new Error('项目探针产物已存在');}catch(error){if(error.code!=='ENOENT')throw error;}}
  else{const current=await readProjectText(root,relative,MAX_OUTPUT);if(current.sha256!==previous)throw new Error('项目探针旧产物发生变化');}
  const temporary=file+'.next-'+phase;let handle;
  try{handle=await fs.open(temporary,'wx',0o600);await handle.writeFile(text,'utf8');await handle.sync();}finally{await handle?.close();}
  await projectPath(root,relative);await fs.rename(temporary,file);
  const value=await readProjectText(root,relative,MAX_OUTPUT);return {bytes:value.bytes,sha256:value.sha256};
}
module.exports={MAX_INPUT,MAX_OUTPUT,hash,projectPath,readProjectText,artifactText,writeProjectArtifact};
