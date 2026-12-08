import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Own the entire proof process tree; a timeout must not orphan the app server. */
export function runProofProcess(script, args, { timeout = 120000, input } = {}) {
  const child = spawn(process.execPath, [script, ...args], { windowsHide: true, detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  let stdout = '', stderr = '', timedOut = false;
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-1024 * 1024); });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-65536); });
  return new Promise((resolve) => {
    let error;
    const timer = setTimeout(async () => {
      timedOut = true;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        child.stdout.destroy(); child.stderr.destroy();
        return;
      }
      if (process.platform === 'win32') {
        await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).catch(() => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    }, timeout);
    child.on('error', (value) => { error = value; });
    child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr, error, timedOut }); });
  });
}
