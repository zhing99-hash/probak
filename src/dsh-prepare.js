import { lstat, realpath, readdir, mkdir, open, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { withDshNativeCopy, describeDshFiles, readDshNativeHome, inspectDshInstall, runDshWorker, verifyDshRuntime, DSH_NATIVE_LIMITS } from './dsh-native.js';
import { classifyDshEntry, DSH_VERSION, DSH_LAYOUT_COMMIT } from './dsh.js';
import { stableFile, writeAll, readExact } from './file-io.js';
import { isInside, validateRelative } from './policy.js';
import { ensureSpace } from './space.js';
import { withPrivateTemp } from './temp.js';

const WORKER = fileURLToPath(new URL('./dsh-prepare-worker.cjs',import.meta.url));
const MARKER = '.awbackup-dsh-native.json', MAX_MARKER = 16 * 1024 * 1024;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = entry => entry.path;

async function absent(target) {
  try { await lstat(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('DSH 候选目标已存在；只能使用全新的独立目录');
}

export async function resolveDshPreparationTarget(snapshot, restored, target, installRoot) {
  if (!target || !restored) throw new Error('请指定恢复容器和全新的 DSH 候选目录');
  const requested = path.resolve(target), parent = await realpath(path.dirname(requested));
  validateRelative(path.basename(requested));
  const destination = path.join(parent,path.basename(requested));
  const liveRoots = [await realpath(restored), installRoot, path.join(homedir(),'.dsh'), process.env.DSH_HOME].filter(Boolean);
  const roots = [];
  for (const value of liveRoots) {
    if (!path.isAbsolute(value)) continue;
    let root = path.resolve(value);
    try { root = await realpath(root); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    roots.push(root);
  }
  // Source paths describe the other machine. Never probe them (in particular, never contact an archived UNC path).
  roots.push(...snapshot.datasets.map(entry => entry.source).filter(value => path.isAbsolute(value)).map(value => path.resolve(value)));
  for (const root of roots) {
    if (isInside(root,destination) || isInside(destination,root)) throw new Error('DSH 候选目标必须位于恢复、源数据、当前 DSH 与安装目录之外');
  }
  await absent(destination);
  return destination;
}

async function inventory(home, { marker = false } = {}) {
  const root = await lstat(home);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('DSH 候选目录无效或包含链接');
  const entries = []; let bytes = 0;
  async function visit(directory, prefix = '') {
    for (const name of (await readdir(directory)).sort()) {
      if (!prefix && marker && name === MARKER) continue;
      const relative = prefix ? prefix + '/' + name : name;
      validateRelative(relative);
      const file = path.join(directory,name), stat = await lstat(file);
      const kind = stat.isDirectory() ? 'directory' : 'file';
      if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw new Error('DSH 候选文件包含链接或特殊类型');
      const role = classifyDshEntry(relative,kind);
      if (!role || role.role === 'session-log' && role.generation !== 4) throw new Error('DSH 候选目录含有非当前日志、配置或未知文件');
      if (entries.length >= 100000) throw new Error('DSH 候选条目超出上限');
      if (kind === 'directory') { entries.push({path:relative,kind}); await visit(file,relative); }
      else {
        bytes += stat.size;
        if (bytes > DSH_NATIVE_LIMITS.maxStage) throw new Error('DSH 候选数据超过 128 MiB');
        const metadata = await stableFile(file,{maxBytes:DSH_NATIVE_LIMITS.maxStage});
        if (role.digest && role.digest !== metadata.sha256) throw new Error('DSH 候选附件摘要不匹配');
        entries.push({path:relative,kind,...metadata});
      }
    }
  }
  await visit(home);
  entries.sort((a,b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  return entries;
}

async function mappedDirectories(project, mappings) {
  if (typeof project !== 'string' || !/^[a-z]:[\\/]/i.test(project)) throw new Error('DSH 候选准备仅支持本地盘符上的恢复项目，不访问状态文件中的 UNC 项目');
  if (!path.isAbsolute(project || '') || await realpath(project) !== project) throw new Error('恢复项目路径发生变化或不规范');
  for (const mapping of mappings) {
    if (typeof mapping.target !== 'string' || !path.isAbsolute(mapping.target) || !isInside(project,mapping.target)) throw new Error('映射后的工作目录不在恢复项目内');
    let current = project;
    const relative = path.relative(project,mapping.target);
    for (const segment of ['',...(relative ? relative.split(path.sep) : [])]) {
      current = path.join(current,segment);
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('映射后的工作目录不存在、不是目录或包含链接');
    }
  }
}

async function writeNew(file, value) {
  const output = await open(file,'wx',0o600);
  try { await writeAll(output,Buffer.from(value)); await output.sync(); } finally { await output.close(); }
}

async function readState(home) {
  const file = path.join(home,MARKER), stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MARKER) throw new Error('DSH 候选状态类型或大小无效');
  const handle = await open(file,'r');
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw new Error('DSH 候选状态正在变化');
    try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readExact(handle,stat.size,0))); }
    catch { throw new Error('DSH 候选状态无法解析或准备未完成'); }
  } finally { await handle.close(); }
}

async function publishCandidate(home, entries, payload, token, reading) {
  const target = payload.target, runId = randomUUID();
  const incomplete = {format:'deepseek-harness-native-v1',status:'incomplete',runId};
  const complete = {...incomplete,status:'complete',plan:payload,planToken:token,reading};
  const serialized = JSON.stringify(complete,null,2);
  if (Buffer.byteLength(serialized) > MAX_MARKER) throw new Error('DSH 候选状态超过大小上限');
  await ensureSpace(path.dirname(target),entries.reduce((sum,e) => sum+(e.size||0),0)+Buffer.byteLength(serialized));
  await mkdir(target,{mode:0o700});
  const owned = await lstat(target);
  try {
    await writeNew(path.join(target,MARKER),JSON.stringify(incomplete));
    for (const entry of entries) {
      const destination = path.join(target,...entry.path.split('/'));
      // Recheck every destination ancestor before copying, including the candidate root.
      let current = target;
      for (const segment of ['',...entry.path.split('/').slice(0,-1)]) {
        current = path.join(current,segment);
        const stat = await lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('DSH 候选路径被替换或包含链接');
        if (current === target && (stat.dev !== owned.dev || stat.ino !== owned.ino)) throw new Error('DSH 候选根目录被替换');
      }
      if (entry.kind === 'directory') { await mkdir(destination,{mode:0o700}); continue; }
      const metadata = await stableFile(path.join(home,...entry.path.split('/')),{destination,maxBytes:entry.size});
      if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('DSH 候选文件在发布时发生变化');
    }
    if (digest(await inventory(target,{marker:true})) !== digest(entries)) throw new Error('DSH 候选发布后内容不一致');
    const state = await readState(target);
    if (digest(state) !== digest(incomplete)) throw new Error('DSH 候选状态被其他操作修改');
    const temporary = path.join(target,'.awbackup-dsh-state-'+runId+'.tmp');
    await writeNew(temporary,serialized);
    await rename(temporary,path.join(target,MARKER));
  } catch (error) { throw new Error('DSH 候选目录准备未完成；保留现场且不覆盖源数据。原因：'+error.message); }
}

async function stagePreparation(prepared, options) {
  if (options.target) await absent(path.resolve(options.target));
  return withDshNativeCopy(prepared,{...options,preparation:true},async context => {
    const { temporary, runtime, request, layout, report, verifyInputs } = context, snapshot = prepared.snapshot;
    const target = await resolveDshPreparationTarget(snapshot,options.restored,options.target,runtime.root);
    const project = await realpath(path.join(options.restored,'project')), outputHome = path.join(temporary,'candidate');
    await mkdir(outputHome,{mode:0o700});
    for (const entry of layout.files.filter(e => classifyDshEntry(e.path,e.kind).role === 'attachment')) {
      const destination = path.join(outputHome,...entry.path.split('/'));
      await mkdir(path.dirname(destination),{recursive:true});
      const metadata = await stableFile(path.join(context.home,...entry.path.split('/')),{destination,maxBytes:entry.size});
      if (metadata.size !== entry.size || metadata.sha256 !== entry.sha256) throw new Error('DSH 候选附件副本与快照不符');
    }
    const mapped = await runDshWorker(runtime,WORKER,{...request,outputHome,projectTarget:project},temporary);
    if (mapped.contentPreserved !== true || !Array.isArray(mapped.mappings) || !mapped.mappings.length || mapped.mappings.length > 1000) throw new Error('DSH 转换未返回完整映射证据');
    await mappedDirectories(project,mapped.mappings);
    const entries = await inventory(outputHome), outputLayout = describeDshFiles(entries);
    const checked = await readDshNativeHome(runtime,outputHome,outputLayout,project,temporary,{preparation:true,mappedProject:true});
    if (digest(checked.report) !== digest(mapped.report)) throw new Error('DSH 候选独立回读报告不一致');
    for (const name of ['sessions','events','userMessages','assistantMessages','fileReferences','imageReferences','fileAliases']) {
      if (checked.report[name] !== report[name]) throw new Error('DSH 转换后的事件、消息或附件数量发生变化');
    }
    const payload = {format:'deepseek-harness-prepare-plan-v1',snapshotId:snapshot.id,snapshotDigest:digest(snapshot),target,project,
      sourceProject:request.projectSource,runtimeVersion:runtime.version,runtimeCommit:runtime.commit,
      runtimeFiles:runtime.files.map(({size,sha256}) => ({size,sha256})),compression:layout.compression,
      mappings:mapped.mappings,mappedFields:mapped.mappedFields,sourceHistorySha256:report.historySha256,preparedHistorySha256:checked.report.historySha256,entries};
    const planToken = digest(payload);
    const plan = {status:'dsh-prepare-plan',snapshotId:snapshot.id,target,project,runtimeVersion:runtime.version,runtimeCommit:runtime.commit,
      compression:layout.compression,planToken,mappedFields:mapped.mappedFields,mappings:mapped.mappings,
      files:entries.filter(e => e.kind === 'file').length,bytes:entries.reduce((sum,e) => sum+(e.size||0),0),sessions:report.sessions,events:report.events,
      historicalLogsKeptInArchive:layout.files.filter(e => classifyDshEntry(e.path,e.kind).role === 'session-log').length-layout.sessions.length,
      contentPreserved:true,nativeResume:'unverified',limitations:['仅新目录候选；项目使用现有恢复容器的 project，不再复制项目。',
        '只改写会话头部和 working-directory/change 的 cwd；消息文字、工具参数、其他路径及配置不改写。',
        '候选仅包含当前 v4 日志和全部纳入附件；所有原始代际仍保留在加密包与恢复容器。',
        '未启动 Host、模型或用户插件；尚未验证客户端侧栏、续聊与外部依赖。']};
    if (options.apply && options.expectedPlan !== planToken) throw new Error('DSH 准备计划与已预览标识不一致；请重新预览');
    await verifyInputs();
    if (await resolveDshPreparationTarget(snapshot,options.restored,options.target,runtime.root) !== target) throw new Error('DSH 候选父目录发生变化');
    await mappedDirectories(project,mapped.mappings);
    if (!options.apply) return plan;
    await publishCandidate(outputHome,entries,payload,planToken,checked.report);
    return {...plan,status:'dsh-native-prepared',reading:checked.report};
  });
}

export function planDshPreparation(prepared, options) { return stagePreparation(prepared,{...options,apply:false}); }
export function prepareDshNative(prepared, options) {
  if (!options.apply || !/^[0-9a-f]{64}$/.test(options.expectedPlan || '')) throw new Error('请先预览 dsh-prepare-plan，提供 --expected-plan 和 --apply');
  return stagePreparation(prepared,options);
}

export async function withDshPreparedCopy({ home, install }, callback) {
  if (!home) throw new Error('请指定已准备的 DSH 候选目录');
  const stat = await lstat(home);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('DSH 候选根目录无效或含链接');
  const root = await realpath(home), state = await readState(root), plan = state.plan;
  if (state.format !== 'deepseek-harness-native-v1' || state.status !== 'complete' || !plan || plan.format !== 'deepseek-harness-prepare-plan-v1' ||
      plan.target !== root || plan.runtimeVersion !== DSH_VERSION || plan.runtimeCommit !== DSH_LAYOUT_COMMIT || digest(plan) !== state.planToken ||
      !Array.isArray(plan.mappings) || plan.mappings.length < 1 || plan.mappings.length > 1000 || !Array.isArray(plan.entries)) throw new Error('DSH 候选未完成或状态/路径已改变');
  const entries = await inventory(root,{marker:true});
  if (digest(entries) !== digest(plan.entries)) throw new Error('DSH 候选文件已改变或存在额外文件');
  await mappedDirectories(plan.project,plan.mappings);
  const runtime = await inspectDshInstall(install);
  if (digest(runtime.files.map(({size,sha256}) => ({size,sha256}))) !== digest(plan.runtimeFiles)) throw new Error('DSH 当前安装字节与准备时不一致');
  return withPrivateTemp(async temporary => {
    const copy = path.join(temporary,'candidate-copy');
    for (const entry of entries) {
      const destination = path.join(copy,...entry.path.split('/'));
      if (entry.kind === 'directory') { await mkdir(destination,{recursive:true}); continue; }
      await mkdir(path.dirname(destination),{recursive:true});
      const metadata = await stableFile(path.join(root,...entry.path.split('/')),{destination,maxBytes:entry.size});
      if (metadata.sha256 !== entry.sha256) throw new Error('DSH 候选读取期间发生变化');
    }
    const { report, request } = await readDshNativeHome(runtime,copy,describeDshFiles(entries),plan.project,temporary,{preparation:true,mappedProject:true});
    if (report.historySha256 !== plan.preparedHistorySha256 || digest(report) !== digest(state.reading)) throw new Error('DSH 候选回读历史与准备时不一致');
    const result = await callback({ runtime, temporary, copy, entries, plan, reading: report, request, root });
    await verifyDshRuntime(runtime);
    if (digest(await inventory(root,{marker:true})) !== digest(entries) || digest(await readState(root)) !== digest(state)) throw new Error('DSH 候选在检查期间发生变化');
    await mappedDirectories(plan.project,plan.mappings);
    return result;
  });
}

export function checkDshPrepared(options) {
  return withDshPreparedCopy(options,async ({root,plan,reading}) => ({status:'dsh-prepared-read-passed',home:root,project:plan.project,...reading,nativeResume:'unverified',
    limitations:['仅候选文件和映射目录的当前一致性检查；本地状态文件不是签名或加密包认证。','项目文件可后续编辑，本检查不把项目内容锁定为旧快照；未启动 Host 或模型。']}));
}
