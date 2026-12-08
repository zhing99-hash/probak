import { parse as parseToml } from '../third_party/smol-toml/dist/index.js';
import { createHash } from 'node:crypto';
import { open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { ENV_LIMITS, LAUNCHERS, validName, validVariable, validRequirement, validateEnvironment } from './environment-schema.js';
import { readExact } from './file-io.js';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const label = (value, fallback) => validName(value) ? value : fallback;
const constraint = (value) => validRequirement(value) ? value : '需人工核验';

export function skillTreeHash(entries) {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    hash.update(JSON.stringify([entry.path, entry.kind, entry.size ?? null, entry.sha256 ?? null]) + '\n');
  }
  return hash.digest('hex');
}

export function skillInventory(snapshot) {
  const skills = [];
  const descriptors = snapshot.entries.filter((entry) => entry.kind === 'file' && /(^|\/)SKILL\.md$/i.test(entry.path) &&
    (entry.dataset === 'skills' || (['codex', 'workbuddy'].includes(entry.dataset) && entry.path.startsWith('skills/')) ||
      (entry.dataset === 'project' && /^(SKILL\.md$|(?:\.agents\/)?skills\/)/i.test(entry.path))));
  for (const entry of descriptors.slice(0, ENV_LIMITS.skills)) {
    const directory = path.posix.dirname(entry.path);
    const prefix = directory === '.' ? '' : directory + '/';
    const files = snapshot.entries.filter((item) => item.dataset === entry.dataset && item.path.startsWith(prefix) && item.path !== directory)
      .map((item) => ({ ...item, path: item.path.slice(prefix.length) }));
    const installPath = entry.dataset === 'project' || directory === '.' ? null : ['codex', 'workbuddy'].includes(entry.dataset) ? directory.slice('skills/'.length) || null : directory;
    skills.push({ dataset: entry.dataset, path: entry.path, name: directory === '.' ? 'root-skill' : label(path.posix.basename(directory), 'unnamed-skill'), installPath,
      files: files.filter((item) => item.kind === 'file').length, sha256: skillTreeHash(files),
      excluded: snapshot.excluded.filter((item) => item.dataset === entry.dataset && item.path.startsWith(prefix)).length });
  }
  return { skills, truncated: descriptors.length > ENV_LIMITS.skills };
}

export async function readBoundedText(file, limit = 512 * 1024) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error('不读取链接、非常规文件或过大配置');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) throw new Error('配置正在变化');
    const bytes = await readExact(handle, stat.size, 0);
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('配置正在变化');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { await handle.close(); }
}

function parseInput(value, kind) {
  const parsed = kind === 'toml' ? parseToml(value, { unsafeKeyBehaviour: 'throw' }) : JSON.parse(value);
  if (!object(parsed)) throw new Error('配置根不是对象');
  return parsed;
}

function mcpInventory(parsed, source, warnings) {
  const servers = own(parsed, 'mcp_servers') ?? own(parsed, 'mcpServers');
  if (servers === undefined) return [];
  if (!object(servers)) throw new Error('服务列表不是对象');
  const result = [];
  const entries = Object.entries(servers);
  if (entries.length > ENV_LIMITS.mcp) warnings.push('MCP 服务超过检查上限，只保留部分候选。');
  for (const [name, server] of entries.slice(0, ENV_LIMITS.mcp)) {
    if (!object(server)) { warnings.push('有 MCP 条目不是对象，未生成该服务的清单。'); continue; }
    const command = own(server, 'command');
    const url = own(server, 'url');
    const transport = typeof command === 'string' && url === undefined ? 'stdio' : typeof url === 'string' && command === undefined ? 'http' : 'unknown';
    const basename = typeof command === 'string' ? command.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(exe|cmd|bat)$/i, '') : '';
    const launcher = command === undefined ? 'none' : LAUNCHERS.includes(basename) ? basename : 'custom';
    const variables = [];
    const addVariable = (name, kind) => { if (validVariable(name)) variables.push({ name, kind }); else warnings.push('有环境变量名无法安全显示，需人工检查。'); };
    const inline = own(server, 'env');
    if (object(inline)) for (const name of Object.keys(inline)) addVariable(name, 'inline');
    const inherited = own(server, 'env_vars');
    if (Array.isArray(inherited)) for (const name of inherited) addVariable(name, 'inherited');
    const token = own(server, 'bearer_token_env_var');
    if (token !== undefined) addVariable(token, 'token');
    const headers = own(server, 'env_http_headers');
    if (object(headers)) for (const value of Object.values(headers)) addVariable(value, 'header-env');
    const known = ['command', 'args', 'url', 'type', 'env', 'env_vars', 'bearer_token_env_var', 'http_headers', 'headers', 'env_http_headers', 'enabled'];
    const plainHeaders = own(server, 'http_headers') ?? own(server, 'headers');
    result.push({ source, name: label(name, `unnamed-server-${result.length + 1}`), transport, launcher,
      enabled: own(server, 'enabled') !== false,
      variables: variables.slice(0, ENV_LIMITS.variables), inlineHeaders: object(plainHeaders) ? Object.keys(plainHeaders).length : 0,
      unknownFields: Object.keys(server).filter((key) => !known.includes(key)).length, endpointOmitted: url !== undefined });
    if (variables.length > ENV_LIMITS.variables) warnings.push('有服务的环境变量超过检查上限，只保留部分名称。');
  }
  return result;
}

/** Produce only selected metadata. Never retain args, URL, header/env values or parser errors. */
export async function captureEnvironment(snapshot, { stagingRoot, mcpConfig } = {}) {
  const { skills, truncated } = skillInventory(snapshot);
  const environment = { format: 'assistant-environment-v1', skills, mcp: [], runtimes: [], sources: [], warnings: [
    '仅识别根级 MCP 表与项目根依赖声明；不合并 profiles、插件、系统配置或同名服务，不推断优先级。',
    '技能为选定目录中的描述符候选，不代表助手已安装或启用全部技能。'
  ] };
  if (truncated) environment.warnings.push('技能候选超过检查上限，只保留部分描述符。');
  const input = async (source, loader, kind, consume) => {
    let value;
    try { value = await loader(); }
    catch (error) { environment.sources.push({ source, status: error.code === 'ENOENT' ? '缺失' : '超过大小上限或无法读取' }); return; }
    try { consume(kind === 'text' ? value : parseInput(value, kind)); environment.sources.push({ source, status: '已解析' }); }
    catch { environment.sources.push({ source, status: '格式不受支持或无效' }); }
  };
  const fromEntry = async (entry) => {
    if (entry.size > 512 * 1024) throw new Error('配置过大');
    return stagingRoot ? readBoundedText(path.join(stagingRoot, entry.dataset, ...entry.path.split('/'))) : new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(entry.content, 'base64'));
  };
  for (const entry of snapshot.entries.filter((item) => item.dataset === 'project' && item.kind === 'file')) {
    if (entry.path === 'package.json') await input('project/package.json', () => fromEntry(entry), 'json', (parsed) => {
      const engines = own(parsed, 'engines');
      if (own(engines, 'node') !== undefined) environment.runtimes.push({ source: 'project/package.json', kind: 'node', requirement: constraint(engines.node) });
      const manager = own(parsed, 'packageManager');
      if (typeof manager === 'string') {
        const match = /^(npm|pnpm|yarn|bun)@(.+)$/.exec(manager);
        if (match) environment.runtimes.push({ source: 'project/package.json', kind: match[1], requirement: constraint(match[2]) });
      }
    });
    if (entry.path === 'pyproject.toml') await input('project/pyproject.toml', () => fromEntry(entry), 'toml', (parsed) => {
      const version = own(own(parsed, 'project'), 'requires-python');
      if (version !== undefined) environment.runtimes.push({ source: 'project/pyproject.toml', kind: 'python', requirement: constraint(version) });
    });
    if (['.python-version', '.node-version', '.nvmrc'].includes(entry.path)) await input(`project/${entry.path}`, () => fromEntry(entry), 'text', (value) => {
      environment.runtimes.push({ source: `project/${entry.path}`, kind: entry.path === '.python-version' ? 'python' : 'node', requirement: constraint(value.trim()) });
    });
    if (['.mcp.json', 'mcp.json'].includes(entry.path)) await input(`project/${entry.path}`, () => fromEntry(entry), 'json', (parsed) => {
      environment.mcp.push(...mcpInventory(parsed, `project/${entry.path}`, environment.warnings));
    });
  }
  const codex = snapshot.datasets.find((dataset) => dataset.id === 'codex');
  if (codex) await input('codex/config.toml（仅提取清单，源文件未纳入）', () => readBoundedText(path.join(codex.source, 'config.toml')), 'toml', (parsed) => {
    environment.mcp.push(...mcpInventory(parsed, 'codex/config.toml', environment.warnings));
  });
  if (snapshot.datasets.some((dataset) => dataset.id === 'workbuddy')) environment.warnings.push('WorkBuddy 全局设置与插件 MCP 格式未适配，未读取 settings.json；可显式选择受支持的 MCP JSON/TOML 配置，仅提取清单。');
  if (snapshot.datasets.some((dataset) => dataset.id === 'dsh')) environment.warnings.push('DSH profiles、storages、凭据及插件配置未读取；技能/MCP 只覆盖显式独立目录与受支持的项目清单，需在目标助手另行核对配置与授权。');
  if (mcpConfig) await input('显式 MCP 配置（仅提取清单，源文件未纳入）', () => readBoundedText(path.resolve(mcpConfig)), path.extname(mcpConfig).toLowerCase() === '.toml' ? 'toml' : 'json', (parsed) => {
    environment.mcp.push(...mcpInventory(parsed, 'selected-mcp-config', environment.warnings));
  });
  if (environment.mcp.length > ENV_LIMITS.mcp) { environment.mcp.length = ENV_LIMITS.mcp; environment.warnings.push('合计 MCP 服务超过检查上限。'); }
  environment.warnings = [...new Set(environment.warnings)].slice(0, 32);
  if (Buffer.byteLength(JSON.stringify(environment)) > ENV_LIMITS.bytes) {
    environment.warnings.push('环境清单超过大小上限，仅保留部分技能或 MCP 元数据；原始文件范围不因此改变。');
    environment.warnings = [...new Set(environment.warnings)].slice(-32);
    while (Buffer.byteLength(JSON.stringify(environment)) > ENV_LIMITS.bytes) {
      const values = environment.skills.length >= environment.mcp.length ? environment.skills : environment.mcp;
      if (!values.length) throw new Error('环境清单超过大小上限');
      values.length = Math.floor(values.length / 2);
    }
  }
  return validateEnvironment(environment);
}

export function environmentMarkdown(environment) {
  if (!environment) return '本包未保存环境清单；需手动检查技能、MCP 与依赖。';
  validateEnvironment(environment);
  const code = (value) => '`' + String(value).replace(/[`\r\n]/g, '?') + '`';
  return [
    '### 技能候选', '',
    ...environment.skills.map((item) => `- ${code(item.dataset + '/' + item.path)}：${item.files} 个文件，排除 ${item.excluded} 项；尚未安装或验证助手识别。`),
    ...(environment.skills.length ? [] : ['- 未发现受支持位置的 SKILL.md 候选；不代表未安装任何技能。']), '',
    '### MCP 配置清单', '',
    ...environment.mcp.map((item) => `- ${code(item.name)}：${item.transport}，启动器 ${code(item.launcher)}，${item.enabled ? '源配置启用' : '源配置禁用'}；环境变量 ${item.variables.map((value) => code(value.name)).join('、') || '未识别'}。地址、参数、请求头及环境变量值未写入本说明，需人工补齐并授权。`),
    ...(environment.mcp.length ? [] : ['- 未识别到 MCP 服务；检查源解析状态，不能据此认定无需配置。']), '',
    '### 运行环境声明', '',
    ...environment.runtimes.map((item) => `- ${code(item.kind)} ${code(item.requirement)}（${code(item.source)}）；未验证目标版本。`), '',
    '### 清单来源与限制', '',
    ...environment.sources.map((item) => `- ${code(item.source)}：${item.status}。`),
    ...environment.warnings.map((item) => `- ${code(item)}`),
    '- 清单仅含所选元数据，不保存全局 MCP 原配置或凭据，不代表 MCP 配置已完整迁移；项目内配置文件仍可能随项目原样备份。',
    '- 未执行任何配置命令、脚本或安装操作；尚未进行服务连接及授权验证。'
  ].join('\n');
}
