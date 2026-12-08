// Isolated integration proof. The caller supplies a disposable test directory.
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot, verifyRestored } from '../src/restore.js';

const base = process.argv[2];
const project = path.join(base, 'project');
await mkdir(project);
const file = await open(path.join(project, 'large.bin'), 'wx');
const size = 105 * 1024 * 1024;
try {
  await file.truncate(size);
  for (const position of [0, 50 * 1024 * 1024, size - 4]) await file.write(Buffer.from([1, 128, 255, 7]), 0, 4, position);
} finally { await file.close(); }
const output = path.join(base, 'large.awbackup');
const password = 'isolated-large-test-password';
await createStreamBackup({ project, output, quiescent: true }, password);
const target = path.join(base, 'restored');
await withOpenedPackage(output, password, async ({ snapshot, writeEntry }) => {
  await restoreSnapshot(snapshot, target, { apply: true, writeEntry });
  await verifyRestored(snapshot, target);
});
console.log(JSON.stringify({ status: 'large-roundtrip-passed', fileBytes: size, heapUsed: process.memoryUsage().heapUsed, maxRSS: process.resourceUsage().maxRSS }));
