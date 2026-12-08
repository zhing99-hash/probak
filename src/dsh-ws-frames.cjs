function decodeFrame(data,isBinary) {
  if(isBinary)throw new Error('websocket binary frame not accepted');
  if(Buffer.byteLength(data)>64*1024*1024)throw new Error('websocket frame limit');
  let frame;try{frame=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}catch{throw new Error('websocket frame invalid');}
  if(!frame || Array.isArray(frame) || typeof frame!=='object' || !['item','error','end'].includes(frame.type) ||
    typeof frame.streamId!=='string' || !frame.streamId || frame.streamId.length>128)throw new Error('websocket envelope invalid');
  const allowed=frame.type==='item'?['type','streamId','value']:frame.type==='error'?['type','streamId','error']:['type','streamId'];
  if(Object.keys(frame).some(key=>!allowed.includes(key)))throw new Error('websocket envelope fields invalid');
  if(frame.type==='error' && (!frame.error || typeof frame.error.code!=='string'))throw new Error('websocket error envelope invalid');
  return frame;
}
module.exports={decodeFrame};
