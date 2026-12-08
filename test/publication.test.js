import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,copyFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

async function fixture(t){
  const base=path.resolve(tmpdir()),root=await mkdtemp(path.join(base,'probak-publication-'));
  t.after(async()=>{
    assert.equal(path.dirname(root),base);
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(path.join(root,'scripts'));
  await copyFile(fileURLToPath(new URL('../scripts/check-publication.js',import.meta.url)),path.join(root,'scripts/check-publication.js'));
  await writeFile(path.join(root,'package.json'),JSON.stringify({type:'module',repository:{url:'https://github.com/public-owner/probak.git'}}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
  git('init','-q');
  const write=(file,text)=>writeFile(path.join(root,file),text);
  const scan=(...args)=>{
    const result=spawnSync(process.execPath,['scripts/check-publication.js',...args],{cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,USERNAME:'private[operator]',COMPUTERNAME:'private-station',USERDOMAIN:'WORKGROUP'}});
    assert.equal(result.error,undefined);
    assert.equal(result.stderr,'');
    return {...result,report:JSON.parse(result.stdout)};
  };
  return {git,write,scan};
}

test('publication audit allows generic examples and the declared public repository owner',async t=>{
  const {write,scan}=await fixture(t);
  await write('README.md','Public project. Example: '+['C:','Users','your-name','project'].join('\\'));
  const result=scan();
  assert.equal(result.status,0);
  assert.deepEqual(result.report.issues,[]);
});

test('publication audit reports identity and credential locations without echoing values',async t=>{
  const {write,scan}=await fixture(t);
  const secret='gh'+'p_'+'a'.repeat(30);
  await write('README.md','private[operator]\nprivate-station\n'+secret+'\n'+['C:','Users','private-person','project'].join('\\'));
  const result=scan();
  assert.equal(result.status,1);
  const rules=new Set(result.report.issues.map(issue=>issue.rule));
  for(const rule of ['local-user-or-machine','github-token','literal-profile-path'])assert.ok(rules.has(rule));
  for(const value of [secret,'private[operator]','private-station','private-person'])assert.ok(!result.stdout.includes(value));
});

test('publication audit reads staged bytes even when the working copy has been cleaned',async t=>{
  const {git,write,scan}=await fixture(t);
  await write('README.md','sk-'+'a'.repeat(30));
  git('add','.');
  await write('README.md','Clean working copy');
  assert.equal(scan().status,0);
  const staged=scan('--staged');
  assert.equal(staged.status,1);
  assert.ok(staged.report.issues.some(issue=>issue.file==='README.md'&&issue.rule==='api-key'));
});

test('publication audit rejects private artifacts and names outside the public roots',async t=>{
  const {write,scan}=await fixture(t);
  await write('scripts/auth.json','{}');
  await write('README.md.private','private note');
  const result=scan();
  assert.equal(result.status,1);
  assert.ok(result.report.issues.some(issue=>issue.file==='scripts/auth.json'&&issue.rule==='private-artifact'));
  assert.ok(result.report.issues.some(issue=>issue.file==='README.md.private'&&issue.rule==='unapproved-root'));
});
