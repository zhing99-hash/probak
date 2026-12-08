const fs=require('node:fs'),path=require('node:path');
const {digest}=require('./workbuddy-native-evidence.cjs');
function keys(record,allowed){if(Object.keys(record).some(key=>!allowed.includes(key)))throw Error('history-field');}
function text(value){return typeof value==='string'&&value.length>0;}
function parseFlatHistory(buffer,cwd){
  if(buffer.length>16*1024*1024||!buffer.length||buffer.at(-1)!==10)throw Error('history-bytes');
  const source=new TextDecoder('utf-8',{fatal:true}).decode(buffer),lines=source.slice(0,-1).split('\n');if(lines.length>100000)throw Error('history-limit');
  const rows=lines.map(line=>{if(Buffer.byteLength(line)>8*1024*1024)throw Error('history-line');return JSON.parse(line);});
  let users=0,assistants=0,titles=0;const ids=new Set();
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row)||!Number.isFinite(row.timestamp)||row.timestamp<0)throw Error('history-record');
    if(row.type==='message'){
      keys(row,['type','role','cwd','timestamp','content','id']);
      if(row.role==='user')users++;else if(row.role==='assistant')assistants++;else throw Error('history-role');
      if(row.cwd!==undefined&&row.cwd!==cwd||row.id!==undefined&&!text(row.id))throw Error('history-identity');
      if(row.id!==undefined){if(ids.has(row.id))throw Error('history-identity');ids.add(row.id);}
      if(Array.isArray(row.content)){
        if(!row.content.length)throw Error('history-content');
        for(const block of row.content){if(!block||typeof block!=='object'||Array.isArray(block))throw Error('history-content');keys(block,['type','text']);if(!['input_text','output_text'].includes(block.type)||!text(block.text))throw Error('history-content');}
      }else if(!text(row.content))throw Error('history-content');
    }else if(row.type==='custom-title'){
      keys(row,['type','timestamp','customTitle']);if(!text(row.customTitle))throw Error('history-title');titles++;
    }else throw Error('history-type');
  }
  if(!users||!assistants)throw Error('history-messages');
  return {rows,records:rows.length,users,assistants,titles,sha256:digest(rows)};
}
function readHistoryEvidence(home,logs,index){
  const sessions=[];let bytes=0,records=0,users=0,assistants=0,titles=0;
  for(const log of [...logs].sort((a,b)=>a.path.localeCompare(b.path,'en'))){
    const parts=log.path.split('/');if(parts.length!==3||parts[0]!=='projects'||parts[2]!==log.id+'.jsonl')throw Error('history-layout');
    const file=path.join(home,...parts),before=fs.lstatSync(file);if(!before.isFile()||before.isSymbolicLink()||before.size>16*1024*1024)throw Error('history-file');
    bytes+=before.size;if(bytes>64*1024*1024)throw Error('history-limit');
    const value=parseFlatHistory(fs.readFileSync(file),index.ids.get(log.id));
    records+=value.records;users+=value.users;assistants+=value.assistants;titles+=value.titles;if(records>100000)throw Error('history-limit');
    sessions.push({path:log.path,id:log.id,projectKey:parts[1],cwd:index.ids.get(log.id),...value});
  }
  return {sessions,records,users,assistants,titles,historySha256:digest(sessions.map(({path,records,sha256})=>({path,records,sha256})))};
}
module.exports={parseFlatHistory,readHistoryEvidence};
