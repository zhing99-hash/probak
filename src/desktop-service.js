import path from 'node:path';
import { createHash } from 'node:crypto';
import { createStreamBackup, withOpenedPackage } from './stream-package.js';
import { restorePlan, restoreSnapshot } from './restore.js';
import { initializeSync, syncStatus, syncPlan, exportSync, importSync } from './project-sync.js';
import { checkEnvironment } from './environment-check.js';
import { listTempWorkspaces } from './temp.js';
import { summarizeWorkbuddy } from './workbuddy.js';
import { summarizeDsh } from './dsh.js';
import { planDshPreparation, prepareDshNative, checkDshPrepared } from './dsh-prepare.js';
import { checkDshClient } from './dsh-host.js';
import { checkDshResume, checkDshProject } from './dsh-resume.js';

// This is a local application boundary, not an HTTP server or an arbitrary CLI runner.
const OPERATIONS = new Set(['backup', 'dsh-backup', 'restore-preview', 'restore', 'sync-init', 'sync-status',
  'sync-export', 'sync-preview', 'sync-import', 'environment-check', 'workbuddy-report', 'dsh-report',
  'dsh-prepare-preview', 'dsh-prepare', 'dsh-candidate-check']);
const DSH_CHECKS = new Map([['files',checkDshPrepared],['client',checkDshClient],['resume',checkDshResume],['project',checkDshProject]]);
const text = (value, name, required = true) => {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 32768 || /[\x00-\x1f]/.test(value)) throw new Error(`请填写有效的${name}`);
  return value;
};
const stopped = (request) => { if (request.quiescent !== true) throw new Error('请先停止所选目录的写入，并勾选确认'); };
const secret = (request, confirm = false) => {
  const password = text(request.password, '密码');
  if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 1024) throw new Error('密码需至少 12 个字符，且不超过 1024 字节');
  if (confirm && request.confirmPassword !== password) throw new Error('两次密码不一致');
  return password;
};
const size = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
const describeChanges = (changes = []) => changes.map((change) => `${({ add: '新增', modify: '修改', delete: '删除' })[change.action] || change.action}  ${change.path}`);

function tokenFor(operation, snapshot, plan, workspace) {
  // Include authenticated file hashes, not just a snapshot ID or a file count.
  const metadata = { ...snapshot, entries: snapshot.entries.map(({ content, ...entry }) => entry) };
  return createHash('sha256').update(JSON.stringify({ operation, metadata, plan, workspace })).digest('hex');
}

function confirmPlan(request, token) {
  if (request.approved !== true) throw new Error('请先审阅预览并确认执行');
  if (typeof request.previewToken !== 'string' || request.previewToken !== token) throw new Error('备份包、目标或项目状态与预览不一致；请重新预览');
}

function render(operation, result) {
  if (operation === 'dsh-prepare-preview' || operation === 'dsh-prepare') return [
    operation === 'dsh-prepare-preview' ? 'DSH 候选预览已通过，请审阅路径映射后创建' : '已创建独立 DSH 候选，并完成原生回读',
    `候选目录：${result.target}`, `关联项目：${result.project}`, `会话：${result.sessions} 个；事件：${result.events} 条；文件：${result.files} 个`,
    `工作目录字段映射：${result.mappedFields} 处`, ...result.mappings.map(item => `${item.source} → ${item.target}`),
    '独立候选尚未接管真实助手。完整客户端、真实模型及完整状态多机同步仍待验收。'].join('\r\n');
  if (operation === 'dsh-candidate-check') {
    const titles={'dsh-prepared-read-passed':'候选文件与路径一致性检查通过','dsh-client-read-passed':'官方客户端读取兼容性检查通过',
      'dsh-offline-resume-passed':'两进程本地模拟续聊检查通过','dsh-offline-project-passed':'受控项目文本及重新备份恢复检查通过'};
    return [titles[result.status] || result.status, `候选目录：${result.home}`,
      result.sessions===undefined?`原始事件：${result.originalEvents} 条；独立进程：${result.phases.length} 个`:`会话：${result.sessions} 个；事件：${result.events} 条`,
      result.projectFile?`选定项目文本：${result.projectFile}`:'',result.roundtrip?`项目产物与会话的加密备份、恢复及原生读取已通过；产物 ${result.artifact.bytes} 字节。`:'',
      '检查使用临时副本，原候选与项目不写入。模拟检查使用本地模型；完整客户端、真实模型、技能/MCP 和完整状态多机同步仍待验收。'].filter(Boolean).join('\r\n');
  }
  if (operation === 'backup' || operation === 'dsh-backup' || operation === 'sync-export') return [result.status, `备份包：${result.output}`,
    result.files === undefined ? '' : `文件：${result.files} 个，共 ${size(result.bytes)}`,
    result.excluded ? `排除项：${result.excluded.length} 个；可在详情中查看` : '', result.note || '', ...(result.limitations || [])].filter(Boolean).join('\r\n');
  if (operation === 'restore-preview' || operation === 'restore') return [result.status || '恢复预览已通过', `目标：${result.target}`,
    `文件：${result.files} 个，共 ${size(result.bytes)}`, `数据集：${result.datasets.join('、')}`, result.mode,
    `排除项：${result.excluded} 个`, result.report ? `迁移说明：${result.report}` : '', ...(result.limitations || [])].filter(Boolean).join('\r\n');
  if (operation === 'sync-preview') return [({ ready: '可以导入，请审阅以下变更', blocked: '导入已阻止', duplicate: '重复包，无需导入' })[result.status] || result.status,
    '范围：仅项目文件，不含助手对话及全局环境', `传入包：${result.incoming}`, `文件删除：${result.deletions} 个`,
    ...(result.reasons || []), ...describeChanges(result.changes), result.directoryPolicy].join('\r\n');
  if (operation === 'sync-status' || operation === 'sync-import') return [result.status, result.workspace ? `目录：${result.workspace}` : '',
    result.runId ? `任务：${result.runId}` : '', result.baseline ? `基线：${result.baseline}` : '',
    ...describeChanges(result.localChanges || result.changes), result.note || '', result.history ? `回滚副本：${result.history}` : ''].filter(Boolean).join('\r\n');
  if (operation === 'environment-check') return [result.status, '', '技能', ...result.skills.map((item) => `${item.name}：${item.status}`), '',
    'MCP', ...result.mcp.flatMap((item) => [`${item.name}：${item.status}`, `  ${item.launcher}`, ...item.variables.map((v) => `  ${v.name}：${v.status}`)]), '',
    '运行环境', ...result.runtimes.map((item) => `${item.kind}：${item.status}`), '', ...(result.limitations || [])].join('\r\n');
  if (operation === 'workbuddy-report') return [`WorkBuddy 归档报告（版本声明：${result.sourceVersion}，尚未原生导入）`,
    `文件：${result.files} 个，共 ${size(result.bytes)}`, `数据库快照：${result.databaseSnapshots} 个`,
    `会话 JSONL 候选：${result.transcriptCandidates} 个（未解析正文）`, `未知表：${result.database.unrecognizedTables} 个（保留原样）`,
    `排除项：${result.excluded} 个`, result.coverageNote, ...result.limitations].join('\r\n');
  if (operation === 'dsh-report') return [`DeepSeek Harness 归档报告（版本声明：${result.sourceVersion}，尚未原生导入）`,
    `文件：${result.files} 个，共 ${size(result.bytes)}`, `会话目录：${result.sessionDirectories} 个；代际：${result.generations.join('、')}`,
    `原始日志：${result.rawLogs} 个；压缩日志：${result.compressedLogs} 个（均未解码）`,
    `本地附件对象：${result.attachmentObjects} 个；文件名别名：${result.attachmentAliases} 个`,
    `排除项：${result.excluded} 个`, result.coverageNote, ...result.limitations].join('\r\n');
  return [result.status, result.workspace ? `目录：${result.workspace}` : '', '仅建立项目文件轮换基线；其他电脑需用同一初始包分别恢复和初始化。'].filter(Boolean).join('\r\n');
}

export async function executeDesktopRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || !OPERATIONS.has(request.operation)) throw new Error('不支持的桌面操作');
  const operation = request.operation;
  const workspace = operation.startsWith('sync-') ? text(request.workspace, '恢复容器目录') : undefined;
  let result, previewToken, canApply = false;
  if (operation === 'dsh-candidate-check') {
    const check = DSH_CHECKS.get(request.checkKind);
    if (!check) throw new Error('请选择支持的 DSH 检查内容');
    result = await check({home:text(request.home,'DSH 候选目录'),install:text(request.dshInstall,'DSH 安装目录'),
      ...(request.checkKind==='project'?{projectFile:text(request.projectFile,'项目内文本相对路径')}:{})});
  } else if (operation === 'backup' || operation === 'dsh-backup') {
    stopped(request);
    const password = secret(request, true);
    const { snapshot, output } = await createStreamBackup({ project: text(request.project, '项目目录'),
      skills: text(request.skills, '技能目录', false), codexHome: text(request.codexHome, 'Codex 目录', false),
      workbuddyHome: text(request.workbuddyHome, 'WorkBuddy 目录', false), workbuddyVersion: text(request.workbuddyVersion, 'WorkBuddy 版本', false),
      dshHome: text(request.dshHome, 'DSH 目录', operation === 'dsh-backup'), dshVersion: text(request.dshVersion, 'DSH 版本', false),
      mcpConfig: text(request.mcpConfig, 'MCP 配置文件', false), output: text(request.output, '输出包路径'), quiescent: true }, password);
    result = { status: '已生成并校验加密备份包', output, files: snapshot.entries.filter((e) => e.kind === 'file').length,
      bytes: snapshot.totalBytes, excluded: snapshot.excluded, limitations: snapshot.limitations };
  } else if (operation === 'sync-status') result = await syncStatus({ workspace });
  else if (operation === 'sync-export') {
    stopped(request);
    result = await exportSync({ workspace, output: text(request.output, '输出包路径'), quiescent: true }, secret(request, true));
  } else {
    const password = secret(request);
    const packageFile = text(request.packageFile, '备份包路径');
    if (['restore', 'sync-init', 'sync-import', 'dsh-prepare'].includes(operation)) stopped(request);
    if (operation === 'dsh-prepare') {
      if (request.approved !== true) throw new Error('请先审阅 DSH 预览并确认创建');
      if (!/^[0-9a-f]{64}$/.test(request.previewToken || '')) throw new Error('请重新预览 DSH 候选与路径映射');
    }
    result = await withOpenedPackage(packageFile, password, async (prepared) => {
      if (operation === 'dsh-prepare-preview' || operation === 'dsh-prepare') {
        const options={restored:text(request.restored,'已恢复容器目录'),target:text(request.target,'全新 DSH 候选目录'),install:text(request.dshInstall,'DSH 安装目录')};
        if (operation === 'dsh-prepare') return prepareDshNative(prepared,{...options,apply:true,expectedPlan:request.previewToken});
        const plan=await planDshPreparation(prepared,options);previewToken=plan.planToken;canApply=true;return plan;
      }
      if (operation === 'workbuddy-report') return summarizeWorkbuddy(prepared.snapshot);
      if (operation === 'dsh-report') return summarizeDsh(prepared.snapshot);
      if (operation === 'environment-check') return checkEnvironment(prepared.snapshot, { targetSkills: text(request.targetSkills, '目标技能目录', false) });
      if (operation === 'sync-init') {
        if (request.approved !== true) throw new Error('请确认建立项目轮换基线');
        return initializeSync(prepared, { workspace, quiescent: true });
      }
      if (operation === 'restore-preview' || operation === 'restore') {
        const plan = await restorePlan(prepared.snapshot, text(request.target, '全新目标目录'));
        previewToken = tokenFor('restore', prepared.snapshot, plan);
        if (operation === 'restore-preview') { canApply = true; return plan; }
        confirmPlan(request, previewToken);
        return restoreSnapshot(prepared.snapshot, request.target, { apply: true, writeEntry: prepared.writeEntry });
      }
      const plan = await syncPlan(prepared, { workspace });
      previewToken = tokenFor('sync-import', prepared.snapshot, plan, path.resolve(workspace));
      if (operation === 'sync-preview') { canApply = plan.status === 'ready'; return plan; }
      confirmPlan(request, previewToken);
      if (plan.status !== 'ready') throw new Error('当前计划不可导入，请查看阻止原因');
      if (plan.deletions && request.allowDelete !== true) throw new Error('计划包含删除，请审阅后明确确认');
      return importSync(prepared, { workspace, apply: true, quiescent: true, allowDelete: request.allowDelete === true, expectedPlan: plan });
    });
  }
  const temporary = await listTempWorkspaces();
  const warning = temporary.length ? '\r\n\r\n检测到暂存目录，可能含明文或属于其他任务；请用 CLI temp-status 检查，不要直接删除。' : '';
  return { ok: true, operation, summary: render(operation, result) + warning, result, previewToken, canApply, deletions: result.deletions || 0 };
}
