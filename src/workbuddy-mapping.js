import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {validateRelative} from './policy.js';
import {digest} from './workbuddy-native-evidence.cjs';

export function workbuddyProjectKey(cwd){
  let value=cwd.replace(/[\\/:]/g,'-').replace(/^-+|-+$/g,'').replace(/-+/g,'-');
  if(Buffer.byteLength(value)>255){let bytes=0,prefix='';for(const point of value){const size=Buffer.byteLength(point);if(bytes+size>180)break;prefix+=point;bytes+=size;}let hash=5381;for(const byte of Buffer.from(value))hash=((hash*33)^byte)>>>0;value=prefix+'-'+hash.toString(36);}
  validateRelative(value);return value;
}
export function mapWorkbuddyCwd(source,project,cwd){
  const absolute=value=>typeof value==='string'&&/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(value)&&!/^\\\\[?.]\\/.test(value);
  if(!absolute(source)||!absolute(cwd)||/[\x00-\x1f]/.test(source+cwd))throw Error('WorkBuddy 工作目录须为有效绝对 Windows 路径');
  const relative=path.win32.relative(source,cwd);if(relative==='..'||relative.startsWith('..\\')||path.win32.isAbsolute(relative))throw Error('WorkBuddy 工作目录在所选源项目之外');
  if(relative)validateRelative(relative.split('\\').join('/'));
  return path.join(project,...relative.split('\\').filter(Boolean));
}
const quote=name=>'"'+name.replaceAll('"','""')+'"';
const rows=db=>({sessions:db.prepare('SELECT * FROM sessions ORDER BY id COLLATE BINARY').all(),workspaces:db.prepare('SELECT * FROM workspaces ORDER BY path COLLATE BINARY').all()});
function schemaModel(db){
  db.exec('PRAGMA trusted_schema=OFF');
  const schema=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
  if(schema.length>1024||Buffer.byteLength(JSON.stringify(schema))>2*1024*1024||schema.some(row=>!['table','index'].includes(row.type)))throw Error('schema');
  for(const row of schema.filter(row=>row.type==='table')){
    if(!/^CREATE TABLE\b/i.test(row.sql||''))throw Error('table');
    if(!['sessions','workspaces'].includes(row.name)&&Number(db.prepare('SELECT count(*) AS n FROM '+quote(row.name)).get().n)!==0)throw Error('opaque-table');
  }
  for(const table of ['sessions','workspaces'])if(db.prepare('PRAGMA table_xinfo('+quote(table)+')').all().some(column=>column.hidden!==0))throw Error('generated');
  const data=rows(db);if(data.sessions.length>100||data.workspaces.length>10000||!data.sessions.length)throw Error('rows');
  if(data.workspaces.some(row=>typeof row.path!=='string'||!row.path))throw Error('workspace');
  return {schemaSha256:digest(schema),indexSha256:digest(data),...data};
}
export function readWorkbuddyMappingIndex(file){
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false,defensive:true,timeout:1000});
  try{db.exec('PRAGMA query_only=ON');return schemaModel(db);}catch{throw Error('WorkBuddy 候选准备仅准入普通索引表、无触发器/视图/生成列且额外表为空的有限数据');}finally{db.close();}
}
export function mapWorkbuddyDatabase(file,model,mappings){
  const db=new DatabaseSync(file,{allowExtension:false,defensive:true,timeout:1000});
  try{
    const before=schemaModel(db);if(before.schemaSha256!==model.schemaSha256||before.indexSha256!==model.indexSha256)throw Error('changed');
    const expected={sessions:model.sessions.map(row=>({...row,cwd:mappings.get(row.cwd)})),workspaces:model.workspaces.map(row=>({...row,path:mappings.get(row.path)}))};
    if(expected.sessions.some(row=>typeof row.cwd!=='string')||expected.workspaces.some(row=>typeof row.path!=='string')||new Set(expected.workspaces.map(row=>row.path.toLowerCase())).size!==expected.workspaces.length)throw Error('mapping');
    expected.workspaces.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
    for(const row of model.sessions)if(Number(db.prepare('UPDATE sessions SET cwd=? WHERE id=?').run(mappings.get(row.cwd),row.id).changes)!==1)throw Error('session');
    for(const row of model.workspaces)if(Number(db.prepare('UPDATE workspaces SET path=? WHERE path=?').run(mappings.get(row.path),row.path).changes)!==1)throw Error('workspace');
    if(db.prepare('PRAGMA foreign_key_check').all().length||digest(rows(db))!==digest(expected)||schemaModel(db).schemaSha256!==model.schemaSha256)throw Error('preservation');
    db.exec('COMMIT');return {fields:model.sessions.length+model.workspaces.length,indexSha256:digest(expected)};
  }catch{if(db.isTransaction)db.exec('ROLLBACK');throw Error('WorkBuddy 候选索引事务或内容保持校验未通过；未输出索引值');}finally{db.close();}
}
