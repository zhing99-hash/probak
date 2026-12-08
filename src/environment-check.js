import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { LAUNCHERS, validateEnvironment } from './environment-schema.js';
import { shouldExcludePath, validateRelative } from './policy.js';
import { stableFile } from './file-io.js';
import { skillTreeHash } from './environment.js';

async function findLauncher(name, env) {
  if (!LAUNCHERS.includes(name)) return false;
  const directories = (env.PATH || env.Path || '').split(path.delimiter).slice(0, 512);
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const directory of directories) {
    if (!directory) continue; // Never implicitly search the current directory.
    for (const suffix of suffixes) {
      try {
        const stat = await lstat(path.join(directory.replace(/^"|"$/g, ''), name + suffix));
        if (stat.isFile() && !stat.isSymbolicLink()) return true;
      } catch { /* Missing or inaccessible candidates are not executed. */ }
    }
  }
  return false;
}

async function installedSkill(root, relative) {
  const resolved = path.resolve(root);
  const rootStat = await lstat(resolved);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('目标技能根不是非链接目录');
  const canonical = await realpath(resolved);
  validateRelative(relative);
  let current = canonical;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('目标技能路径不是非链接目录');
  }
  const entries = [];
  let bytes = 0, visited = 0;
  async function visit(file, relative = '') {
    if (++visited > 10000 || relative.split('/').length > 64) throw new Error('目标技能检查超出上限');
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) throw new Error('目标技能含链接，无法证明一致');
    const name = path.basename(file);
    if (shouldExcludePath(relative, stat.isDirectory())) return;
    if (stat.isDirectory()) {
      if (relative) entries.push({ path: relative, kind: 'directory' });
      const names = (await readdir(file)).sort();
      for (const name of names) await visit(path.join(file, name), relative ? `${relative}/${name}` : name);
      if (JSON.stringify((await readdir(file)).sort()) !== JSON.stringify(names)) throw new Error('技能目录正在变化');
    } else if (stat.isFile()) {
      if (stat.size + bytes > 512 * 1024 * 1024) throw new Error('目标技能超过 512 MiB 检查上限');
      const metadata = await stableFile(file, { maxBytes: 512 * 1024 * 1024 });
      bytes += metadata.size;
      if (bytes > 512 * 1024 * 1024) throw new Error('目标技能超过检查上限');
      entries.push({ path: relative, kind: 'file', ...metadata });
    } else throw new Error('目标技能含非常规文件');
  }
  await visit(current);
  return skillTreeHash(entries);
}

/** Read-only checks. Configured commands, scripts and services are never launched. */
export async function checkEnvironment(snapshot, { targetSkills, env = process.env } = {}) {
  if (!snapshot.environment) return { status: '本包未保存环境清单，请重新备份；未读取原电脑路径', skills: [], mcp: [], runtimes: [] };
  const inventory = validateEnvironment(snapshot.environment);
  const launcherCache = new Map();
  const launcher = async (kind) => {
    if (!LAUNCHERS.includes(kind)) return '需人工确认启动方式';
    if (!launcherCache.has(kind)) launcherCache.set(kind, await findLauncher(kind, env));
    return launcherCache.get(kind) ? 'PATH 中已发现文件；版本及可执行性未核验' : 'PATH 中未发现';
  };
  const skills = [];
  for (const item of inventory.skills) {
    let status;
    if (item.dataset === 'project' || item.installPath === null) status = '项目或根技能候选；安装位置需人工确认';
    else if (!targetSkills) status = '未指定目标技能目录，未核验安装';
    else {
      try { status = await installedSkill(targetSkills, item.installPath) === item.sha256 ? '备份范围内一致；未验证助手识别及排除数据' : '内容不同，需人工处理冲突'; }
      catch (error) { status = error.code === 'ENOENT' ? '未发现目标技能' : '无法核验；可能含链接、正在变化或超出检查上限'; }
    }
    skills.push({ dataset: item.dataset, path: item.path, name: item.name, status, excluded: item.excluded });
  }
  const mcp = [];
  for (const item of inventory.mcp) {
    mcp.push({ source: item.source, name: item.name, transport: item.transport,
      status: item.enabled ? '配置及授权需人工核验；服务连接未检查' : '源配置禁用；本次检查未启动服务',
      launcher: item.transport === 'stdio' ? await launcher(item.launcher) : '未执行服务启动或网络检查',
      variables: item.variables.map((variable) => ({ ...variable,
        status: variable.kind === 'inline' ? '清单未保存内联值；目标配置需人工核对' :
          typeof env[variable.name] === 'string' && env[variable.name].length > 0 ? '当前检查进程存在同名变量；值、服务继承和授权未核验' : '当前检查进程未发现非空同名变量' })) });
  }
  const runtimes = [];
  for (const item of inventory.runtimes) runtimes.push({ ...item, status: await launcher(item.kind) });
  return { status: '只读环境检查完成；不代表环境或服务可用', toolNodeVersion: process.version, skills, mcp, runtimes,
    limitations: ['只检查 PATH 文件及当前进程变量是否存在，不执行配置命令，不比较版本范围，不验证 MCP 连通性或授权。', '技能比较只覆盖备份纳入范围；不安装或覆盖技能。'] };
}
