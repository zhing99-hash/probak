import {execFileSync} from 'node:child_process';
import {readFile,lstat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

// Reports rule names and file locations only; never print a matched secret.
const root=fileURLToPath(new URL('../',import.meta.url));
const staged=process.argv.includes('--staged');
const git=args=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:16*1024*1024,windowsHide:true});
const packageInfo=JSON.parse(staged?git(['show',':package.json']):await readFile(path.join(root,'package.json'),'utf8'));
const publicOwner=new URL(packageInfo.repository.url).pathname.split('/').filter(Boolean)[0];
const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const generic=new Set(['root','admin','administrator','system','user','users','public','default','workgroup','runner','runneradmin','codex','workbuddy','deepseek','probak']);
const privateNames=[...new Set(['USERNAME','COMPUTERNAME','USERDOMAIN'].map(name=>process.env[name]).filter(value=>value&&value.length>=3&&!generic.has(value.toLowerCase())))];
const identities=privateNames.map(value=>new RegExp('(?<![a-z0-9_])'+escape(value)+'(?![a-z0-9_])','i'));
const rules=[
  ['github-token',/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['api-key',/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/],
  ['cloud-key',/\bAKIA[0-9A-Z]{16}\b/],
  ['private-key',/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/]
];
const candidates=git(staged?['ls-files','--cached','-z']:['ls-files','--cached','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
const files=[...new Set(candidates)].sort(),issues=[];
const report=(file,rule,line)=>issues.push({file,rule,...(line?{line}:{})});
for(const file of files){
  if(!/^(?:(?:README\.md|LICENSE|package\.json|\.gitignore|\.gitattributes)$|(?:src|scripts|test|docs|desktop|third_party)\/)/.test(file))report(file,'unapproved-root');
  if(/(?:^|\/)(?:\.lab|tmp|node_modules|\.codex|\.agents|\.workbuddy|\.dsh|\.aws)(?:\/|$)|\.(?:awbackup|jsonl|log|db(?:-.*)?|sqlite\d?(?:-.*)?|exe|dll|pdb|pem|p12|pfx|key)$/i.test(file)||(/(?:^|\/)(?:\.env(?:\..*)?|auth\.json|credentials\.json)$/i.test(file)&&!file.endsWith('.env.example')))report(file,'private-artifact');
  let content;
  if(staged){
    const record=git(['ls-files','--stage','--',file]);if(!record.startsWith('100644 ')&&!record.startsWith('100755 ')){report(file,'link-or-nonfile');continue;}
    content=git(['show',':'+file]);
  }else{
    const absolute=path.resolve(root,...file.split('/')),stat=await lstat(absolute);
    if(!absolute.startsWith(root)||!stat.isFile()||stat.isSymbolicLink()){report(file,'link-or-nonfile');continue;}
    content=await readFile(absolute,'utf8');
  }
  if(content.includes('\0')){report(file,'binary-file');continue;}
  // JSON/JS escape sequences must not hide a literal local profile path.
  const normalized=content.replace(/\\{2,}/g,'\\').replace(/\\u([0-9a-f]{4})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16))).replaceAll(publicOwner,'<public-repository-owner>');
  const lines=normalized.split(/\r?\n/);
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    for(const [name,pattern] of rules)if(pattern.test(line))report(file,name,i+1);
    if(identities.some(pattern=>pattern.test(line)))report(file,'local-user-or-machine',i+1);
    for(const match of line.matchAll(/[a-z]:[\\/]Users[\\/]([^\\/\s"'<>`]+)/gi))if(!['your-name','your_name','example','example-user','public','default'].includes(match[1].toLowerCase()))report(file,'literal-profile-path',i+1);
  }
}
console.log(JSON.stringify({scope:staged?'staged':'worktree',files:files.length,issues},null,2));
if(issues.length)process.exitCode=1;
