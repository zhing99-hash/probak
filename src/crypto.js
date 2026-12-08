import { scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export async function derivePackageKey(password, salt) {
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 1024) throw new Error('备份密码需为 12 字符以上，且不超过 1024 字节');
  const secret = Buffer.from(password, 'utf8');
  try { return await derive(secret, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }); }
  finally { secret.fill(0); }
}
