import {proveDshWebSocket} from './prove-dsh-host.js';
if(process.argv.length<3 || process.argv.length>5){console.error('用法：node scripts/prove-dsh-websocket.js <可信 DSH 安装目录> [none|zstd] [1–30轮]');process.exitCode=1;}
else proveDshWebSocket({install:process.argv[2],compression:process.argv[3]??'zstd',turns:Number(process.argv[4]??1)})
  .then(report=>console.log(JSON.stringify(report,null,2))).catch(()=>{console.error('DSH WebSocket 合成证明未通过；未输出原生响应或会话内容。');process.exitCode=1;});
