import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { TESTED_CODEX_VERSION } from '../src/codex-native.js';

export async function createNativeFixture(base) {
  const project = path.join(base, 'source-project');
  const codexHome = path.join(base, 'source-codex');
  const session = randomUUID(), timestamp = '2026-12-01T12:00:00Z';
  await mkdir(project); await mkdir(path.join(codexHome, 'sessions', '2026', '12', '01'), { recursive: true });
  await writeFile(path.join(project, 'README.md'), '# Synthetic migration project');
  const relative = `sessions/2026/12/01/rollout-2026-12-01T12-00-00-${session}.jsonl`;
  const records = [
    { timestamp, type: 'session_meta', payload: { id: session, session_id: session, timestamp, cwd: project, originator: 'codex', cli_version: TESTED_CODEX_VERSION, source: 'cli', model_provider: 'migration_probe' } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `migration-fixture-history ${project}` }] } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message: `migration-fixture-history ${project}`, text_elements: [], local_images: [] } }
  ];
  const file = path.join(codexHome, ...relative.split('/'));
  await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return { project, codexHome, session, relative, file, records };
}
