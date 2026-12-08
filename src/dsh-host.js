import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDshPreparedCopy } from './dsh-prepare.js';
import { runDshWorker } from './dsh-native.js';
import { stableFile } from './file-io.js';

const WORKER = fileURLToPath(new URL('./dsh-host-worker.cjs',import.meta.url));

function checkHost(options,transport) {
  return withDshPreparedCopy(options,async ({runtime,temporary,copy,entries,plan,reading,root}) => {
    const result = await runDshWorker(runtime,WORKER,{install:runtime.root,home:copy,stateRoot:path.join(temporary,'host-state'),
      project:plan.project,compression:plan.compression,sessions:reading.sessions,expectedHistorySha256:reading.historySha256,transport},temporary);
    if (result.historySha256 !== reading.historySha256 || result.sessions !== reading.sessions || result.events !== reading.events ||
        result.agentsCreated !== 0 || result.liveSessionsCreated !== 0 || result.llmProviders !== 0 || result.webServerMounted !== false ||
        result.searchIndexOpened !== false || result.transport !== transport || result.composition !==
          (transport==='http-official-client-loopback'?'migration-official-client-read-v1':transport==='http-websocket-loopback'?'migration-websocket-read-v1':transport==='http-loopback'?'migration-http-read-v1':'migration-cold-read-v1')) throw new Error('DSH Host 未返回完整受控读取证据');
    if(transport!=='direct-host-services') {
      const g=result.gateway;
      if(!g || g.bindHost!=='127.0.0.1' || g.authentication!=='launch-token-cookie' || g.serverClosed!==true ||
        g.unauthenticatedStatus!==401 || g.invalidCookieStatus!==401 || g.foreignOriginStatus!==403 ||
        g.deniedReadCode!=='remote-access/denied' || g.deniedWriteCode!=='remote-access/denied' || g.disposedPeerCode!=='gateway/peer-disposed' ||
        g.invalidArgumentsCode!=='gateway/arguments-invalid' || g.malformedEnvelopeCode!=='gateway/bad-request' ||
        g.readRequests<4 || JSON.stringify(g.methods)!==JSON.stringify(['events','list','projections','state']))throw new Error('DSH Gateway 未返回完整准入和关闭证据');
    }
    if(transport==='http-websocket-loopback'){
      const w=result.gateway.websocket;
      if(!w || w.unauthenticatedStatus!==401 || w.invalidCookieStatus!==401 || w.foreignOriginStatus!==403 || w.closed!==true ||
        w.snapshots!==2*reading.sessions || w.reconnectSnapshots!==reading.sessions || w.physicalDisconnects!==reading.sessions ||
        w.stateBaselines!==2*reading.sessions || w.projectionReadiness!==reading.sessions || w.cancelSent<5*reading.sessions)
        throw new Error('DSH WebSocket 未返回完整快照、准入和关闭证据');
    }
    if(transport==='http-official-client-loopback'){
      const client=result.gateway.officialClient;
      if(!client||client.implementation!=='installed-node-client'||client.descriptorMode!=='generated-client'||
        !client.inputCodecRejected||!client.resultCodecRejected||!client.closed||client.snapshots!==reading.sessions||
        client.stateBaselines!==reading.sessions||client.projectionReadiness!==reading.sessions||
        client.socketsOpened<1||client.socketsClosed!==client.socketsOpened||client.cancelSent<3*reading.sessions)
        throw new Error('DSH 官方客户端未返回完整读取与关闭证据');
    }
    for (const entry of entries.filter(e => e.kind === 'file')) {
      const metadata = await stableFile(path.join(copy,...entry.path.split('/')),{maxBytes:entry.size});
      if (metadata.sha256 !== entry.sha256) throw new Error('Host 读取改变了会话或附件副本');
    }
    return {status:transport==='http-official-client-loopback'?'dsh-client-read-passed':transport==='http-websocket-loopback'?'dsh-websocket-read-passed':transport==='http-loopback'?'dsh-transport-read-passed':'dsh-host-read-passed',home:root,project:plan.project,runtimeVersion:runtime.version,runtimeCommit:runtime.commit,...result,
      nativeResume:'unverified',limitations:[transport!=='direct-host-services'?'固定服务组合经同版 Connection/Gateway 的本机 HTTP 读取，并可另核对被动 WebSocket 快照；会话表面另经应用查询层。':
        '固定服务组合直接调用同版 SessionController：列表、分页历史、非活跃状态、目录投影与会话表面。',
        '只在临时副本运行；工作区元数据和临时连接凭据写入独立临时状态目录。',
        transport==='http-official-client-loopback'?'固定安装包的 Node Connection/Gateway 和七个生成式 Remote 描述符读取通过；未加载完整会话 UI、浏览器、自动重连或模型续聊。':
        transport==='http-websocket-loopback'?'验证被动快照、状态基线、投影就绪与断开后重建；不写入新事件，未验证实时增量连续性、浏览器、生成式 schema 或模型续聊。':
        transport==='http-loopback'?'四个读取接口经临时本机 HTTP；Peer 授权另经实际 Connection Fetch，未验证浏览器、WebSocket、生成式 schema 或模型续聊。':
          '未启动完整桌面/Web Host、网络监听或客户端；未验证传输认证、侧栏渲染、真实模型续聊或完整插件配置。']};
  });
}
export function checkDshHost(options) { return checkHost(options,'direct-host-services'); }
export function checkDshTransport(options) { return checkHost(options,'http-loopback'); }
export function checkDshWebSocket(options) { return checkHost(options,'http-websocket-loopback'); }
export function checkDshClient(options) { return checkHost(options,'http-official-client-loopback'); }
