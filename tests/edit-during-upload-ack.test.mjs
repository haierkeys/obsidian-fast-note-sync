// Regression tests for issue #304: edits made while an upload is in flight (or waiting for
// a concurrency slot) must not be masked by the old upload's Ack; the latest content is re-uploaded.
// Run: node tests/edit-during-upload-ack.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const timers = new Map();
let nextTimerId = 1;

const windowStub = {
  setTimeout: (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  },
  clearTimeout: (id) => { timers.delete(id); },
};

const drain = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

const fireTimers = async () => {
  while (timers.size > 0) {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const fn of callbacks) fn();
    await drain();
  }
};

const hashString = (content) => {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) - hash + content.charCodeAt(i)) & 0xffffffff;
  }
  return String(hash);
};

const hashBytes = (bytes) => {
  let hash = 0;
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash << 5) - hash + bytes[i]) & 0xffffffff;
  }
  return String(hash);
};

const noop = () => {};

class TFile {
  constructor(path) {
    this.path = path;
    this.stat = { mtime: 100, ctime: 100, size: 0 };
  }
}
class TAbstractFile {}
class TFolder { constructor(path) { this.path = path; this.children = []; } }

const obsidianStub = {
  TFile,
  TAbstractFile,
  TFolder,
  normalizePath: (p) => p.normalize('NFC'),
  Platform: { isMobile: false },
  App: class {},
};

const logger = {
  getInstance: () => ({
    addLog: noop,
    addOrUpdateLog: noop,
    logReceivedMessage: noop,
    logSentMessage: noop,
  }),
};

const helpers = {
  dump: noop,
  dumpError: noop,
  hashContent: hashString,
  hashContentAsync: async (content) => hashString(content),
  hashArrayBuffer: async (buffer) => hashBytes(new Uint8Array(buffer)),
  hashFileAsync: async (app, path) => {
    const stat = await app.vault.adapter.stat(path);
    if (!stat) return '0';
    const buffer = await app.vault.adapter.readBinary(path);
    return hashBytes(new Uint8Array(buffer));
  },
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  configIsPathExcluded: () => false,
  isPathInConfigSyncDirs: () => true,
  getSafeCtime: (stat) => stat?.ctime ?? 0,
  getPluginDir: () => '.plugin',
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => '50 MB',
  logMemorySnapshot: noop,
  checkAndNotifyCaseConflict: () => false,
  showSyncNotice: () => ({ setMessage: noop, hide: noop }),
  vaultDelete: async (vault, file) => vault.trash(file),
  sleep: async () => {},
  yieldToMain: async () => {},
  formatFileSize: (n) => String(n),
  generateUUID: () => 'uuid',
  getConfigSyncCustomDirs: () => [],
  waitForFolderEmpty: async () => true,
};

const requireStub = (id) => {
  switch (id) {
    case 'obsidian': return obsidianStub;
    case './remote_path_guard': return { blockAliasedRemoteMutation: () => false };
    case '../utils/helpers': return helpers;
    case './sync_log_manager': return { SyncLogManager: logger };
    case '../storage/file_cloud_preview': return { FileCloudPreview: { isRestrictedType: () => false } };
    case '../api/http_api_service': return { HttpApiService: class { async getFileInfo() { return null; } } };
    case '../../i18n/lang': return { $: (key) => key };
    default: throw new Error(`Unexpected require in test: ${id}`);
  }
};

function loadOperator(name) {
  const source = fs.readFileSync(`src/lib/sync/${name}.ts`, 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    window: windowStub,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    require: requireStub,
  });
  return module.exports;
}

// Mirrors FileHashManager / ConfigHashManager baseline+cache semantics closely enough to
// assert the observable invariants (getValidHash must not return the old hash for new bytes).
class FakeFileHashManager {
  constructor() {
    this.hashMap = new Map();
    this.syncHashMap = new Map();
  }
  getValidHash(path, mtime, size) {
    const cache = this.hashMap.get(path);
    return cache && cache.mtime === mtime && cache.size === size ? cache.hash : null;
  }
  getPathHash(path) {
    return this.syncHashMap.get(path) || null;
  }
  setFileHash(path, hash, mtime = 0, size = 0) {
    this.hashMap.set(path, { hash, mtime, size });
    this.syncHashMap.set(path, hash);
  }
  setBaselineHash(path, hash) {
    this.hashMap.delete(path);
    this.syncHashMap.set(path, hash);
  }
  removeFileHash(path) {
    this.hashMap.delete(path);
    this.syncHashMap.delete(path);
  }
}

class FakeConfigHashManager {
  constructor() {
    this.hashMap = new Map();
    this.ready = true;
  }
  isReady() { return this.ready; }
  getValidHash(path, mtime, size) {
    const cache = this.hashMap.get(path);
    return cache && cache.mtime === mtime && cache.size === size && mtime !== 0 ? cache.hash : null;
  }
  getPathHash(path) {
    return this.hashMap.get(path)?.hash || null;
  }
  setFileHash(path, hash, mtime = 0, size = 0) {
    this.hashMap.set(path, { hash, mtime, size });
  }
  setBaselineHash(path, hash) {
    this.hashMap.set(path, { hash, mtime: 0, size: 0 });
  }
  removeFileHash(path) {
    this.hashMap.delete(path);
  }
}

function makeGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

function makeVault(files) {
  const getEntry = (p) => {
    const entry = files.get(p);
    return entry ? (entry.file || entry) : null;
  };
  return {
    getName: () => 'TestVault',
    getFileByPath: (p) => getEntry(p),
    getAbstractFileByPath: (p) => getEntry(p),
    read: async (file) => {
      const entry = files.get(file.path);
      if (!entry) throw new Error(`missing: ${file.path}`);
      return entry.content;
    },
    readBinary: async (file) => {
      const entry = files.get(file.path);
      if (!entry) throw new Error(`missing: ${file.path}`);
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
    },
  };
}

function makeLocalStorageExtra() {
  return {
    savePending: noop,
    loadPending: () => new Map(),
    clearPending: noop,
    getMetadata: () => '0',
    setMetadata: noop,
  };
}

const noteModule = loadOperator('operator_note');
const fileModule = loadOperator('operator_file');
const configModule = loadOperator('operator_config');

function makeNoteFixture(initialContent) {
  const path = 'notes/demo.md';
  const file = new TFile(path);
  file.stat = { mtime: 100, ctime: 100, size: initialContent.length };
  const files = new Map([[path, { file, content: initialContent }]]);
  const vault = makeVault(files);
  const sent = [], released = [], completed = [];
  const ignored = new Set();
  const pendingNoteModifies = new Map();
  let gate = null;
  let waitReached = false;
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: 'TestVault' },
    app: { vault },
    fileHashManager: new FakeFileHashManager(),
    pendingNoteModifies,
    pendingNoteDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    syncState: { pendingNotePushPageIndex: new Map() },
    lockManager: { withLock: async (_key, callback) => callback() },
    concurrencyLimiter: {
      waitForSlot: async () => {
        waitReached = true;
        if (gate) await gate.promise;
      },
      releaseSlot: (p) => released.push(p),
    },
    websocket: {
      SendMessage: (action, data, _err, after) => {
        sent.push({ action, data });
        if (typeof after === 'function') after();
      },
    },
    localStorageManager: makeLocalStorageExtra(),
    isIgnoredFile: (p) => ignored.has(p),
    addIgnoredFile: (p) => ignored.add(p),
    removeIgnoredFile: (p) => ignored.delete(p),
    recordSyncCompleted: (...args) => completed.push(args),
  };
  const edit = (content, mtime) => {
    const entry = files.get(path);
    entry.content = content;
    file.stat = { ...file.stat, mtime, size: content.length };
  };
  return {
    path, file, files, plugin, sent, released, completed, ignored,
    pendingNoteModifies,
    setGate: (g) => { gate = g; },
    hasReachedWait: () => waitReached,
    resetWait: () => { waitReached = false; },
    edit,
  };
}

function makeFileFixture(initialBytes) {
  const path = 'attachments/demo.bin';
  const file = new TFile(path);
  file.stat = { mtime: 100, ctime: 100, size: initialBytes.length };
  const files = new Map([[path, { file, bytes: initialBytes }]]);
  const adapter = {
    exists: async (p) => files.has(p),
    stat: async (p) => {
      const entry = files.get(p);
      if (!entry) return null;
      return { ...entry.file.stat };
    },
    readBinary: async (p) => {
      const entry = files.get(p);
      if (!entry) throw new Error(`missing: ${p}`);
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
    },
    getResourcePath: (p) => p,
  };
  const vault = makeVault(files);
  vault.adapter = adapter;
  const sent = [], released = [], completed = [];
  const ignored = new Set();
  const pendingUploadHashes = new Map();
  let gate = null;
  let waitReached = false;
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, cloudPreviewEnabled: false, vault: 'TestVault' },
    app: {
      vault,
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    fileHashManager: new FakeFileHashManager(),
    pendingUploadHashes,
    pendingFileDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    syncState: { pendingFilePushPageIndex: new Map(), conflictedPaths: new Set() },
    fileSyncTasks: { failed: 0, completed: 0 },
    lockManager: { withLock: async (_key, callback) => callback() },
    concurrencyLimiter: {
      waitForSlot: async () => {
        waitReached = true;
        if (gate) await gate.promise;
      },
      releaseSlot: (p) => released.push(p),
    },
    websocket: { SendMessage: (action, data) => sent.push({ action, data }) },
    localStorageManager: makeLocalStorageExtra(),
    isIgnoredFile: (p) => ignored.has(p),
    addIgnoredFile: (p) => ignored.add(p),
    removeIgnoredFile: (p) => ignored.delete(p),
    recordSyncCompleted: (...args) => completed.push(args),
  };
  const edit = (content, mtime) => {
    const bytes = new TextEncoder().encode(content);
    const entry = files.get(path);
    entry.bytes = bytes;
    file.stat = { ...file.stat, mtime, size: bytes.length };
  };
  return {
    path, file, files, plugin, sent, released, completed, ignored,
    pendingUploadHashes,
    setGate: (g) => { gate = g; },
    hasReachedWait: () => waitReached,
    resetWait: () => { waitReached = false; },
    edit,
  };
}

function makeConfigFixture(initialContent) {
  const path = '.obsidian/app.json';
  const files = new Map();
  const write = (content, mtime) => {
    const bytes = new TextEncoder().encode(content);
    files.set(path, { bytes, stat: { mtime, ctime: mtime, size: bytes.length } });
  };
  write(initialContent, 100);
  const adapter = {
    exists: async (p) => files.has(p),
    stat: async (p) => {
      const entry = files.get(p);
      return entry ? { ...entry.stat } : null;
    },
    readBinary: async (p) => {
      const entry = files.get(p);
      if (!entry) throw new Error(`missing: ${p}`);
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
    },
  };
  const vault = { adapter };
  const sent = [], released = [], completed = [];
  const ignored = new Set();
  const pendingConfigModifies = new Map();
  let gate = null;
  let waitReached = false;
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: 'TestVault' },
    app: { vault },
    configHashManager: new FakeConfigHashManager(),
    pendingConfigModifies,
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: ignored,
    lastSyncMtime: new Map(),
    syncState: { pendingConfigPushPageIndex: new Map() },
    concurrencyLimiter: {
      waitForSlot: async () => {
        waitReached = true;
        if (gate) await gate.promise;
      },
      releaseSlot: (p) => released.push(p),
    },
    websocket: { SendMessage: (action, data) => sent.push({ action, data }) },
    localStorageManager: makeLocalStorageExtra(),
    addIgnoredConfigFile: (p) => ignored.add(p),
    removeIgnoredConfigFile: (p) => ignored.delete(p),
    recordSyncCompleted: (...args) => completed.push(args),
  };
  const edit = (content, mtime) => write(content, mtime);
  return {
    path, files, plugin, sent, released, completed, ignored,
    pendingConfigModifies,
    setGate: (g) => { gate = g; },
    hasReachedWait: () => waitReached,
    resetWait: () => { waitReached = false; },
    edit,
  };
}

// 1. Normal note upload: Ack writes the hash with the current stat and schedules nothing extra.
{
  const fx = makeNoteFixture('hello');
  await noteModule.noteModify(fx.file, fx.plugin, false);
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].action, 'NoteModify');
  const h1 = fx.sent[0].data.contentHash;
  assert.equal(h1, hashString('hello'));
  assert.equal(fx.pendingNoteModifies.get(fx.path), h1);

  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 200 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h1);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), h1);
  assert.equal(fx.pendingNoteModifies.has(fx.path), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(fx.released, [fx.path]);

  // With the synced mtime known, the unchanged local file is intercepted and not re-uploaded.
  fx.plugin.lastSyncMtime.set(fx.path, fx.file.stat.mtime);
  await noteModule.noteModify(fx.file, fx.plugin, true);
  assert.equal(fx.sent.length, 1, 'normal ack must not trigger a duplicate upload');
  assert.equal(timers.size, 0);
}

// 2. Issue #304 reproduction: edit while NoteModify is waiting for a slot, then old Ack arrives.
{
  const fx = makeNoteFixture('v1');
  const gate = makeGate();
  fx.setGate(gate);
  const firstSend = noteModule.noteModify(fx.file, fx.plugin, false);
  await drain();
  assert.equal(fx.hasReachedWait(), true, 'noteModify should be waiting for a slot');
  assert.equal(fx.ignored.has(fx.path), true);

  // User edits to v2 while the first upload is waiting. The event is ignored because the path is locked.
  fx.edit('version-2', 200);
  await noteModule.noteModify(fx.file, fx.plugin, true);
  assert.equal(fx.sent.length, 0, 'edit event is ignored while path is locked');
  assert.equal(fx.pendingNoteModifies.get(fx.path), hashString('v1'));

  // Release the slot: only v1 is sent.
  fx.setGate(null);
  gate.release();
  await firstSend;
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].data.content, 'v1');
  const h1 = fx.sent[0].data.contentHash;
  const h2 = hashString('version-2');

  // Old Ack for v1 arrives after the local file is already v2.
  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 300 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h1, 'only the sent v1 hash is confirmed');
  assert.equal(
    fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size),
    null,
    'v2 stat must not be cached with the old v1 hash'
  );
  assert.equal(fx.pendingNoteModifies.get(fx.path), h2, 'v2 stays dirty/pending');
  assert.equal(timers.size, 1, 'a follow-up upload is scheduled');

  // Follow-up sends the latest content v2 automatically.
  await fireTimers();
  assert.equal(fx.sent.length, 2, 'latest edit is re-uploaded automatically');
  assert.equal(fx.sent[1].data.content, 'version-2');
  assert.equal(fx.sent[1].data.contentHash, h2);
  assert.equal(fx.pendingNoteModifies.get(fx.path), h2);
  assert.equal(fx.ignored.has(fx.path), false);

  // Ack for v2 converges the state and does not schedule another upload.
  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 400 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h2);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), h2);
  assert.equal(fx.pendingNoteModifies.has(fx.path), false);
  assert.equal(timers.size, 0);
  const sentCount = fx.sent.length;
  await drain();
  assert.equal(timers.size, 0);
  assert.equal(fx.sent.length, sentCount, 'no retry loop after convergence');
}

// 2b. Same guard for server NeedPush-driven note upload (receiveNoteUpload).
{
  const fx = makeNoteFixture('push-v1');
  const gate = makeGate();
  fx.setGate(gate);
  const upload = noteModule.receiveNoteUpload({ path: fx.path, pageIndex: 7 }, fx.plugin);
  await drain();
  assert.equal(fx.hasReachedWait(), true);
  fx.edit('push-version-2', 250);
  await noteModule.noteModify(fx.file, fx.plugin, true);
  assert.equal(fx.sent.length, 0);
  const h1 = hashString('push-v1');
  const h2 = hashString('push-version-2');
  assert.equal(fx.pendingNoteModifies.get(fx.path), h1);

  fx.setGate(null);
  gate.release();
  await upload;
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].action, 'NoteModify');
  assert.equal(fx.sent[0].data.content, 'push-v1');
  assert.equal(fx.ignored.has(fx.path), false);

  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 350 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h1);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), null);
  assert.equal(fx.pendingNoteModifies.get(fx.path), h2);
  assert.equal(timers.size, 1);

  await fireTimers();
  assert.equal(fx.sent.length, 2);
  assert.equal(fx.sent[1].data.content, 'push-version-2');
  assert.equal(fx.sent[1].data.contentHash, h2);
  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 450 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h2);
  assert.equal(fx.pendingNoteModifies.has(fx.path), false);
  assert.equal(timers.size, 0);
}

// 3. Attachment edit during FileUploadCheck -> old FileUploadAck must not mask v2 and must re-upload.
{
  const fx = makeFileFixture(new TextEncoder().encode('bin-v1'));
  const gate = makeGate();
  fx.setGate(gate);
  const firstSend = fileModule.fileModify(fx.file, fx.plugin, false);
  await drain();
  assert.equal(fx.hasReachedWait(), true);
  fx.edit('bin-version-2', 200);
  await fileModule.fileModify(fx.file, fx.plugin, true);
  assert.equal(fx.sent.length, 0);
  const h1 = hashBytes(new TextEncoder().encode('bin-v1'));
  const h2 = hashBytes(new TextEncoder().encode('bin-version-2'));
  assert.equal(fx.pendingUploadHashes.get(fx.path), h1);

  fx.setGate(null);
  gate.release();
  await firstSend;
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].action, 'FileUploadCheck');
  assert.equal(fx.sent[0].data.contentHash, h1);

  await fileModule.receiveFileUploadAck({ path: fx.path, lastTime: 300 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h1);
  assert.equal(
    fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size),
    null,
    'new attachment stat must not be bound to the old hash'
  );
  assert.equal(fx.pendingUploadHashes.get(fx.path), h2);
  assert.equal(timers.size, 1);

  await fireTimers();
  assert.equal(fx.sent.length, 2, 'latest attachment content is re-uploaded');
  assert.equal(fx.sent[1].action, 'FileUploadCheck');
  assert.equal(fx.sent[1].data.contentHash, h2);
  assert.equal(fx.pendingUploadHashes.get(fx.path), h2);

  await fileModule.receiveFileUploadAck({ path: fx.path, lastTime: 400 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h2);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), h2);
  assert.equal(fx.pendingUploadHashes.has(fx.path), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(fx.released, [fx.path, fx.path]);
}

// 3b. Attachment actually being uploaded via FileUpload: editing during chunk sending must not be masked.
{
  const fx = makeFileFixture(new TextEncoder().encode('chunk-v1'));
  const uploadGate = makeGate();
  let uploadStarted = false;
  let sendBinaryCount = 0;
  fx.plugin.totalChunksToUpload = 0;
  fx.plugin.uploadedChunksCount = 0;
  fx.plugin.fileSyncTasks = { failed: 0, completed: 0 };
  fx.plugin.websocket.SendBinary = async (_frame, _prefix, before, after) => {
    if (before && before()) return 'cancelled';
    sendBinaryCount++;
    uploadStarted = true;
    await uploadGate.promise;
    if (after) after();
    return 'ok';
  };
  const h1 = hashBytes(new TextEncoder().encode('chunk-v1'));
  const h2 = hashBytes(new TextEncoder().encode('chunk-version-2'));

  fileModule.receiveFileUpload({
    path: fx.path,
    pathHash: 'path-hash',
    sessionId: 'session-0001',
    chunkSize: 1024,
    pageIndex: 4,
  }, fx.plugin);
  await drain();
  assert.equal(uploadStarted, true);
  assert.equal(fx.plugin.pendingUploadHashes.get(fx.path), h1);
  assert.equal(
    fx.plugin.fileHashManager.getPathHash(fx.path),
    null,
    'upload must not be marked baseline before Ack'
  );

  // Edit while the binary chunk is in flight.
  fx.edit('chunk-version-2', 260);
  uploadGate.release();
  await drain();
  assert.equal(sendBinaryCount, 1);
  assert.equal(fx.plugin.uploadedChunksCount, 1);
  assert.equal(
    fx.plugin.fileHashManager.getPathHash(fx.path),
    null,
    'completed transfer still waits for FileUploadAck before marking synced'
  );

  await fileModule.receiveFileUploadAck({ path: fx.path, lastTime: 360 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h1);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), null);
  assert.equal(fx.pendingUploadHashes.get(fx.path), h2);
  assert.equal(timers.size, 1);

  await fireTimers();
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].action, 'FileUploadCheck');
  assert.equal(fx.sent[0].data.contentHash, h2);
  await fileModule.receiveFileUploadAck({ path: fx.path, lastTime: 460 }, fx.plugin);
  assert.equal(fx.plugin.fileHashManager.getPathHash(fx.path), h2);
  assert.equal(fx.plugin.fileHashManager.getValidHash(fx.path, fx.file.stat.mtime, fx.file.stat.size), h2);
  assert.equal(fx.pendingUploadHashes.has(fx.path), false);
  assert.equal(timers.size, 0);
}

// 4. Config edit during SettingModify -> old SettingModifyAck must not mask the new config and must re-upload.
{
  const fx = makeConfigFixture('cfg-v1');
  const gate = makeGate();
  fx.setGate(gate);
  const firstSend = configModule.configModify(fx.path, fx.plugin, false);
  await drain();
  assert.equal(fx.hasReachedWait(), true);
  fx.edit('cfg-version-2', 200);
  const h1 = fx.sent[0]?.data.contentHash ?? hashBytes(new TextEncoder().encode('cfg-v1'));
  const h2 = hashBytes(new TextEncoder().encode('cfg-version-2'));
  // The edit event is ignored while the path is locked (same as #304), but pending remains h1.
  await configModule.configModify(fx.path, fx.plugin, true);
  assert.equal(fx.sent.length, 0);
  assert.equal(fx.pendingConfigModifies.get(fx.path), h1);

  fx.setGate(null);
  gate.release();
  await firstSend;
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].action, 'SettingModify');
  assert.equal(fx.sent[0].data.contentHash, h1);
  assert.equal(fx.sent[0].data.path, fx.path);

  await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 300 }, fx.plugin);
  assert.equal(fx.plugin.configHashManager.getPathHash(fx.path), h1);
  assert.equal(
    fx.plugin.configHashManager.getValidHash(fx.path, 200, 'cfg-version-2'.length),
    null,
    'new config stat must not be bound to the old hash'
  );
  assert.equal(fx.pendingConfigModifies.get(fx.path), h2);
  assert.equal(timers.size, 1);

  await fireTimers();
  assert.equal(fx.sent.length, 2, 'latest config content is re-uploaded');
  assert.equal(fx.sent[1].action, 'SettingModify');
  assert.equal(fx.sent[1].data.content, 'cfg-version-2');
  assert.equal(fx.sent[1].data.contentHash, h2);

  await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 400 }, fx.plugin);
  assert.equal(fx.plugin.configHashManager.getPathHash(fx.path), h2);
  assert.equal(fx.plugin.configHashManager.getValidHash(fx.path, 200, 'cfg-version-2'.length), h2);
  assert.equal(fx.pendingConfigModifies.has(fx.path), false);
  assert.equal(timers.size, 0);
}

// 4b. Virtual LocalStorage config path also re-uploads the latest value passed via configModify.
{
  const path = '_localStorage/theme-setting';
  const prefix = '_localStorage/';
  const values = new Map([['theme-setting', 'virtual-v1']]);
  const files = new Map();
  const adapter = {
    exists: async () => false,
    stat: async () => null,
    readBinary: async () => { throw new Error('missing'); },
  };
  const sent = [];
  const pending = new Map();
  const ignored = new Set();
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: 'TestVault' },
    app: { vault: { adapter, getName: () => 'TestVault' } },
    configHashManager: new FakeConfigHashManager(),
    pendingConfigModifies: pending,
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: ignored,
    lastSyncMtime: new Map(),
    syncState: { pendingConfigPushPageIndex: new Map() },
    concurrencyLimiter: { waitForSlot: async () => {}, releaseSlot: noop },
    websocket: { SendMessage: (action, data) => sent.push({ action, data }) },
    localStorageManager: {
      ...makeLocalStorageExtra(),
      syncPathPrefix: prefix,
      pathToKey: (p) => p.startsWith(prefix) ? p.slice(prefix.length) : null,
      getItemValue: (key) => values.get(key) ?? null,
    },
    addIgnoredConfigFile: (p) => ignored.add(p),
    removeIgnoredConfigFile: (p) => ignored.delete(p),
    recordSyncCompleted: noop,
  };
  await configModule.configModify(path, plugin, false, 'virtual-v1');
  assert.equal(sent.length, 1);
  const h1 = sent[0].data.contentHash;
  values.set('theme-setting', 'virtual-version-2');
  const h2 = hashString('virtual-version-2');
  await configModule.receiveConfigModifyAck({ path, lastTime: 500 }, plugin);
  assert.equal(plugin.configHashManager.getPathHash(path), h1);
  assert.equal(plugin.configHashManager.getValidHash(path, Date.now(), 'virtual-version-2'.length), null);
  assert.equal(pending.get(path), h2);
  assert.equal(timers.size, 1);
  await fireTimers();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].data.content, 'virtual-version-2');
  assert.equal(sent[1].data.contentHash, h2);
  await configModule.receiveConfigModifyAck({ path, lastTime: 600 }, plugin);
  assert.equal(plugin.configHashManager.getPathHash(path), h2);
  assert.equal(pending.has(path), false);
  assert.equal(timers.size, 0);
}

// 5. Cleanup hook clears pending follow-up timers and snapshots (disconnect/unload path).
{
  const fx = makeNoteFixture('cleanup-v1');
  await noteModule.noteModify(fx.file, fx.plugin, false);
  fx.edit('cleanup-v2', 300);
  await noteModule.receiveNoteModifyAck({ path: fx.path, lastTime: 310 }, fx.plugin);
  assert.equal(timers.size, 1);
  noteModule.cleanupNoteUploadGuards(fx.plugin);
  assert.equal(timers.size, 0, 'follow-up timer is cleared on cleanup');
  await drain();
  assert.equal(fx.sent.length, 1, 'cleared timer must not fire after disconnect/unload');
  assert.equal(fx.pendingNoteModifies.get(fx.path), hashString('cleanup-v2'), 'dirty pending state stays persisted');
}

// 6. Real hash managers: setBaselineHash keeps the confirmed baseline while invalidating the local cache.
{
  const loadManager = (relPath, extraRequire) => {
    const source = fs.readFileSync(relPath, 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    vm.runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      console,
      window: windowStub,
      require: extraRequire,
    });
    return mod.exports;
  };
  const managerHelpers = {
    dump: noop,
    dumpError: noop,
    hashContentAsync: async (content) => hashString(content),
    isPathExcluded: () => false,
    showSyncNotice: () => ({ setMessage: noop, hide: noop }),
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => '',
    logMemorySnapshot: noop,
    hashFileAsync: async () => 'h',
    debounce: () => () => {},
    configIsPathExcluded: () => false,
    getConfigSyncCustomDirs: () => [],
    LocalStateFileMirror: class {
      async read() { return null; }
      write() {}
      schedule() {}
      flush() {}
    },
  };
  const managerRequire = (id) => {
    if (id === '../utils/helpers') return managerHelpers;
    if (id === '../../i18n/lang') return { $: (k) => k };
    if (id === 'obsidian') return { normalizePath: (p) => p };
    if (id === '../sync/operator_config') return { configAllPaths: async () => [] };
    throw new Error(`Unexpected manager require: ${id}`);
  };
  const { FileHashManager } = loadManager('src/lib/storage/file_hash_manager.ts', managerRequire);
  const { ConfigHashManager } = loadManager('src/lib/storage/config_hash_manager.ts', managerRequire);
  const fm = new FileHashManager({});
  fm.setFileHash('notes/a.md', 'h1', 100, 5);
  assert.equal(fm.getValidHash('notes/a.md', 100, 5), 'h1');
  fm.setBaselineHash('notes/a.md', 'h2');
  assert.equal(fm.getPathHash('notes/a.md'), 'h2');
  assert.equal(fm.getValidHash('notes/a.md', 100, 5), null, 'stale cache entry is dropped');
  fm.setFileHash('notes/b.md', 'hb', 100, 5);
  fm.setBaselineHash('notes/b.md', 'hb');
  assert.equal(fm.getPathHash('notes/b.md'), 'hb');
  assert.equal(fm.getValidHash('notes/b.md', 100, 5), null, 'cache dropped even if baseline hash is unchanged');

  const cm = new ConfigHashManager({});
  cm.setFileHash('.obsidian/app.json', 'c1', 100, 5);
  assert.equal(cm.getValidHash('.obsidian/app.json', 100, 5), 'c1');
  cm.setBaselineHash('.obsidian/app.json', 'c2');
  assert.equal(cm.getPathHash('.obsidian/app.json'), 'c2');
  assert.equal(cm.getValidHash('.obsidian/app.json', 100, 5), null);
  assert.equal(cm.getValidHash('.obsidian/app.json', 0, 0), null, 'mtime=0 baseline stays cache-invalid');
}

console.log('PASS: edit-during-upload Ack guards (note/attachment/config, including virtual config and manager baseline)');
