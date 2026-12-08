const { inputJson } = require('./dsh-native-runtime.cjs');
const { inspectHost } = require('./dsh-host-runtime.cjs');
(async () => { process.stdout.write(JSON.stringify(await inspectHost(await inputJson()))); })()
  .catch(() => { process.stderr.write('DSH 受控 Host 读取未通过；未输出可能含对话的原生错误。\n'); process.exitCode = 1; });
