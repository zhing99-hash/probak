#!/usr/bin/env node
import { createInventory } from './inventory.js';
import { createStreamBackup, withOpenedPackage } from './stream-package.js';
import { restorePlan, restoreSnapshot, verifyRestored } from './restore.js';
import { getPassword } from './password.js';
import { summarizePreparedCodex } from './codex.js';
import { listTempWorkspaces } from './temp.js';
import { nativePlan, prepareNative, checkNative } from './codex-native.js';
import { checkEnvironment } from './environment-check.js';
import { initializeSync, syncStatus, syncPlan, exportSync, importSync, rollbackSync, recoverSync } from './project-sync.js';
import { probeAssistants } from './assistant-probe.js';
import { summarizeWorkbuddy } from './workbuddy.js';
import { checkWorkbuddyNative } from './workbuddy-native.js';
import { checkWorkbuddyHistory } from './workbuddy-history.js';
import {planWorkbuddyPreparation,prepareWorkbuddyNative,checkWorkbuddyPrepared} from './workbuddy-prepare.js';
import { summarizeDsh } from './dsh.js';
import { checkDshNative } from './dsh-native.js';
import { planDshPreparation, prepareDshNative, checkDshPrepared } from './dsh-prepare.js';
import { checkDshHost, checkDshTransport, checkDshWebSocket, checkDshClient } from './dsh-host.js';
import { checkDshResume, checkDshProject } from './dsh-resume.js';

const usage = `用法: node src/cli.js <命令> [参数]

scan         --project <目录> [--codex-home <目录>]
adapter-probe [--workbuddy-home <目录>] [--dsh-home <目录>] 只读调查其他助手候选位置与版本
backup       --project <目录> [--skills <目录>] [--codex-home <目录>] [--workbuddy-home <目录> --workbuddy-version 5.12.3] [--dsh-home <目录> --dsh-version 0.2.2-rc.5] [--mcp-config <仅提取清单的 JSON/TOML>] --output <包路径> --quiescent
inspect      --package <包路径>
codex-report --package <包路径>
workbuddy-report --package <包路径> 只报告归档范围与结构指纹；不验证原生续接
workbuddy-check --package <包路径> --restored <恢复容器> --workbuddy-install <可信固定版本目录> 临时副本只读索引与会话元数据，不初始化/续聊
workbuddy-history-check 同上，官方 readSession 逐条读取有限平面文本历史，不激活 Agent 或模型
workbuddy-prepare-plan --package <包> --restored <恢复容器> --target <新候选目录> --workbuddy-install <可信固定版本目录>
workbuddy-prepare 同上，追加 --expected-plan <预览 planToken> --apply --quiescent
workbuddy-prepared-check --home <已准备候选目录> --workbuddy-install <可信固定版本目录>
dsh-report   --package <包路径> 只报告代际、压缩文件与附件数量；不解码日志
dsh-check    --package <包路径> --restored <恢复容器> --dsh-install <可信安装目录> 同版模块在临时副本读取 v4；不续聊
dsh-prepare-plan --package <包> --restored <恢复容器> --target <新 DSH 候选目录> --dsh-install <可信安装目录>
dsh-prepare      同上，追加 --expected-plan <预览 planToken> --apply
dsh-prepared-check --home <已准备候选目录> --dsh-install <可信安装目录>
dsh-host-check --home <已准备候选目录> --dsh-install <可信安装目录> 受控 Host 服务读取；不激活 Agent
dsh-transport-check --home <已准备候选目录> --dsh-install <可信安装目录> 临时本机 HTTP 与 Gateway 权限校验
dsh-websocket-check --home <已准备候选目录> --dsh-install <可信安装目录> 被动流快照、状态及重连检查
dsh-client-check --home <已准备候选目录> --dsh-install <可信安装目录> 官方 Node 客户端与生成式接口读取检查
dsh-resume-check --home <单会话候选目录> --dsh-install <可信安装目录> 临时副本两次本地模拟续聊，不调用真实模型
dsh-project-check --home <单会话候选目录> --dsh-install <可信安装目录> --project-file <项目内相对路径> 临时文本读写、重新备份恢复检查
environment-report --package <包路径>
environment-check  --package <包路径> [--target-skills <目标技能根目录>]
restore-plan --package <包路径> --target <新目录>
restore      --package <包路径> --target <新目录> --apply
verify       --package <包路径> --target <恢复目录>
temp-status  检查暂存目录；不会自动删除
codex-prepare-plan --package <包> --restored <已恢复目录> --target <新 Codex 目录> --session <UUID> [--codex-bin <程序>]
codex-prepare      同上，追加 --apply
codex-check       --home <已准备目录> --session <UUID> [--codex-bin <程序>]
sync-init    --package <初始包> --workspace <恢复目录> --quiescent
sync-status  --workspace <恢复目录>
sync-export  --workspace <恢复目录> --output <包路径> --quiescent
sync-plan    --package <轮换包> --workspace <恢复目录>
sync-import  --package <轮换包> --workspace <恢复目录> --apply --quiescent [--allow-delete]
sync-rollback --workspace <恢复目录> --run <任务 UUID> --apply --quiescent
sync-recover  --workspace <恢复目录> --run <任务 UUID> --apply --quiescent

密码默认隐藏输入；自动化可用 --password-stdin，从标准输入读取一行后关闭输入。
备份需要 12 字符以上密码；请停止源目录写入后用 --quiescent 明确确认。
普通恢复仅创建新目录；项目轮换只更新已管理目录中的纳入文件，不同步助手运行数据或安装技能。
清单和导入后的说明包含本机路径，请妥善保存。`;

const COMMANDS = {
  'adapter-probe': { values: ['workbuddy-home', 'dsh-home'], flags: [], required: [] },
  scan: { values: ['project', 'codex-home'], flags: [], required: ['project'] },
  backup: { values: ['project', 'skills', 'codex-home', 'workbuddy-home', 'workbuddy-version', 'dsh-home', 'dsh-version', 'mcp-config', 'output'], flags: ['quiescent', 'password-stdin'], required: ['project', 'output'] },
  inspect: { values: ['package'], flags: ['password-stdin'], required: ['package'] },
  'codex-report': { values: ['package'], flags: ['password-stdin'], required: ['package'] },
  'workbuddy-report': { values: ['package'], flags: ['password-stdin'], required: ['package'] },
  'workbuddy-check': { values: ['package','restored','workbuddy-install'], flags: ['password-stdin'], required: ['package','restored','workbuddy-install'] },
  'workbuddy-history-check': { values: ['package','restored','workbuddy-install'], flags: ['password-stdin'], required: ['package','restored','workbuddy-install'] },
  'workbuddy-prepare-plan': { values: ['package','restored','target','workbuddy-install'], flags: ['password-stdin'], required: ['package','restored','target','workbuddy-install'] },
  'workbuddy-prepare': { values: ['package','restored','target','workbuddy-install','expected-plan'], flags: ['password-stdin','apply','quiescent'], required: ['package','restored','target','workbuddy-install','expected-plan'] },
  'workbuddy-prepared-check': { values: ['home','workbuddy-install'], flags: [], required: ['home','workbuddy-install'] },
  'dsh-report': { values: ['package'], flags: ['password-stdin'], required: ['package'] },
  'dsh-check': { values: ['package', 'restored', 'dsh-install'], flags: ['password-stdin'], required: ['package', 'restored', 'dsh-install'] },
  'dsh-prepare-plan': { values: ['package','restored','target','dsh-install'], flags: ['password-stdin'], required: ['package','restored','target','dsh-install'] },
  'dsh-prepare': { values: ['package','restored','target','dsh-install','expected-plan'], flags: ['password-stdin','apply'], required: ['package','restored','target','dsh-install','expected-plan'] },
  'dsh-prepared-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-host-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-transport-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-websocket-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-client-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-resume-check': { values: ['home','dsh-install'], flags: [], required: ['home','dsh-install'] },
  'dsh-project-check': { values: ['home','dsh-install','project-file'], flags: [], required: ['home','dsh-install','project-file'] },
  'environment-report': { values: ['package'], flags: ['password-stdin'], required: ['package'] },
  'environment-check': { values: ['package', 'target-skills'], flags: ['password-stdin'], required: ['package'] },
  'restore-plan': { values: ['package', 'target'], flags: ['password-stdin'], required: ['package', 'target'] },
  restore: { values: ['package', 'target'], flags: ['apply', 'password-stdin'], required: ['package', 'target'] },
  verify: { values: ['package', 'target'], flags: ['password-stdin'], required: ['package', 'target'] },
  'temp-status': { values: [], flags: [], required: [] },
  'codex-prepare-plan': { values: ['package', 'restored', 'target', 'session', 'codex-bin'], flags: ['password-stdin'], required: ['package', 'restored', 'target', 'session'] },
  'codex-prepare': { values: ['package', 'restored', 'target', 'session', 'codex-bin'], flags: ['apply', 'password-stdin'], required: ['package', 'restored', 'target', 'session'] },
  'codex-check': { values: ['home', 'session', 'codex-bin'], flags: [], required: ['home', 'session'] },
  'sync-init': { values: ['package', 'workspace'], flags: ['quiescent', 'password-stdin'], required: ['package', 'workspace'] },
  'sync-status': { values: ['workspace'], flags: [], required: ['workspace'] },
  'sync-export': { values: ['workspace', 'output'], flags: ['quiescent', 'password-stdin'], required: ['workspace', 'output'] },
  'sync-plan': { values: ['package', 'workspace'], flags: ['password-stdin'], required: ['package', 'workspace'] },
  'sync-import': { values: ['package', 'workspace'], flags: ['quiescent', 'apply', 'allow-delete', 'password-stdin'], required: ['package', 'workspace'] },
  'sync-rollback': { values: ['workspace', 'run'], flags: ['quiescent', 'apply'], required: ['workspace', 'run'] },
  'sync-recover': { values: ['workspace', 'run'], flags: ['quiescent', 'apply'], required: ['workspace', 'run'] }
};

function parse(args) {
  const command = args.shift();
  if (!Object.hasOwn(COMMANDS, command)) throw new Error('未知命令');
  const rule = COMMANDS[command];
  const options = {};
  while (args.length) {
    const arg = args.shift();
    if (!arg.startsWith('--')) throw new Error('参数必须以 -- 开头');
    const name = arg.slice(2);
    if (Object.hasOwn(options, name)) throw new Error(`重复参数: ${arg}`);
    if (rule.flags.includes(name)) options[name] = true;
    else if (rule.values.includes(name) && args.length && !args[0].startsWith('--')) options[name] = args.shift();
    else throw new Error(`参数无效: ${arg}`);
  }
  for (const name of rule.required) if (!options[name]) throw new Error(`请提供 --${name}`);
  return { command, options };
}

async function main(args) {
  if (args.length === 0 || args.includes('--help') || args[0] === '-h') { console.log(usage); return; }
  const { command, options } = parse(args);
  const temporary = await listTempWorkspaces();
  if (command !== 'temp-status' && temporary.length) process.stderr.write('检测到暂存目录，可能来自其他任务或上次中断；可用 temp-status 检查。\n');
  let result;
  if (command === 'temp-status') {
    result = { directories: temporary, note: '可能包含明文；确认无任务使用后再手动清理，不自动删除。' };
  } else if (command === 'codex-check') {
    result = await checkNative({ home: options.home, session: options.session, executable: options['codex-bin'] });
  } else if (command === 'workbuddy-prepared-check') {
    result=await checkWorkbuddyPrepared({home:options.home,install:options['workbuddy-install']});
  } else if (command === 'dsh-prepared-check') {
    result = await checkDshPrepared({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-host-check') {
    result = await checkDshHost({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-transport-check') {
    result = await checkDshTransport({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-websocket-check') {
    result = await checkDshWebSocket({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-client-check') {
    result = await checkDshClient({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-resume-check') {
    result = await checkDshResume({ home: options.home, install: options['dsh-install'] });
  } else if (command === 'dsh-project-check') {
    result = await checkDshProject({ home: options.home, install: options['dsh-install'], projectFile: options['project-file'] });
  } else if (command === 'scan') {
    result = await createInventory({ project: options.project, codexHome: options['codex-home'] });
  } else if (command === 'adapter-probe') {
    result = await probeAssistants({ workbuddyHome: options['workbuddy-home'], dshHome: options['dsh-home'] });
  } else if (command === 'sync-status') {
    result = await syncStatus({ workspace: options.workspace });
  } else if (command === 'sync-rollback' || command === 'sync-recover') {
    const selection = { workspace: options.workspace, runId: options.run, apply: options.apply, quiescent: options.quiescent };
    result = command === 'sync-rollback' ? await rollbackSync(selection) : await recoverSync(selection);
  } else if (command === 'sync-export') {
    if (!options.quiescent) throw new Error('请关闭项目写入程序后使用 --quiescent');
    const password = await getPassword({ stdin: options['password-stdin'], confirm: true });
    result = await exportSync({ workspace: options.workspace, output: options.output, quiescent: options.quiescent }, password);
  } else if (command === 'backup') {
    if (!options.quiescent) throw new Error('请停止源目录写入后使用 --quiescent');
    const password = await getPassword({ stdin: options['password-stdin'], confirm: true });
    const { snapshot, output } = await createStreamBackup({ project: options.project, skills: options.skills, codexHome: options['codex-home'],
      workbuddyHome: options['workbuddy-home'], workbuddyVersion: options['workbuddy-version'],
      dshHome: options['dsh-home'], dshVersion: options['dsh-version'],
      mcpConfig: options['mcp-config'], output: options.output, quiescent: options.quiescent }, password);
    result = { status: '已生成并校验加密备份包', output, snapshotId: snapshot.id, files: snapshot.entries.filter((x) => x.kind === 'file').length, bytes: snapshot.totalBytes, excluded: snapshot.excluded, limitations: snapshot.limitations };
  } else {
    if (command === 'restore' && !options.apply) throw new Error('请先查看 restore-plan；使用 --apply 执行新目录恢复');
    if (command === 'codex-prepare' && !options.apply) throw new Error('请先查看 codex-prepare-plan，再使用 --apply');
    if (command === 'dsh-prepare' && (!options.apply || !/^[0-9a-f]{64}$/.test(options['expected-plan'] || ''))) throw new Error('请先预览 dsh-prepare-plan，提供 --expected-plan 和 --apply');
    if(command==='workbuddy-prepare'&&(!options.apply||!options.quiescent||!/^[0-9a-f]{64}$/.test(options['expected-plan']||'')))throw new Error('请先预览 WorkBuddy 准备计划，提供 --expected-plan、--apply 和 --quiescent');
    if (command === 'sync-import' && !options.apply) throw new Error('请先查看 sync-plan，再使用 --apply');
    if (['sync-init', 'sync-import'].includes(command) && !options.quiescent) throw new Error('请关闭项目写入程序后使用 --quiescent');
    const password = await getPassword({ stdin: options['password-stdin'] });
    result = await withOpenedPackage(options.package, password, async (prepared) => {
      const { snapshot, writeEntry } = prepared;
      const syncSelection = { workspace: options.workspace, apply: options.apply, allowDelete: options['allow-delete'], quiescent: options.quiescent };
      if (command === 'sync-init') return initializeSync(prepared, syncSelection);
      if (command === 'sync-plan') return syncPlan(prepared, syncSelection);
      if (command === 'sync-import') return importSync(prepared, syncSelection);
      if (command === 'codex-prepare' || command === 'codex-prepare-plan') {
        const selection = { restored: options.restored, target: options.target, session: options.session, executable: options['codex-bin'], apply: options.apply };
        return command === 'codex-prepare' ? prepareNative(prepared, selection) : nativePlan(prepared, selection);
      }
      if (command === 'inspect') return { ...snapshot, entries: snapshot.entries.map(({ content, ...metadata }) => metadata) };
      if (command === 'workbuddy-report') return summarizeWorkbuddy(snapshot);
      if (command === 'workbuddy-check') return checkWorkbuddyNative(prepared,{restored:options.restored,install:options['workbuddy-install']});
      if (command === 'workbuddy-history-check') return checkWorkbuddyHistory(prepared,{restored:options.restored,install:options['workbuddy-install']});
      if(command==='workbuddy-prepare-plan'||command==='workbuddy-prepare'){
        const selection={restored:options.restored,target:options.target,install:options['workbuddy-install'],apply:options.apply,quiescent:options.quiescent,expectedPlan:options['expected-plan']};
        return command==='workbuddy-prepare-plan'?planWorkbuddyPreparation(prepared,selection):prepareWorkbuddyNative(prepared,selection);
      }
      if (command === 'dsh-report') return summarizeDsh(snapshot);
      if (command === 'dsh-check') return checkDshNative(prepared, { restored: options.restored, install: options['dsh-install'] });
      if (command === 'dsh-prepare-plan' || command === 'dsh-prepare') {
        const selection = {restored:options.restored,target:options.target,install:options['dsh-install'],apply:options.apply,expectedPlan:options['expected-plan']};
        return command === 'dsh-prepare-plan' ? planDshPreparation(prepared,selection) : prepareDshNative(prepared,selection);
      }
      if (command === 'environment-report') return snapshot.environment || { status: '本包未保存环境清单，请重新备份；未读取原电脑路径' };
      if (command === 'environment-check') return checkEnvironment(snapshot, { targetSkills: options['target-skills'] });
      if (command === 'codex-report') {
        if (!snapshot.datasets.some((root) => root.id === 'codex')) throw new Error('此备份包未包含 Codex 归档');
        return summarizePreparedCodex(prepared);
      }
      if (command === 'restore-plan') return restorePlan(snapshot, options.target);
      if (command === 'restore') return restoreSnapshot(snapshot, options.target, { apply: options.apply, writeEntry });
      return verifyRestored(snapshot, options.target);
    });
  }
  console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch((error) => { console.error(`错误: ${error.message}\n使用 --help 查看用法。`); process.exitCode = 1; });
