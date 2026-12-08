const path=require('node:path'),{fileURLToPath}=require('node:url'),{createHash}=require('node:crypto');
const LIMITS=Object.freeze({header:16*1024*1024,file:32*1024*1024,total:128*1024*1024,files:1000,catalog:100000});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function exact(fs,fd,size,position){const bytes=Buffer.alloc(size);let offset=0;while(offset<size){const read=fs.readSync(fd,bytes,offset,size-offset,position+offset);if(!read)throw Error('catalog-tail');offset+=read;}return bytes;}
function readCatalog(archive,fs){
  const fd=fs.openSync(archive,'r');let index;
  try{const size=fs.fstatSync(fd).size,initial=exact(fs,fd,16,0),header=initial.readUInt32LE(4),json=initial.readUInt32LE(12);
    if(json>LIMITS.header||json>header-8||header+8>size)throw Error('catalog-header');
    index=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(exact(fs,fd,json,16)));
  }finally{fs.closeSync(fd);}
  const root=archive+'.unpacked',entries=new Map();let visited=0;
  function visit(node,prefix,depth){if(depth>32)throw Error('catalog-depth');for(const [name,item]of Object.entries(node?.files||{})){
    if(++visited>LIMITS.catalog)throw Error('catalog-limit');
    if(!name||name==='.'||name==='..'||/[\\/\x00-\x1f]/.test(name)||!item||typeof item!=='object')throw Error('catalog-name');
    const relative=prefix+'/'+name;
    if(item.files)visit(item,relative,depth+1);
    else if(item.unpacked&&!item.link&&Number.isSafeInteger(item.size)&&item.size>=0&&item.size<=LIMITS.file&&item.integrity?.algorithm==='SHA256'&&/^[0-9a-f]{64}$/.test(item.integrity.hash||'')){
      const key=path.join(root,...relative.split('/')).toLowerCase();if(entries.has(key))throw Error('catalog-case');entries.set(key,{path:relative,size:item.size,sha256:item.integrity.hash});
    }
  }}visit(index.files?.node_modules,'node_modules',0);
  return {root,entries};
}
function createCodeVerifier(archive,fs){
  const {root,entries}=readCatalog(archive,fs),used=new Map();let total=0;
  function regular(file){let current=path.parse(file).root;const parts=file.slice(current.length).split(path.sep).filter(Boolean);
    for(let i=0;i<parts.length;i++){current=path.join(current,parts[i]);const stat=fs.lstatSync(current);if(stat.isSymbolicLink()||(i===parts.length-1?!stat.isFile():!stat.isDirectory()))throw Error('code-link');}
  }
  function entryFor(file){const entry=entries.get(path.normalize(file).toLowerCase());if(!entry||!/[.](?:cjs|mjs|js|json)$/i.test(file))throw Error('code-boundary');regular(file);return entry;}
  function remember(entry){if(used.has(entry.path))return;total+=entry.size;if(used.size>=LIMITS.files||total>LIMITS.total)throw Error('code-budget');used.set(entry.path,entry);}
  function verifyFile(file){const entry=entryFor(file),stat=fs.statSync(file);if(stat.size!==entry.size)throw Error('code-size');const content=fs.readFileSync(file);if(content.length!==entry.size||hash(content)!==entry.sha256)throw Error('code-integrity');remember(entry);return entry;}
  function packages(file){let directory=path.dirname(file);const rootKey=root.toLowerCase();while(directory.toLowerCase()===rootKey||directory.toLowerCase().startsWith(rootKey+path.sep)){
    const manifest=path.join(directory,'package.json');
    if(fs.existsSync(manifest)||entries.has(manifest.toLowerCase()))verifyFile(manifest);
    if(directory.toLowerCase()===rootKey)break;directory=path.dirname(directory);
  }}
  function checkURL(url){if(!url.startsWith('file:'))throw Error('code-url');const parsed=new URL(url);if(parsed.search||parsed.hash)throw Error('code-url');const file=fileURLToPath(parsed);entryFor(file);packages(file);return file;}
  return {root,entries,checkURL,verifyFile,
    verifySource(url,result){const file=checkURL(url),entry=entryFor(file);
      // Electron may leave the format of ordinary .js files for its native detector.
      if(!['commonjs','module','json',undefined].includes(result.format)||result.format===undefined&&!file.endsWith('.js')||result.source==null)throw Error('code-format');
      const content=Buffer.from(result.source);if(content.length!==entry.size||hash(content)!==entry.sha256)throw Error('code-source-integrity');remember(entry);return result;
    },
    verifyAll(){for(const entry of [...used.values()])verifyFile(path.join(root,...entry.path.split('/')));return {files:[...used.values()].sort((a,b)=>a.path.localeCompare(b.path,'en')),bytes:total};}
  };
}
function installCodeHooks(verifier,Module){
  if(typeof Module.registerHooks!=='function')throw Error('code-hooks-unavailable');
  return Module.registerHooks({
    resolve(name,context,next){const result=next(name,context);if(result.url.startsWith('node:')){if(!Module.isBuiltin(result.url))throw Error('code-builtin');}else verifier.checkURL(result.url);return result;},
    load(url,context,next){if(url.startsWith('node:')){if(!Module.isBuiltin(url))throw Error('code-builtin');return next(url,context);}verifier.checkURL(url);return verifier.verifySource(url,next(url,context));}
  });
}
module.exports={CODE_LIMITS:LIMITS,readCatalog,createCodeVerifier,installCodeHooks};
