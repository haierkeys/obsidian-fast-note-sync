// A file the user creates while the parent folder of a new download is being created must win,
// and the in-progress marker must not stay behind: next to a local file it would make recovery
// download over that file. Runs the real handler against an in-memory vault.
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/lib/sync/operator_file.ts'),'utf8')+'\nexport {handleFileChunkDownloadComplete as testComplete, captureDownloadGuard as testCapture};\n';
const transpiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const noop=()=>{};
class TFile{constructor(p,bytes){this.path=p;this.bytes=bytes;this.stat={size:bytes.length,ctime:1,mtime:100};}}
const m={exports:{}};
const helpers={dump:noop,dumpError:noop,isLargeBinarySyncRisk:()=>false,isPathExcluded:()=>false,checkAndNotifyCaseConflict:()=>false,notifySyncFailureOnce:noop,hashArrayBuffer:async()=>'h',getPluginDir:()=>'.plugin',logMemorySnapshot:noop};
vm.runInNewContext(transpiled,{module:m,exports:m.exports,console,Uint8Array,ArrayBuffer,Map,Set,Date,JSON,window:{setTimeout:()=>1,clearTimeout:noop},require:id=>{
 if(id==='obsidian')return{TFile,normalizePath:p=>p,Platform:{isMobile:false}};
 if(id==='../utils/helpers')return helpers;
 if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:noop,addOrUpdateLog:noop})}};
 if(id.includes('remote_path_guard'))return{blockAliasedRemoteMutation:()=>false};
 return {};
}});
const target='dir/new.bin';
async function scenario(localCreate){
 const files=new Map(),folders=new Set(),stored=new Map(),writes=[];
 const plugin={progressTracker:{recordDownloadComplete:noop},settings:{syncEnabled:true,cloudPreviewEnabled:false},syncState:{activeSyncContext:'ctx',pendingFilePushPageIndex:new Map()},
  pendingUploadHashes:new Map(),pendingDeleteFilePaths:new Set(),pendingFileDeleteAcks:new Set(),fileDownloadSessions:new Map(),lastSyncMtime:new Map(),downloadedFilesCount:0,
  app:{vault:{getFileByPath:p=>files.get(p),getFolderByPath:p=>folders.has(p)?{}:null,
   createFolder:async p=>{folders.add(p);if(localCreate)files.set(target,new TFile(target,[9]));},
   modifyBinary:async(f,b)=>{f.bytes=[...new Uint8Array(b)];writes.push('modify');},
   createBinary:async(p,b)=>{files.set(p,new TFile(p,[...new Uint8Array(b)]));writes.push('create');}}},
  lockManager:{withLock:async(_p,fn)=>fn()},addIgnoredFile:noop,removeIgnoredFile:noop,
  localStorageManager:{getMetadata:()=>0,setMetadata:noop,loadPending:k=>new Map(stored.get(k)||[]),savePending:(k,v)=>stored.set(k,[...v]),clearPending:k=>stored.delete(k)},
  fileHashManager:{setFileHash:noop},concurrencyLimiter:{releaseSlot:noop},recordSyncCompleted:noop,fileSyncTasks:{failed:0}};
 const s={commitGuard:await m.exports.testCapture(plugin,target),path:target,sessionId:'a',contentHash:'2',ctime:1,mtime:50,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([2]).buffer]]),pageIndex:1};
 plugin.fileDownloadSessions.set('a',s);
 await m.exports.testComplete(s,plugin);
 return{bytes:files.get(target)?.bytes??null,writes,marker:m.exports.hasPendingDownloadCommit(plugin,target)};
}
(async()=>{
 const control=await scenario(false);
 assert.deepEqual(control.bytes,[2],'uncontested download writes the file');
 assert.equal(control.marker,false,'marker cleared after a finished download');
 const raced=await scenario(true);
 assert.deepEqual(raced.bytes,[9],'file created locally while the folder was made is kept');
 assert.deepEqual(raced.writes,[],'nothing is written over it');
 assert.equal(raced.marker,false,'no in-progress marker left beside the local file');
 console.log('download folder-race tests passed (2 cases)');
})().catch(e=>{console.error(e);process.exitCode=1;});
