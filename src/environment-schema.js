import { validateRelative } from './policy.js';

export const ENV_LIMITS = Object.freeze({ sources: 32, skills: 1024, mcp: 256, variables: 256, runtimes: 32, bytes: 512 * 1024 });
export const LAUNCHERS = ['node', 'npm', 'npx', 'python', 'python3', 'py', 'uv', 'uvx', 'docker', 'bun', 'deno', 'pnpm', 'yarn'];
export const validName = (value) => typeof value === 'string' && /^[\p{L}\p{N}_. -]{1,128}$/u.test(value);
export const validVariable = (value) => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
export const validRequirement = (value) => typeof value === 'string' && (value === '需人工核验' || /^[0-9vV.xX*<>=!~^|,+ -]{1,128}$/.test(value));
const text = (value, max = 2000) => typeof value === 'string' && value.length <= max;
const count = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 1000000;
const keys = (object, allowed) => object && typeof object === 'object' && !Array.isArray(object) && Object.keys(object).every((key) => allowed.includes(key));
const list = (value, max) => Array.isArray(value) && value.length <= max;
const invalid = () => { throw new Error('环境清单格式无效；未使用清单执行任何操作'); };

export function validateEnvironment(environment) {
  if (!keys(environment, ['format', 'skills', 'mcp', 'runtimes', 'sources', 'warnings']) || environment.format !== 'assistant-environment-v1' ||
      !list(environment.skills, ENV_LIMITS.skills) || !list(environment.mcp, ENV_LIMITS.mcp) || !list(environment.runtimes, ENV_LIMITS.runtimes) ||
      !list(environment.sources, ENV_LIMITS.sources) || !list(environment.warnings, 32)) invalid();
  for (const item of environment.skills) {
    if (!keys(item, ['dataset', 'path', 'name', 'installPath', 'files', 'sha256', 'excluded']) || !['project', 'skills', 'codex', 'workbuddy'].includes(item.dataset) ||
        !validName(item.name) || !count(item.files) || !count(item.excluded) || !/^[0-9a-f]{64}$/.test(item.sha256)) invalid();
    validateRelative(item.path);
    if (item.installPath !== null) validateRelative(item.installPath);
    if (!/(^|\/)skill\.md$/i.test(item.path)) invalid();
    const directory = item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : null;
    const expectedInstall = item.dataset === 'project' || directory === null ? null : ['codex', 'workbuddy'].includes(item.dataset) ? directory.startsWith('skills/') ? directory.slice(7) : null : directory;
    if (item.installPath !== expectedInstall) invalid();
  }
  for (const item of environment.mcp) {
    if (!keys(item, ['source', 'name', 'transport', 'launcher', 'enabled', 'variables', 'inlineHeaders', 'unknownFields', 'endpointOmitted']) ||
        !text(item.source) || !validName(item.name) || !['stdio', 'http', 'unknown'].includes(item.transport) ||
        ![...LAUNCHERS, 'custom', 'none'].includes(item.launcher) || typeof item.enabled !== 'boolean' ||
        !list(item.variables, ENV_LIMITS.variables) || !count(item.inlineHeaders) || !count(item.unknownFields) || typeof item.endpointOmitted !== 'boolean') invalid();
    for (const variable of item.variables) if (!keys(variable, ['name', 'kind']) || !validVariable(variable.name) || !['inline', 'inherited', 'token', 'header-env'].includes(variable.kind)) invalid();
  }
  for (const item of environment.runtimes) if (!keys(item, ['source', 'kind', 'requirement']) || !text(item.source) || !LAUNCHERS.includes(item.kind) || !validRequirement(item.requirement)) invalid();
  for (const item of environment.sources) if (!keys(item, ['source', 'status']) || !text(item.source) || !['已解析', '格式不受支持或无效', '缺失', '超过大小上限或无法读取'].includes(item.status)) invalid();
  for (const item of environment.warnings) if (!text(item, 500)) invalid();
  if (Buffer.byteLength(JSON.stringify(environment)) > ENV_LIMITS.bytes) invalid();
  return environment;
}
