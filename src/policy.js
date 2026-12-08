import path from 'node:path';

export const SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'coverage', '.next']);

export function isSensitive(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example') ||
    /^(auth\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/.test(lower) ||
    /\.(pem|p12|pfx|key)$/.test(lower);
}

// Git refs may legitimately be called build/main or secrets. Filtering their names loses repository data.
export const isGitData = (relative) => relative.split(/[\\/]/).some((part) => part.toLowerCase() === '.git');
export function shouldExcludePath(relative, directory) {
  if (!relative || isGitData(relative)) return false;
  const name = relative.split(/[\\/]/).at(-1);
  return isSensitive(name) || directory && SKIP_DIRS.has(name.toLowerCase());
}

export function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Keep packages portable to Windows and reject alternate data streams and aliases.
export function validateRelative(value) {
  if (typeof value !== 'string' || !value || value.length > 2000 || value.includes('\\')) throw new Error('备份包路径无效');
  const parts = value.split('/');
  if (parts.length > 64 || parts.some((part) => !part || part.length > 200 || part === '.' || part === '..' ||
      /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('备份包包含不安全或不兼容的路径');
}
