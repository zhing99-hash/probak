import { emitKeypressEvents } from 'node:readline';

async function hidden(question) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) throw new Error('非交互终端请用 --password-stdin 从标准输入提供密码');
  process.stderr.write(question);
  emitKeypressEvents(process.stdin);
  const wasRaw = Boolean(process.stdin.isRaw);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      process.stdin.removeListener('keypress', listener);
      process.stdin.setRawMode(wasRaw);
      process.stdin.pause();
      process.stderr.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const listener = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') finish(new Error('已取消'));
      else if (key.name === 'return' || key.name === 'enter') finish();
      else if (key.name === 'backspace') value = Array.from(value).slice(0, -1).join('');
      else if (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str)) {
        value += str;
        if (Buffer.byteLength(value) > 1024) finish(new Error('密码过长'));
      }
    };
    process.stdin.on('keypress', listener);
  });
}

async function fromStdin() {
  let value = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    value = Buffer.concat([value, Buffer.from(chunk)]);
    if (value.length > 1026) throw new Error('密码输入过长');
  }
  return value.toString('utf8').replace(/\r?\n$/, '');
}

export async function getPassword({ stdin = false, confirm = false } = {}) {
  const password = stdin ? await fromStdin() : await hidden('备份密码（不回显）: ');
  if (password.includes('\n') || password.includes('\r')) throw new Error('密码输入只能有一行');
  if (!stdin && confirm && password !== await hidden('再次输入密码: ')) throw new Error('两次密码不一致');
  return password;
}
