// Test-only fault injector. No CLI command exposes these process-exit hooks.
import { getPassword } from '../src/password.js';
import { withOpenedPackage } from '../src/stream-package.js';
import { importSync, exportSync } from '../src/project-sync.js';

const [mode, workspace, file, point] = process.argv.slice(2);
const password = await getPassword({ stdin: true });
const onStep = (step, runId) => {
  if (step === point) { process.stdout.write(JSON.stringify({ runId, point: step }) + '\n'); process.exit(17); }
};
if (mode === 'import') await withOpenedPackage(file, password, (prepared) => importSync(prepared, { workspace, apply: true, quiescent: true, allowDelete: true, onStep }));
else if (mode === 'export') await exportSync({ workspace, output: file, quiescent: true, onStep }, password);
else throw new Error('Unknown test fault mode');
