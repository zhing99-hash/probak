const {createHash}=require('node:crypto');
const MAX_ROWS=10000,MAX_JSON=16*1024*1024;
function canonical(value){
  if(value instanceof Uint8Array)return {$bytes:Buffer.from(value).toString('base64')};
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
function digest(value){return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');}
function readIndex(db){
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
  const health=db.prepare('PRAGMA quick_check(100)').all();
  if(health.length!==1||health[0].quick_check!=='ok')throw Error('index-health');
  const counts=['sessions','workspaces'].map(table=>Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n));
  if(counts.some(n=>!Number.isSafeInteger(n)||n<0||n>MAX_ROWS)||counts[0]+counts[1]>MAX_ROWS)throw Error('index-limit');
  const sessions=db.prepare('SELECT * FROM sessions ORDER BY id COLLATE BINARY').all();
  const workspaces=db.prepare('SELECT * FROM workspaces ORDER BY path COLLATE BINARY').all();
  const ids=new Map();
  for(const row of sessions){
    if(typeof row.id!=='string'||!row.id||typeof row.cwd!=='string'||!row.cwd||ids.has(row.id))throw Error('session-key');
    if(row.transport!==undefined&&row.transport!=='local')throw Error('remote-session');
    ids.set(row.id,row.cwd);
  }
  const encoded=JSON.stringify(canonical({sessions,workspaces}));
  if(Buffer.byteLength(encoded)>MAX_JSON)throw Error('index-limit');
  return {sessions:sessions.length,workspaces:workspaces.length,indexSha256:createHash('sha256').update(encoded).digest('hex'),ids};
}
module.exports={canonical,digest,readIndex};
