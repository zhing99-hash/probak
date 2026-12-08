import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { isSensitive, isInside, shouldExcludePath } from './policy.js';

const CODEX_ITEMS = [
  ['sessions', '对话文件'],
  ['archived_sessions', '归档对话'],
  ['attachments', '附件'],
  ['skills', '技能'],
  ['session_index.jsonl', '会话索引'],
  ['config.toml', '助手配置'],
  ['state_5.sqlite', '会话状态数据库'],
  ['thread_history_1.sqlite', '对话历史数据库'],
  ['memories_1.sqlite', '记忆数据库'],
];

/** Read directory metadata only. Does not read file contents or follow links. */
async function scanTree(root, { excludeRoots = [] } = {}) {
  const result = { files: 0, bytes: 0, directories: 0, excluded: [], warnings: [], databases: [] };
  async function visit(current, relative) {
    let stat;
    try { stat = await lstat(current); }
    catch (error) { result.warnings.push({ path: relative || '.', reason: `无法读取: ${error.code || '未知错误'}` }); return; }
    if (stat.isSymbolicLink()) { result.excluded.push({ path: relative || '.', reason: '链接或重解析点，未跟随' }); return; }
    if (relative && excludeRoots.some((excluded) => isInside(excluded, current))) {
      result.excluded.push({ path: relative, reason: '属于单独列出的助手数据目录' }); return;
    }
    const name = path.basename(current);
    if (shouldExcludePath(relative, stat.isDirectory())) { result.excluded.push({ path: relative, reason: isSensitive(name) ? '可能含有凭据，默认排除' : '依赖或构建缓存，默认排除' }); return; }
    if (stat.isDirectory()) {
      result.directories++;
      let entries;
      try { entries = await readdir(current); }
      catch (error) { result.warnings.push({ path: relative || '.', reason: `无法列出: ${error.code || '未知错误'}` }); return; }
      entries.sort();
      for (const entry of entries) await visit(path.join(current, entry), relative ? path.join(relative, entry) : entry);
    } else if (stat.isFile()) {
      result.files++;
      result.bytes += stat.size;
      if (/\.(sqlite|sqlite3|db)$/i.test(name)) result.databases.push(relative);
    } else result.excluded.push({ path: relative, reason: '非常规文件，未扫描' });
  }
  await visit(root, '');
  return result;
}

export async function createInventory({ project, codexHome } = {}) {
  if (!project) throw new Error('请使用 --project 指定项目目录');
  const projectRoot = path.resolve(project);
  let projectStat;
  try { projectStat = await lstat(projectRoot); } catch { throw new Error('项目目录不存在或无法读取'); }
  if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) throw new Error('项目路径必须是非链接目录');
  const canonicalProject = await realpath(projectRoot);
  const codexRoot = path.resolve(codexHome || process.env.CODEX_HOME || path.join(homedir(), '.codex'));
  let canonicalCodex = codexRoot;
  let codexRootIsLink = false;
  try {
    codexRootIsLink = (await lstat(codexRoot)).isSymbolicLink();
    if (!codexRootIsLink) canonicalCodex = await realpath(codexRoot);
  } catch { /* Missing home is reported below. */ }
  if (canonicalProject === canonicalCodex) throw new Error('项目目录不能与 Codex 数据目录相同');
  const projectScan = await scanTree(canonicalProject, { excludeRoots: isInside(canonicalProject, canonicalCodex) ? [canonicalCodex] : [] });
  const codex = [];
  for (const [name, label] of CODEX_ITEMS) {
    if (codexRootIsLink) { codex.push({ name, label, status: '根目录为链接，未扫描' }); continue; }
    const target = path.join(codexRoot, name);
    try {
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) { codex.push({ name, label, status: '未扫描链接' }); continue; }
      if (stat.isDirectory()) {
        codex.push({ name, label, status: '已发现', ...(await scanTree(target)) });
      } else if (stat.isFile()) {
        codex.push({ name, label, status: '已发现', files: 1, bytes: stat.size });
      } else codex.push({ name, label, status: '类型不支持' });
    } catch (error) {
      codex.push({ name, label, status: error.code === 'ENOENT' ? '未发现' : '无法读取' });
    }
  }
  return {
    format: 'assistant-backup-inventory-v1',
    generatedAt: new Date().toISOString(),
    mode: '只读元数据扫描；未备份、未读取文件内容',
    project: { path: canonicalProject, ...projectScan },
    codex: { path: codexRoot, items: codex, coverage: '候选位置；未识别的会话、配置及外部数据可能遗漏' },
    limitations: [
      '扫描未检测全部敏感信息；对话、配置和项目文件可能包含密钥。',
      '未检查运行中的进程或数据库一致性；不能据此复制运行中的数据库。',
      '未检查 Git 子模块、LFS 对象、外部附件、MCP 依赖或云端数据是否完整。',
      '本扫描结果不是备份；加密备份命令支持选定项目、Skills 及 Codex 白名单归档的隔离恢复，不支持原生会话导入或同步。'
    ]
  };
}
