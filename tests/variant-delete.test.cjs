// NFD/NFC duplicate deletes, run against the real receiveFileSyncDelete with an in-memory vault (no network, no live vault).
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/lib/sync/operator_file.ts'),'utf8');
const transpiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const noop=()=>{};
class TFile{constructor(p){this.path=p;this.stat={size:0,ctime:1,mtime:100};}}
let fileInfo=async()=>null;const infoCalls=[];const logs=[];
const helpers={dump:noop,dumpError:noop,isPathExcluded:()=>false,hashContent:p=>'ph:'+p,vaultDelete:async(v,f)=>v.delete(f)};
const m={exports:{}};
vm.runInNewContext(transpiled,{module:m,exports:m.exports,console,Uint8Array,ArrayBuffer,Map,Set,Date,JSON,Array,Number,String,Math,window:{setTimeout:()=>1,clearTimeout:noop},require:id=>{
 if(id==='obsidian')return{TFile,normalizePath:p=>p.normalize('NFC'),Platform:{isMobile:false}};
 if(id==='../utils/helpers')return helpers;
 if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:(...a)=>logs.push(a),addOrUpdateLog:noop})}};
 if(id.includes('http_api_service'))return{HttpApiService:class{async getFileInfo(p){infoCalls.push(p);return fileInfo(p);}}};
 return {};
}});
const E=m.exports;
const nfc='資料/ガイド.pdf',nfd=nfc.normalize('NFD');
function fixture(){
 const files=new Map([[nfc,new TFile(nfc)]]),deleted=[];
 const plugin={settings:{syncEnabled:true,cloudPreviewEnabled:false,vault:'v'},lastSyncMtime:new Map(),lastSyncPathDeleted:new Set(),
  app:{vault:{getFileByPath:p=>files.get(p),delete:async f=>{deleted.push(f.path);files.delete(f.path);}}},
  lockManager:{withLock:async(_p,fn)=>fn()},addIgnoredFile:noop,removeIgnoredFile:noop,
  localStorageManager:{getMetadata:()=>0,setMetadata:noop},fileHashManager:{removeFileHash:noop},recordSyncCompleted:noop,fileSyncTasks:{failed:0}};
 return{plugin,deleted};
}
(async()=>{
 assert.notEqual(nfc,nfd);
 // 1. Canonical (NFC) record still on the server: the NFD delete keeps the local file.
 infoCalls.length=0;fileInfo=async()=>({path:nfc});let f=fixture();await E.receiveFileSyncDelete({path:nfd},f.plugin);
 assert.deepEqual(f.deleted,[],'kept: canonical record still exists');assert.deepEqual(infoCalls,[nfc],'looked up the canonical path');
 assert.ok(logs.some(l=>l[1]==='FileDeleteVariantSkipped'),'logged the skip');
 // 2. No canonical record (server answers with an error): delete as before.
 fileInfo=async()=>{throw new Error('not found')};f=fixture();await E.receiveFileSyncDelete({path:nfd},f.plugin);assert.deepEqual(f.deleted,[nfc],'deleted: only the NFD record existed');
 // 3. Empty answer: delete as before.
 fileInfo=async()=>null;f=fixture();await E.receiveFileSyncDelete({path:nfd},f.plugin);assert.deepEqual(f.deleted,[nfc]);
 // 4. Canonical delete path: no lookup, delete as before.
 infoCalls.length=0;fileInfo=async()=>({path:nfc});f=fixture();await E.receiveFileSyncDelete({path:nfc},f.plugin);
 assert.deepEqual(f.deleted,[nfc]);assert.equal(infoCalls.length,0,'no lookup for canonical paths');
 assert.equal(f.plugin.fileSyncTasks.failed,0);
 console.log('variant delete tests passed (4 cases)');
})().catch(e=>{console.error(e);process.exitCode=1;});
