import { executeDesktopRequest } from './desktop-service.js';

// One request per process. All user input, including secrets, travels over stdin.
let request;
try {
  const parts = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('桌面请求超过大小限制');
    parts.push(chunk);
  }
  try { request = JSON.parse(Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('桌面请求格式无效'); }
  const response = await executeDesktopRequest(request);
  process.stdout.write(JSON.stringify(response));
} catch (error) {
  let message = error.message;
  for (const value of [request?.password, request?.confirmPassword]) {
    if (typeof value === 'string' && value) message = message.replaceAll(value, '[密码已隐藏]');
  }
  process.stdout.write(JSON.stringify({ ok: false, summary: message }));
  process.exitCode = 1;
}
