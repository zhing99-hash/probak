import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStreamBackup, withOpenedPackage } from '../src/stream-package.js';
import { restoreSnapshot } from '../src/restore.js';
import { withPrivateTemp } from '../src/temp.js';
import { inspectDshInstall, runDshWorker, checkDshNative } from '../src/dsh-native.js';

export const DSH_FIXTURE_WORKER = fileURLToPath(new URL('./dsh-native-fixture.cjs', import.meta.url));
export const FIXTURE_PASSWORD = 'synthetic-dsh-native-proof-password';

export async function proveDshRoundtrip({ install, compression = 'zstd' }) {
  if (!['none', 'zstd'].includes(compression)) throw new Error('仅支持 none 或 zstd 合成样本');
  const runtime = await inspectDshInstall(install);
  return withPrivateTemp(async temporary => {
    const project = path.join(temporary, '项目'), home = path.join(temporary, 'source-dsh');
    const before = await runDshWorker(runtime, DSH_FIXTURE_WORKER, { install: runtime.root, home, project, compression }, temporary);
    const output = path.join(temporary, 'synthetic.awbackup'), restored = path.join(temporary, 'restored');
    await createStreamBackup({ project, dshHome: home, dshVersion: runtime.version, output, quiescent: true }, FIXTURE_PASSWORD);
    return withOpenedPackage(output, FIXTURE_PASSWORD, async prepared => {
      await restoreSnapshot(prepared.snapshot, restored, { apply: true, writeEntry: prepared.writeEntry });
      const after = await checkDshNative(prepared, { restored, install: runtime.root });
      assert.equal(after.historySha256, before.historySha256);
      for (const key of ['sessions','events','userMessages','assistantMessages','fileReferences','imageReferences','fileAliases']) assert.equal(after[key], before[key]);
      assert.equal(after.userMessages, 1); assert.equal(after.assistantMessages, 1);
      assert.equal(after.fileReferences, 1); assert.equal(after.imageReferences, 1);
      return { ...after, status: 'dsh-native-roundtrip-passed', compression, historyMatched: true,
        fixture: '合成消息、通用附件与原生规范化图片；未调用模型，未读取真实助手目录' };
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length < 3 || process.argv.length > 4) {
    console.error('用法：node scripts/prove-dsh-roundtrip.js <可信 DSH 安装目录> [none|zstd]'); process.exitCode = 1;
  } else {
    proveDshRoundtrip({ install: process.argv[2], compression: process.argv[3] }).then(report => console.log(JSON.stringify(report, null, 2)))
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
