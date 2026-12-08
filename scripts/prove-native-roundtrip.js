import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createNativeFixture } from './native-fixture.js';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot } from '../src/restore.js';
import { prepareNative, checkNative, NATIVE_CONFIG } from '../src/codex-native.js';
import { CodexAppServer } from '../src/codex-app-server.js';

const base = path.resolve(process.argv[2]);
const started = Date.now();
const progress = (step) => process.stderr.write(`[native-proof ${Date.now() - started}ms] ${step}\n`);
progress('fixture');
await mkdir(base, { recursive: true });
const fixture = await createNativeFixture(base);
const output = path.join(base, 'fixture.awbackup');
const restored = path.join(base, 'restored');
const nativeHome = path.join(base, 'native-home');
const executable = process.env.AWB_TEST_CODEX || 'codex';
const password = 'native-fixture-password-123';
await createStreamBackup({ project: fixture.project, codexHome: fixture.codexHome, output, quiescent: true }, password);
progress('backup');
await withOpenedPackage(output, password, async (prepared) => {
  await restoreSnapshot(prepared.snapshot, restored, { apply: true, writeEntry: prepared.writeEntry });
  await prepareNative(prepared, { restored, target: nativeHome, session: fixture.session, apply: true, executable });
});
progress('prepared');
const readResult = await checkNative({ home: nativeHome, session: fixture.session, executable });
progress('checked');
assert.equal(readResult.project, path.join(restored, 'project'));
const copied = await readFile(path.join(nativeHome, ...fixture.relative.split('/')), 'utf8');
assert.ok(JSON.parse(copied.split('\n')[1]).payload.content[0].text.includes(fixture.project)); // Historical text is preserved.

const requests = [];
const item = { id: 'msg_fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'native-fixture-answer' }] };
const server = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => { body += chunk; if (body.length > 4 * 1024 * 1024) request.destroy(); });
  request.on('end', () => {
    requests.push({ url: request.url, body });
    response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_fixture' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_fixture', output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }
    ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
await writeFile(path.join(nativeHome, 'config.toml'), NATIVE_CONFIG.replace('http://127.0.0.1:9/v1', `http://127.0.0.1:${server.address().port}/v1`));
const client = new CodexAppServer({ home: nativeHome, timeout: 30000, executable });
let completionTimer;
try {
  await client.initialize();
  progress(`initialized pid=${client.child.pid}`);
  const resumed = await client.request('thread/resume', { threadId: fixture.session, cwd: path.join(restored, 'project'), modelProvider: 'migration_probe', approvalPolicy: 'never', sandbox: 'read-only' });
  assert.equal(resumed.thread.id, fixture.session);
  progress('resumed');
  const completed = new Promise((resolve, reject) => {
    completionTimer = setTimeout(() => reject(new Error('本地模拟续接超时')), 30000);
    client.listeners.add((message) => { if (message.method === 'turn/completed') { clearTimeout(completionTimer); resolve(message.params); } });
  });
  completed.catch(() => {});
  await client.request('turn/start', { threadId: fixture.session, input: [{ type: 'text', text: 'migration-fixture-next-message' }] });
  progress('turn-started');
  const final = await completed;
  assert.equal(final.turn.status, 'completed');
  progress('turn-completed');
  assert.ok(requests.some((request) => request.body.includes('migration-fixture-history') && request.body.includes('migration-fixture-next-message')));
  console.log(JSON.stringify({ status: 'native-roundtrip-passed', metadataRead: true, projectMapped: true, resumed: true, mockTurnCompleted: true, historyPresentInMockRequest: true, realModelTurn: false }));
} catch (error) {
  console.error(error.message);
  console.error(client.diagnostics);
  process.exitCode = 1;
} finally {
  clearTimeout(completionTimer);
  await client.close();
  progress('client-closed');
  server.closeAllConnections(); server.close();
}
