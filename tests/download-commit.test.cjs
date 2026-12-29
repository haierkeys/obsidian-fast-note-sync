// Execute actual download handlers against an in-memory vault; no network or live vault.
// The guard compares file stats only (no read before the slot); a byte change that keeps
// mtime and size identical is out of scope.
const assert=require('node:assert/strict');
const { loadTsModule }=require('./helpers/load_ts.cjs');
const noop=()=>{};class TFile{constructor(p){this.path=p;this.stat={size:1,ctime:1,mtime:100};this.bytes=[0];}}
const errors=[];
const helpers={dump:noop,dumpError:(...a)=>errors.push(a.map(String)),isLargeBinarySyncRisk:()=>false,isPathExcluded:()=>false,checkAndNotifyCaseConflict:()=>false,notifySyncFailureOnce:noop,hashArrayBuffer:async b=>String(new Uint8Array(b)[0]),getPluginDir:()=>'.plugin',logMemorySnapshot:noop};
const m={exports:loadTsModule('src/lib/sync/operator_file.ts',{
 fallbackEmpty:true,
 globals:{window:{setTimeout:()=>1,clearTimeout:noop}},
 mocks:id=>{
  if(id==='obsidian')return{TFile,normalizePath:p=>p,Platform:{isMobile:false}};
  if(id.includes('utils/helpers'))return helpers;
  if(id.includes('sync_log_manager'))return{SyncLogManager:{getInstance:()=>({addLog:noop,addOrUpdateLog:noop})}};
  if(id.includes('remote_path_guard'))return{blockAliasedRemoteMutation:()=>false};
  if(id.includes('file_cloud_preview')||id.includes('http_api_service'))return{};
  return undefined;
 }
},{appendSource:'export {handleFileChunkDownloadComplete as testComplete, captureDownloadGuard as testCapture};'})};
function fixture(){
 const files=new Map([['example.bin',new TFile('example.bin')]]),writes=[],cache=[],meta=new Map(),reads=[];
 const plugin={progressTracker:{recordDownloadComplete:noop},settings:{syncEnabled:true,cloudPreviewEnabled:false},syncState:{activeSyncContext:'ctx',pendingFilePushPageIndex:new Map()},pendingUploadHashes:new Map(),pendingDeleteFilePaths:new Set(),pendingFileDeleteAcks:new Set(),fileDownloadSessions:new Map(),lastSyncMtime:new Map(),downloadedFilesCount:0,
  app:{vault:{getFileByPath:p=>files.get(p),getFolderByPath:()=>({}),createFolder:async()=>{},readBinary:async f=>{reads.push(f.path);return Uint8Array.from(f.bytes).buffer;},modifyBinary:async(f,b,o)=>{f.bytes=[...new Uint8Array(b)];Object.assign(f.stat,o,{size:b.byteLength});writes.push({kind:'modify',bytes:f.bytes});},createBinary:async(p,b,o)=>{const f=new TFile(p);f.bytes=[...new Uint8Array(b)];Object.assign(f.stat,o,{size:b.byteLength});files.set(p,f);writes.push({kind:'create',bytes:f.bytes});}}},
  lockManager:{withLock:async(_p,fn)=>fn()},addIgnoredFile:noop,removeIgnoredFile:noop,localStorageManager:{getMetadata:k=>meta.get(k)||0,setMetadata:(k,v)=>meta.set(k,v)},fileHashManager:{setFileHash:(...x)=>cache.push(x)},concurrencyLimiter:{releaseSlot:noop},recordSyncCompleted:noop,fileSyncTasks:{failed:0}};
 const session=async(id,byte)=>{const s={commitGuard:await m.exports.testCapture(plugin,'example.bin'),path:'example.bin',sessionId:id,contentHash:String(byte),ctime:1,mtime:50,lastTime:1000,size:1,totalChunks:1,chunks:new Map([[0,Uint8Array.from([byte]).buffer]]),pageIndex:1};plugin.fileDownloadSessions.set(id,s);return s;};
 return{plugin,files,writes,cache,reads,session,view:()=>({bytes:files.get('example.bin')?.bytes??null,mtime:files.get('example.bin')?.stat.mtime??null,exists:files.has('example.bin')})};
}
const results=[];async function run(name,setup,expect){const f=fixture();await setup(f);const actual=f.view();const normal=name.startsWith('normal')||name.startsWith('uncontested');assert.equal(f.plugin.fileSyncTasks.failed,normal?0:1,name+' failure accounting');assert.equal(f.cache.length,(normal||name.startsWith('older session'))?1:0,name+' acknowledged hash must only advance on commit');results.push({name,actual,expected:expect,protectionPassed:JSON.stringify(actual)===JSON.stringify(expect),writes:f.writes});}
(async()=>{
 for (const changeScope of [false, true]) {
  const f = fixture(), p = f.plugin, vault = p.app.vault;
  const session = await f.session("stream", 1);
  const size = 5 * 1024 * 1024;
  session.size = size;
  session.totalChunks = 2;
  session.chunks.set(1, new ArrayBuffer(size - 1));
  let released = 0, appended = 0;
  p.concurrencyLimiter = {slotGeneration: 0, releaseSlot: () => released++};
  vault.modifyBinary = async file => {
    file.stat.size = 1;
    m.exports.invalidateFileDownloads(p);
    p.concurrencyLimiter.slotGeneration++;
    if (changeScope) p.settings.vault = "other";
  };
  vault.appendBinary = async (file, chunk) => {
    appended++;
    file.stat.size += chunk.byteLength;
  };
  vault.adapter = {stat: async path => f.files.get(path).stat};
  await m.exports.testComplete(session, p);
  assert.equal(appended, changeScope ? 0 : 1, "only finish inside the original scope");
  assert.equal(f.cache.length, changeScope ? 0 : 1, "only record a completed write");
  assert.equal(released, 0, "an old finalizer cannot release the new connection's slot");
 }
 await run('normal download control',async f=>m.exports.testComplete(await f.session('a',2),f.plugin),{bytes:[2],mtime:50,exists:true});
 await run('unsent local edit during download',async f=>{const s=await f.session('a',2);f.files.get('example.bin').bytes=[9];f.files.get('example.bin').stat.mtime=200;f.plugin.pendingUploadHashes.set('example.bin','9');await m.exports.testComplete(s,f.plugin);},{bytes:[9],mtime:200,exists:true});
 await run('local delete during download',async f=>{const s=await f.session('a',2);f.files.delete('example.bin');f.plugin.pendingDeleteFilePaths.add('example.bin');await m.exports.testComplete(s,f.plugin);},{bytes:null,mtime:null,exists:false});
 await run('older session finishes after newer session',async f=>{const a=await f.session('a',1),b=await f.session('b',2);b.lastTime=2000;await m.exports.testComplete(b,f.plugin);await m.exports.testComplete(a,f.plugin);},{bytes:[2],mtime:50,exists:true});
 await run('retained finalizer after session map cancelled',async f=>{const a=await f.session('a',2);f.plugin.fileDownloadSessions.clear();f.plugin.syncState.activeSyncContext=null;await m.exports.testComplete(a,f.plugin);},{bytes:[0],mtime:100,exists:true});
 await run('sync disabled while finalizer awaiting commit',async f=>{const a=await f.session('a',2);f.plugin.settings.syncEnabled=false;await m.exports.testComplete(a,f.plugin);},{bytes:[0],mtime:100,exists:true});
 await run('disconnect invalidates retained session',async f=>{const a=await f.session('a',2);m.exports.invalidateFileDownloads(f.plugin);await m.exports.testComplete(a,f.plugin);},{bytes:[0],mtime:100,exists:true});
 await run('disabled while waiting for the path lock',async f=>{const a=await f.session('a',2);f.plugin.lockManager.withLock=async(_p,fn)=>{f.plugin.settings.syncEnabled=false;return fn();};await m.exports.testComplete(a,f.plugin);},{bytes:[0],mtime:100,exists:true});
 await run('uncontested absent file downloads',async f=>{f.files.clear();await m.exports.testComplete(await f.session('a',2),f.plugin);},{bytes:[2],mtime:50,exists:true});

 {const f=fixture();await f.session('a',2);await f.session('b',3);assert.equal(f.reads.length,0,'capturing the guard must not read local files');}
 {// receiveFileSyncChunkDownload: unsolicited replies are ignored; a changed server version is accepted.
  const f=fixture();const p=f.plugin;p.app.vault.adapter={exists:async()=>true,mkdir:async()=>{}};
  await m.exports.receiveFileSyncChunkDownload({path:'example.bin',sessionId:'s1',totalChunks:1,size:1,chunkSize:1,contentHash:'7',ctime:1,mtime:60},p);
  assert.equal(p.fileDownloadSessions.size,0,'reply without a pending request must not create a session');
  p.fileDownloadSessions.set('temp_example.bin',{commitGuard:await m.exports.testCapture(p,'example.bin'),path:'example.bin',contentHash:'old',ctime:1,mtime:50,lastTime:5,sessionId:'',totalChunks:0,size:1,pageIndex:2,initialSlotKey:'download_example.bin'});
  await m.exports.receiveFileSyncChunkDownload({path:'example.bin',sessionId:'s2',totalChunks:1,size:1,chunkSize:1,contentHash:'7',ctime:1,mtime:60},p);
  const s=p.fileDownloadSessions.get('s2');assert.ok(s,'reply for a pending request with newer server metadata must proceed');
  assert.equal(s.contentHash,'7');assert.equal(s.pageIndex,2);assert.ok(s.commitGuard,'guard carried to the real session');
  assert.equal(p.fileDownloadSessions.has('temp_example.bin'),false);}
 {// A server rename redirects a running download: the content must land on the new path.
  const redirect=async({temp=false,before=()=>{},after=()=>{}}={})=>{
   const f=fixture(),p=f.plugin;f.files.delete('example.bin');p.app.vault.adapter={exists:async()=>true,mkdir:async()=>{}};before(f);
   const s=await f.session('a',2);
   if(temp){p.fileDownloadSessions.clear();p.fileDownloadSessions.set('temp_example.bin',{...s,sessionId:'',totalChunks:0,chunks:new Map()});}
   await m.exports.receiveFileSyncRename({oldPath:'example.bin',path:'moved.bin',contentHash:'2',pageIndex:3},p);
   after(f);
   if(temp){await m.exports.receiveFileSyncChunkDownload({path:'example.bin',sessionId:'a',totalChunks:1,size:1,chunkSize:1,contentHash:'2',ctime:1,mtime:50},p);
    Object.assign(p.fileDownloadSessions.get('a'),{tempDir:undefined}).chunks=new Map([[0,Uint8Array.from([2]).buffer]]);}
   await m.exports.testComplete(p.fileDownloadSessions.get('a'),p);return f;};
  for(const temp of [false,true]){const f=await redirect({temp});
   assert.deepEqual(f.files.get('moved.bin')?.bytes,[2],'redirected download lands on the new path, temp='+temp);
   assert.equal(f.files.has('example.bin'),false);assert.equal(f.plugin.fileSyncTasks.failed,0);}
  const g=await redirect({after:f=>{f.files.set('moved.bin',new TFile('moved.bin'));}});
  assert.deepEqual(g.files.get('moved.bin').bytes,[0],'a local file created at the new path after the redirect is kept');
  assert.equal(g.plugin.fileSyncTasks.failed,1);}
 assert.equal(results[0].protectionPassed,true,'control must work');
 for(const r of results)assert.equal(r.protectionPassed,true,r.name);
 console.log('download commit race tests passed ('+results.length+' cases)');

})().catch(e=>{console.error(e);process.exitCode=1;});
