const { inspectNativeHome, inputJson } = require('./dsh-native-runtime.cjs');
(async () => {
  const report = await inspectNativeHome(await inputJson());
  process.stdout.write(JSON.stringify(report));
})().catch(() => {
  // Native errors can contain conversation fragments or attachment names.
  process.stderr.write('DSH 原生读取未通过；未输出原生错误正文。\n');
  process.exitCode = 1;
});
