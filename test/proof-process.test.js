import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProofProcess } from '../scripts/run-proof-process.js';

test('验证进程超时时，终止其子进程，避免清理目录时留下运行进程', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'awb-proof-test-'));
  t.after(async () => {
    const resolved = path.resolve(base);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('awb-proof-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  const marker = path.join(base, 'pid');
  const script = path.join(base, 'parent.cjs');
  await writeFile(script, `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true});fs.writeFileSync(process.argv[2],String(child.pid));setInterval(()=>{},1000);`);
  const result = await runProofProcess(script, [marker], { timeout: 2000 });
  assert.equal(result.timedOut, true);
  const pid = Number(await readFile(marker, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  // Reaping can lag the process-tree kill briefly.
  let running = true;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') { running = false; break; } }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(running, false);
});
