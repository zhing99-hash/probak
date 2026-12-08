const { prepareNativeHome, inputJson } = require('./dsh-native-runtime.cjs');
(async () => { process.stdout.write(JSON.stringify(await prepareNativeHome(await inputJson()))); })()
  .catch(() => { process.stderr.write('DSH 独立目录转换未通过；未输出可能含对话的原生错误。\n'); process.exitCode = 1; });
