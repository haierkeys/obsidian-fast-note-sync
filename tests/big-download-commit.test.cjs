// Large attachment commits, interrupted-write recovery and mobile mtime updates, run against the real handlers with an in-memory vault (no network, no live vault).
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),assert=require('node:assert/strict');
const ts=require('typescript');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'src/lib/sync/operator_file.ts'),'utf8')+'\nexport {handleFileChunkDownloadComplete as testComplete};\n';
const transpiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const noop=()=>{};
const MiB=1024*1024;
class TFile{constructor(p){this.path=p;this.stat={size:0,ctime:1,mtime:100};this.data=new Uint8Array(0);}}
const Platform={isMobile:false};
const logs=[];
const helpers={dump:noop,dumpError:noop,isLargeBinarySyncRisk:()=>false,describeBinarySyncLimit:()=>'',isPathExcluded:()=>false,checkAndNotifyCaseConflict:()=>false,
 hashArrayBuffer:async b=>'h'+b.byteLength,hashFileAsync:async(app,p)=>'h'+(app.vault.getFileByPath(p)?.data.byteLength??0),hashContent:p=>'ph:'+p,getPluginDir:()=>'.plugin',logMemorySnapshot:noop,getSafeCtime:s=>s.ctime,sleep:async()=>{},vaultDelete:async(v,f)=>v.trash(f)};
const m={exports:{}};
vm.runInNewContext(transpiled,{module:m,exports:m.exports,console,Uint8Array,ArrayBuffer,Map,Set,Date,JSON,Array,Number,String,Math,window:{setTimeout:()=>1,clearTimeout:noop},require:id=>{
 if(id==='obsidian')return{TFile,normalizePath:p=>p.normalize('NFC'),Platform};
 if(id==='../utils/helpers')return helpers;
 if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:(...a)=>logs.push(a),addOrUpdateLog:noop})}};
 return {};
}});
const E=m.exports;
const bytes=(n,seed)=>{const a=new Uint8Array(n);for(let i=0;i<n;i+=4096)a[i]=(i/4096+seed)&255;return a;};
const same=(a,b)=>a.byteLength===b.byteLength&&a.every((v,i)=>v===b[i]);

function fixture({withAppend=true,existing=null}={}){
 const files=new Map(),tmp=new Map(),writes=[],cache=[],meta=new Map(),store=new Map(),sent=[];
 if(existing){const f=new TFile('rec.m4a');f.data=existing;f.stat.size=existing.byteLength;files.set('rec.m4a',f);}
 const vault={
  getFileByPath:p=>files.get(p),getFolderByPath:()=>({}),createFolder:async()=>{},
  readBinary:async f=>f.data.slice().buffer,
  modifyBinary:async(f,b,o)=>{f.data=new Uint8Array(b).slice();f.stat.size=f.data.byteLength;Object.assign(f.stat,o||{});writes.push({kind:'modify',size:b.byteLength,o});},
  createBinary:async(p,b,o)=>{const f=new TFile(p);f.data=new Uint8Array(b).slice();f.stat.size=f.data.byteLength;Object.assign(f.stat,o||{});files.set(p,f);writes.push({kind:'create',size:b.byteLength,o});},
  adapter:{
   exists:async p=>tmp.has(p)||files.has(p),readBinary:async p=>tmp.get(p).slice().buffer,mkdir:async()=>{},rmdir:async()=>{},
   stat:async p=>tmp.has(p)?{type:'file',size:tmp.get(p).byteLength}:files.has(p)?{type:'file',size:files.get(p).data.byteLength,mtime:files.get(p).stat.mtime}:null,
  },
 };
 if(withAppend)vault.appendBinary=async(f,b,o)=>{if(vault.failAppendAt!==undefined&&writes.filter(w=>w.kind==='append').length===vault.failAppendAt)throw new Error('killed');const n=new Uint8Array(f.data.byteLength+b.byteLength);n.set(f.data);n.set(new Uint8Array(b),f.data.byteLength);f.data=n;f.stat.size=n.byteLength;Object.assign(f.stat,o||{});writes.push({kind:'append',size:b.byteLength,o});};
 const plugin={settings:{syncEnabled:true,cloudPreviewEnabled:false,vault:'v'},syncState:{activeSyncContext:'ctx',pendingFilePushPageIndex:new Map()},
  pendingUploadHashes:new Map(),pendingDeleteFilePaths:new Set(),pendingFileDeleteAcks:new Map(),fileDownloadSessions:new Map(),lastSyncMtime:new Map(),lastSyncPathDeleted:new Set(),downloadedFilesCount:0,totalFilesToDownload:0,
  app:{vault},lockManager:{withLock:async(_p,fn)=>fn()},addIgnoredFile:noop,removeIgnoredFile:noop,isIgnoredFile:()=>false,
  localStorageManager:{getMetadata:k=>meta.get(k)||0,setMetadata:(k,v)=>meta.set(k,v),loadPending:k=>new Map(store.get(k)||[]),savePending:(k,mp)=>store.set(k,[...mp]),clearPending:k=>store.delete(k)},
  fileHashManager:{setFileHash:(...x)=>cache.push(x),getPathHash:()=>null,getValidHash:()=>null,removeFileHash:noop},
  concurrencyLimiter:{releaseSlot:noop,waitForSlot:async()=>true},recordSyncCompleted:noop,progressTracker:{recordDownloadComplete:noop},fileSyncTasks:{failed:0},
  websocket:{SendMessage:(a,d)=>sent.push([a,d])}};
 const session=async(chunks,{memory=false}={})=>{
  const size=chunks.reduce((s,c)=>s+c.byteLength,0);
  const s={path:'rec.m4a',sessionId:'s1',contentHash:'h'+size,ctime:1,mtime:5000,lastTime:1000,size,totalChunks:chunks.length,pageIndex:1};
  if(memory)s.chunks=new Map(chunks.map((c,i)=>[i,c.buffer]));
  else{s.tempDir='.plugin/temp-chunks/s1';s.downloadedChunks=new Set(chunks.map((_,i)=>i));chunks.forEach((c,i)=>tmp.set(`${s.tempDir}/${i}.bin`,c));}
  plugin.fileDownloadSessions.set('s1',s);return s;};
 return{plugin,files,writes,cache,store,sent,session,vault};
}
const chunks3=()=>[bytes(2*MiB+7,1),bytes(2*MiB,2),bytes(2*MiB-3,3)];
const joined=cs=>{const n=new Uint8Array(cs.reduce((s,c)=>s+c.byteLength,0));let o=0;for(const c of cs){n.set(c,o);o+=c.byteLength;}return n;};

(async()=>{
 // 1. Large download over an existing file is appended chunk by chunk; no whole-file write.
 {const cs=chunks3();const f=fixture({existing:bytes(3*MiB,9)});const s=await f.session(cs);await E.testComplete(s,f.plugin);
  const file=f.files.get('rec.m4a');assert.ok(same(file.data,joined(cs)),'content must equal the downloaded chunks');
  assert.deepEqual(f.writes.map(w=>[w.kind,w.size]),[['modify',cs[0].byteLength],['append',cs[1].byteLength],['append',cs[2].byteLength]],'one chunk per write');
  assert.equal(JSON.stringify(f.writes.at(-1).o),JSON.stringify({ctime:1,mtime:5000}),'times set on the last append');
  assert.equal(f.plugin.fileSyncTasks.failed,0);assert.equal(f.cache.length,1,'hash recorded');
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false,'marker cleared after a complete write');
  assert.equal(f.store.has('pendingDownloadCommits'),false,'persisted marker cleared');}
 // 2. New file: created from the first chunk, then appended.
 {const cs=chunks3();const f=fixture();const s=await f.session(cs);await E.testComplete(s,f.plugin);
  assert.deepEqual(f.writes.map(w=>w.kind),['create','append','append']);assert.ok(same(f.files.get('rec.m4a').data,joined(cs)));}
 // 3. Write interrupted mid-way: marker stays, file is not uploaded, delete is not reported.
 {const cs=chunks3();const f=fixture({existing:bytes(3*MiB,9)});f.vault.failAppendAt=1;const s=await f.session(cs);await E.testComplete(s,f.plugin);
  assert.equal(f.plugin.fileSyncTasks.failed,1,'failure counted');assert.equal(f.cache.length,0,'hash not advanced');
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),true,'marker kept for the truncated file');
  assert.ok(f.store.get('pendingDownloadCommits')?.length===1,'marker persisted');
  await E.fileModify(f.files.get('rec.m4a'),f.plugin,false,true);
  assert.equal(f.sent.filter(x=>x[0]==='FileUploadCheck').length,0,'truncated file must not be uploaded');
  // Recovery after the round: the truncated file is downloaded again.
  const n=await E.recoverInterruptedDownloads(f.plugin);assert.equal(n,1);
  const req=f.sent.find(x=>x[0]==='FileChunkDownload');assert.ok(req,'re-download requested');assert.equal(req[1].path,'rec.m4a');
  assert.ok(f.plugin.fileDownloadSessions.has('temp_rec.m4a'),'pending download session created');
  assert.equal(JSON.parse(f.store.get('pendingDownloadCommits')[0][1]).attempts,1,'attempt counted');}
 // 4. Marker restored after a restart (from storage) keeps protecting the path.
 {const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,contentHash:'h'+6*MiB,startedAt:1})]]);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),true,'marker loaded from storage');
  await E.fileModify(f.files.get('rec.m4a'),f.plugin,false,true);assert.equal(f.sent.length,0);
  // A later successful download clears it.
  const cs=chunks3();const s=await f.session(cs);await E.testComplete(s,f.plugin);assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false);}
 // 5. Write actually finished before the crash: recovery only records the cache, no download.
 {const cs=chunks3();const full=joined(cs);const f=fixture({existing:full});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:full.byteLength,mtime:5000,ctime:1,contentHash:'h'+full.byteLength,startedAt:1})]]);
  const n=await E.recoverInterruptedDownloads(f.plugin);assert.equal(n,0);assert.equal(f.sent.length,0);assert.equal(f.cache.length,1);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false);}
 // 6. Recovery gives up after three tries but keeps protecting the file.
 {const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1,attempts:3})]]);
  const n=await E.recoverInterruptedDownloads(f.plugin);assert.equal(n,0);assert.equal(f.sent.length,0);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),true);assert.ok(logs.some(l=>l[1]==='FileDownloadRecover'&&l[3]==='error'));}
 // 7. Server deletes the path: marker dropped.
 {const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1})]]);
  f.vault.trash=async fl=>{f.files.delete(fl.path);};await E.receiveFileSyncDelete({path:'rec.m4a'},f.plugin);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false);assert.equal(f.files.has('rec.m4a'),false);}
 // 8. Obsidian without appendBinary: one whole write, as before.
 {const cs=chunks3();const f=fixture({withAppend:false,existing:bytes(10,1)});const s=await f.session(cs);await E.testComplete(s,f.plugin);
  assert.deepEqual(f.writes.map(w=>[w.kind,w.size]),[['modify',joined(cs).byteLength]]);assert.ok(same(f.files.get('rec.m4a').data,joined(cs)));}
 // 9. Small download (<= 5 MiB) keeps the single write.
 {const cs=[bytes(MiB,1),bytes(MiB,2)];const f=fixture();const s=await f.session(cs,{memory:true});await E.testComplete(s,f.plugin);
  assert.deepEqual(f.writes.map(w=>w.kind),['create']);}
 // 10. A missing chunk never touches the existing file.
 {const cs=chunks3();const old=bytes(3*MiB,9);const f=fixture({existing:old});const s=await f.session(cs);s.downloadedChunks.delete(1);
  [...f.vault.adapter.stat.toString()];await (async()=>{const p=`${s.tempDir}/1.bin`;const tmpStat=f.vault.adapter.stat;f.vault.adapter.stat=async q=>q===p?null:tmpStat(q);})();
  await E.testComplete(s,f.plugin);assert.equal(f.writes.length,0,'no write');assert.ok(same(f.files.get('rec.m4a').data,old));assert.equal(f.plugin.fileSyncTasks.failed,1);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false,'no marker when nothing was written');}
 // 11. Mobile mtime update: large file is not rewritten; small file still is.
 {Platform.isMobile=true;
  const f=fixture({existing:bytes(6*MiB,1)});await E.receiveFileSyncMtime({path:'rec.m4a',mtime:7000,ctime:1,lastTime:10},f.plugin);
  assert.equal(f.writes.length,0,'large file not rewritten on mobile');assert.equal(f.plugin.lastSyncMtime.get('rec.m4a'),7000);
  const g=fixture({existing:bytes(1000,1)});await E.receiveFileSyncMtime({path:'rec.m4a',mtime:7000,ctime:1,lastTime:10},g.plugin);
  assert.deepEqual(g.writes.map(w=>w.kind),['modify'],'small file still rewritten');
  Platform.isMobile=false;
  const h=fixture({existing:bytes(6*MiB,1)});await E.receiveFileSyncMtime({path:'rec.m4a',mtime:7000,ctime:1,lastTime:10},h.plugin);
  assert.deepEqual(h.writes.map(w=>w.kind),['modify'],'desktop behaviour unchanged');}
 // 12. Recovery attempt counter expires after the 1-day cooldown while keeping the marker protected.
 {const now=Date.now();
  const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1,attempts:4,lastAttemptAt:now-1000})]]);
  assert.equal(await E.recoverInterruptedDownloads(f.plugin),0,'still in cooldown');assert.equal(f.sent.length,0);
  const g=fixture({existing:bytes(1000,1)});g.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1,attempts:4,lastAttemptAt:now-E.DOWNLOAD_RECOVERY_COOLDOWN_MS-1000})]]);
  assert.equal(await E.recoverInterruptedDownloads(g.plugin),1,'retried after 1-day cooldown');
  assert.equal(E.hasPendingDownloadCommit(g.plugin,'rec.m4a'),true,'marker kept during recovery');
  const saved=JSON.parse(g.store.get('pendingDownloadCommits')[0][1]);
  assert.equal(saved.attempts,1,'attempt counter reset to 1');assert.ok(saved.lastAttemptAt>=now,'lastAttemptAt refreshed');}
 // 13. resetDownloadCommitAttempts resets attempts/cooldown immediately while keeping the marker.
 {const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1,attempts:4,lastAttemptAt:Date.now()})]]);
  E.resetDownloadCommitAttempts(f.plugin);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),true,'marker preserved');
  const reset=JSON.parse(f.store.get('pendingDownloadCommits')[0][1]);
  assert.equal(reset.attempts,undefined,'attempts cleared');assert.equal(reset.lastAttemptAt,undefined,'lastAttemptAt cleared');
  assert.equal(await E.recoverInterruptedDownloads(f.plugin),1,'immediate recovery allowed');}
 // 14. clearAllDownloadCommits clears both memory cache and persisted storage.
 {const f=fixture({existing:bytes(1000,1)});f.store.set('pendingDownloadCommits',[['rec.m4a',JSON.stringify({size:6*MiB,mtime:5000,ctime:1,startedAt:1})]]);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),true,'marker loaded');
  E.clearAllDownloadCommits(f.plugin);
  assert.equal(E.hasPendingDownloadCommit(f.plugin,'rec.m4a'),false,'memory marker cleared');
  assert.equal(f.store.has('pendingDownloadCommits'),false,'persisted marker cleared');}
 console.log('big download commit tests passed (14 groups)');
})().catch(e=>{console.error(e);process.exitCode=1;});
