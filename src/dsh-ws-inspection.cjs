const {isDeepStrictEqual}=require('node:util');
const {openMux,expectRefusal}=require('./dsh-ws-client.cjs');

async function createWebSocketInspection(WebSocket,origin,cookie) {
  const noCookie=await expectRefusal(WebSocket,origin,{},401);
  const badCookie=await expectRefusal(WebSocket,origin,{cookie:cookie.split('=')[0]+'=invalid-migration-cookie'},401);
  const badOrigin=await expectRefusal(WebSocket,origin,{cookie,origin:'http://migration-untrusted.invalid'},403);
  const carriers=[];let main=await openMux(WebSocket,origin,cookie);carriers.push(main);
  const evidence={unauthenticatedStatus:noCookie,invalidCookieStatus:badCookie,foreignOriginStatus:badOrigin,
    snapshots:0,reconnectSnapshots:0,stateBaselines:0,projectionReadiness:0,cancelSent:0,physicalDisconnects:0,closed:false};
  function snapshot(frame,header,events,cwd) {
    const cursor=events.at(-1)?.seq??-1;
    if(frame?.type!=='snapshot' || frame.cursor!==cursor || frame.hasMore!==false || !isDeepStrictEqual(frame.header,header) ||
      !isDeepStrictEqual(frame.records,events.map(event=>({type:'event',event}))) || frame.projections?.asOfSeq!==cursor ||
      frame.projections.values.workingDirectory!==cwd)throw new Error('websocket snapshot mismatch');
  }
  function follow(client,id) {return client.open('session/follow',{address:{kind:'session',sessionId:id},activate:false,maxMessages:100000});}
  async function inspectSession(header,events,cwd) {
    const id=header.id,cursor=events.at(-1)?.seq??-1;
    const history=follow(main,id),state=main.open('session/observeState',{sessionId:id}),projection=main.open('session/observeProjections',{sessionId:id});
    snapshot(await main.next(history),header,events,cwd);evidence.snapshots++;
    const baseline=await main.next(state);
    if(baseline.cursor!==cursor || baseline.active || baseline.running || baseline.queue!==null || baseline.pendingInput.length)throw new Error('websocket state mismatch');
    evidence.stateBaselines++;
    if((await main.next(projection))?.type!=='ready')throw new Error('websocket projection readiness');
    evidence.projectionReadiness++;
    main.cancel(projection);
    // Cancelling one logical stream must leave the physical carrier useful.
    const again=main.open('session/observeState',{sessionId:id});
    if(!isDeepStrictEqual(await main.next(again),baseline))throw new Error('websocket multiplex isolation');
    evidence.stateBaselines++;main.cancel(again);main.cancel(history);main.cancel(state);
    // Keep one passive subscription open, then drop the physical connection and read a fresh baseline.
    const pending=follow(main,id);snapshot(await main.next(pending),header,events,cwd);evidence.snapshots++;
    await main.close(true);evidence.physicalDisconnects++;
    main=await openMux(WebSocket,origin,cookie);carriers.push(main);
    const reopened=follow(main,id);snapshot(await main.next(reopened),header,events,cwd);evidence.reconnectSnapshots++;main.cancel(reopened);
  }
  async function close() {
    if(evidence.closed)return;
    const results=await Promise.allSettled(carriers.map(carrier=>carrier.close()));
    evidence.cancelSent=carriers.reduce((sum,c)=>sum+c.stats().cancelSent,0);
    const failed=results.find(result=>result.status==='rejected');
    if(failed)throw failed.reason;
    evidence.closed=true;
  }
  return {inspectSession,close,evidence};
}
module.exports={createWebSocketInspection};
