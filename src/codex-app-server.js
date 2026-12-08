import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import path from 'node:path';

export function isolatedCodexEnv(home) {
  const names = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA'];
  const env = Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  env.CODEX_HOME = home;
  env.CODEX_SQLITE_HOME = path.join(home, 'sqlite');
  return env;
}

export class CodexAppServer {
  constructor({ executable = 'codex', home, timeout = 20000 }) {
    this.timeout = timeout;
    this.pending = new Map(); this.listeners = new Set(); this.nextId = 1;
    this.loaded = new Set();
    this.diagnostics = ''; this.buffer = Buffer.alloc(0); this.closed = false;
    this.child = spawn(executable, ['app-server', '--stdio'], { cwd: home, env: isolatedCodexEnv(home), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', (chunk) => { this.diagnostics = (this.diagnostics + chunk.toString()).slice(-16384); });
    this.child.stdout.on('data', (chunk) => this.consume(chunk));
    this.child.on('error', () => this.fail(new Error('无法启动 Codex 可执行文件')));
    this.child.on('exit', () => this.fail(new Error('Codex App Server 已退出')));
    this.child.stdin.on('error', () => this.fail(new Error('Codex 通道已关闭')));
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > 8 * 1024 * 1024) { this.fail(new Error('Codex 响应超过 8 MiB 上限')); this.child.kill(); return; }
    let end;
    while ((end = this.buffer.indexOf(10)) >= 0) {
      const line = this.buffer.subarray(0, end); this.buffer = this.buffer.subarray(end + 1);
      let message;
      try { message = JSON.parse(line.toString('utf8')); }
      catch { this.fail(new Error('Codex 返回无效协议数据')); this.child.kill(); return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) { this.fail(new Error('Codex 返回无效协议对象')); this.child.kill(); return; }
      if (message.method && message.id !== undefined) {
        // No tool, command or approval requests are authorized by this client.
        this.child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'This migration client does not execute server requests.' } }) + '\n');
      } else if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`Codex ${pending.method} 请求失败 (${message.error.code})`));
        else {
          if (pending.method === 'thread/resume' && message.result?.thread?.id) this.loaded.add(message.result.thread.id);
          pending.resolve(message.result);
        }
      } else for (const listener of this.listeners) listener(message);
    }
  }

  fail(error) {
    this.closed = true;
    for (const value of this.pending.values()) { clearTimeout(value.timer); value.reject(error); }
    this.pending.clear();
  }

  request(method, params, timeout = this.timeout) {
    if (this.closed) return Promise.reject(new Error('Codex 通道不可用'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} 请求超时`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async initialize() {
    const result = await this.request('initialize', { clientInfo: { name: 'assistant_backup', version: '0.7.0' }, capabilities: { experimentalApi: true } });
    this.child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return result;
  }

  async close() {
    if (!this.closed) await Promise.allSettled([...this.loaded].map((threadId) => this.request('thread/unsubscribe', { threadId }, 1000)));
    this.fail(new Error('Codex 通道已关闭'));
    this.listeners.clear();
    const running = () => this.child.exitCode === null && this.child.signalCode === null && Boolean(this.child.pid);
    try {
      if (running()) {
        const exited = once(this.child, 'exit').catch(() => {});
        this.child.stdin.end();
        let timer;
        try { await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]); }
        finally { clearTimeout(timer); }
        if (running()) {
          if (process.platform === 'win32') {
            // Only terminate the exact process tree spawned by this client.
            await promisify(execFile)('taskkill.exe', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).catch(() => this.child.kill());
          } else this.child.kill('SIGKILL');
        }
      }
    } finally {
      this.child.stdin?.destroy(); this.child.stdout?.destroy(); this.child.stderr?.destroy();
    }
  }
}
