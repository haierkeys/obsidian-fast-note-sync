import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
class TFile {
  constructor(path) {
    this.path = path;
    this.stat = { mtime: 1, ctime: 1, size: 1 };
  }
}
class TFolder {
  constructor(path) {
    this.path = path;
  }
}

const notices = [];
const logs = [];
const updatedLogs = [];

class MockNotice {
  constructor(message, duration) {
    notices.push([message, duration]);
  }
  setMessage() {}
  hide() {}
}

function loadModule(filePath, requireStub, globals = {}) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    Error,
    Map,
    Set,
    WeakMap,
    ArrayBuffer,
    Uint8Array,
    Date,
    JSON,
    window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop },
    ...globals,
    require: requireStub,
  });
  return module.exports;
}

const logManagerStub = {
  SyncLogManager: {
    getInstance: () => ({
      addLog: (...args) => logs.push(args),
      addOrUpdateLog: entry => updatedLogs.push(entry),
    }),
  },
};

const helpers = loadModule('src/lib/utils/helpers.ts', id => {
  switch (id) {
    case 'obsidian':
      return {
        Notice: MockNotice,
        normalizePath: p => p,
        TFolder,
        Platform: { isMobile: false },
        App: class {},
      };
    case '../../i18n/lang':
      return { $: k => k };
    case '../../main':
      return {};
    case '../sync/sync_log_manager':
      return logManagerStub;
    case '../helpers_obsidian_bypass':
      return {
        nativeFetch: noop,
        vaultDelete: noop,
        adapterRemove: noop,
        dump: noop,
        dumpError: noop,
        setLogEnabled: noop,
        logLevel: noop,
      };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
}, {
  activeDocument: undefined,
  crypto: { getRandomValues: a => a },
});

const operatorHelpers = new Proxy({
  ...helpers,
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  configIsPathExcluded: () => false,
  isPathInConfigSyncDirs: () => true,
  isLargeBinarySyncRisk: () => false,
  checkAndNotifyCaseConflict: () => false,
  getPluginDir: () => '.plugin',
  hashContent: p => p,
  hashContentAsync: async p => p,
  hashArrayBuffer: async () => 'h',
  hashFileAsync: async () => 'h',
  adapterRemove: async (adapter, p) => adapter.remove(p),
  dump: noop,
  dumpError: noop,
  logMemorySnapshot: noop,
}, { get: (t, k) => t[k] ?? noop });

const operatorRequire = id => {
  if (id === 'obsidian') {
    return { normalizePath: p => p, TFile, TFolder, Platform: { isMobile: false } };
  }
  if (id.includes('helpers')) return operatorHelpers;
  if (id.includes('sync_log_manager')) return logManagerStub;
  if (id.includes('remote_path_guard')) return { blockAliasedRemoteMutation: () => false };
  if (id.includes('remote_delete_guard')) return { firstKeepWithoutBaseline: () => true };
  if (id.includes('i18n')) return { $: k => k };
  return {};
};

const noteOps = loadModule('src/lib/sync/operator_note.ts', operatorRequire);
const fileOps = loadModule('src/lib/sync/operator_file.ts', operatorRequire);
const folderOps = loadModule('src/lib/sync/operator_folder.ts', operatorRequire);
const configOps = loadModule('src/lib/sync/operator_config.ts', operatorRequire);

// 1. 公共函数 notifySyncFailureOnce：消息格式、时长、按插件实例隔离与同路径去重
{
  notices.length = 0;
  const p1 = {};
  const p2 = {};
  helpers.notifySyncFailureOnce(p1, 'dir:bad/a.md', new Error('colon error'));
  helpers.notifySyncFailureOnce(p1, 'dir:bad/a.md', new Error('colon error again'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], 'ui.status.failed: dir:bad/a.md\ncolon error');
  assert.equal(notices[0][1], 15000);

  helpers.notifySyncFailureOnce(p2, 'dir:bad/a.md', 'string error');
  assert.equal(notices.length, 2, 'deduplication is isolated per plugin instance');
  assert.equal(notices[1][0], 'ui.status.failed: dir:bad/a.md\nstring error');
}

// 2. 笔记 receiveNoteSyncModify：含 ":" 失败通知、去重、不写基线、合法路径成功
for (const path of ['test:colon/note.md', 'notes/test:colon.md', 'notes/valid.md']) {
  notices.length = 0;
  logs.length = 0;
  let completed = 0, hashes = 0, removed = 0, creates = 0;
  const plugin = {
    settings: { syncEnabled: true },
    app: {
      vault: {
        getFileByPath: () => null,
        getFolderByPath: () => null,
        createFolder: async p => { if (p.includes(':')) throw new Error('File name cannot contain colon'); },
        create: async p => { creates++; if (p.includes(':')) throw new Error('File name cannot contain colon'); },
      },
    },
    lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop,
    removeIgnoredFile: () => removed++,
    fileHashManager: { setFileHash: () => hashes++ },
    lastSyncMtime: new Map(),
    pendingNoteModifies: new Map(),
    pendingNoteDeleteAcks: new Map(),
    localStorageManager: { savePending: noop },
    noteSyncTasks: { failed: 0 },
    recordSyncCompleted: () => completed++,
  };
  await noteOps.receiveNoteSyncModify({ path, content: 'remote', mtime: 1, pageIndex: 2 }, plugin);
  const failed = path.includes(':');
  assert.equal(plugin.noteSyncTasks.failed, Number(failed));
  assert.equal(completed, 1);
  assert.equal(removed, 1);
  assert.equal(hashes, failed ? 0 : 1, 'failed creates must not establish a successful baseline');
  assert.equal(notices.length, failed ? 1 : 0, 'unsupported names must produce a visible failure notice');
  if (failed) {
    assert(notices[0][0].includes(path), 'notice identifies the original remote path');
    assert(notices[0][0].includes('colon'), 'notice includes the actual creation error');
    assert.equal(notices[0][1], 15000);
    assert.equal(logs.length, 1);
  }
  assert.equal(creates, path.startsWith('test:') ? 0 : 1, 'paths are never silently rewritten');
  if (failed) {
    await noteOps.receiveNoteSyncModify({ path, content: 'remote', mtime: 1, pageIndex: 3 }, plugin);
    assert.equal(notices.length, 1, 'retries only notify once per path in this plugin session');
    assert.equal(logs.length, 2, 'every failed retry remains visible in the sync log');
    assert.equal(plugin.noteSyncTasks.failed, 2);
    assert.equal(completed, 2);
  }
}

// 3. 附件接收失败：空文件下载完成建目录/建文件失败、重命名失败、删除失败
{
  notices.length = 0;
  logs.length = 0;
  updatedLogs.length = 0;
  const badPath = 'attach:bad/file.png';
  const renamedTarget = 'attach:bad/renamed.png';
  const deletePath = 'attach/delete-fail.png';
  const existingFile = new TFile('attach/old.png');
  const deleteFile = new TFile(deletePath);
  const completed = [];
  const plugin = {
    settings: { syncEnabled: true },
    isSyncing: true,
    totalChunksToDownload: 0,
    downloadedFilesCount: 0,
    fileDownloadSessions: new Map(),
    fileSyncTasks: { failed: 0 },
    lockManager: { withLock: async (_p, fn) => fn() },
    concurrencyLimiter: { releaseSlot: noop },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    lastSyncPathRenamed: new Set(),
    lastSyncPathDeleted: new Set(),
    lastSyncMtime: new Map(),
    pendingUploadHashes: new Map(),
    fileHashManager: {
      setFileHash: noop,
      removeFileHash: noop,
      getPathHash: p => p === deletePath ? 'synced' : null,
      getValidHash: p => p === deletePath ? 'synced' : null,
    },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    app: {
      fileManager: { trashFile: async () => { throw new Error('trash failed'); } },
      vault: {
        getFileByPath: p => p === 'attach/old.png' ? existingFile : p === deletePath ? deleteFile : null,
        getFolderByPath: () => null,
        createFolder: async p => { if (p.includes(':')) throw new Error('Folder name cannot contain colon'); },
        createBinary: async () => { throw new Error('createBinary failed'); },
        rename: async () => { throw new Error('File name cannot contain colon'); },
        adapter: { exists: async () => false, mkdir: noop, remove: noop },
      },
    },
    recordSyncCompleted: (...args) => completed.push(args),
  };

  // 空文件下载（totalChunks: 0）失败与重试去重
  for (const sid of ['s1', 's2']) {
    plugin.fileDownloadSessions.set(`temp_${badPath}`, { pageIndex: 1, initialSlotKey: `download_${badPath}`, lastTime: 1 });
    await fileOps.receiveFileSyncChunkDownload({
      path: badPath, sessionId: sid, totalChunks: 0, size: 0, chunkSize: 1024, contentHash: 'h', ctime: 1, mtime: 1,
    }, plugin);
  }
  assert.equal(notices.length, 1);
  assert(notices[0][0].includes(badPath));
  assert(notices[0][0].includes('colon'));
  assert.equal(plugin.fileSyncTasks.failed, 2);
  assert.equal(updatedLogs.filter(l => l.status === 'error').length, 2);

  // 附件重命名失败与重试去重
  for (let i = 0; i < 2; i++) {
    await fileOps.receiveFileSyncRename({ oldPath: 'attach/old.png', path: renamedTarget, contentHash: 'h', pageIndex: 2 }, plugin);
  }
  assert.equal(notices.length, 2);
  assert(notices[1][0].includes(renamedTarget));
  assert(notices[1][0].includes('colon'));
  assert.equal(logs.filter(l => l[1] === 'FileRename').length, 2);

  // 附件删除失败与重试去重
  for (let i = 0; i < 2; i++) {
    await fileOps.receiveFileSyncDelete({ path: deletePath, pageIndex: 3 }, plugin);
  }
  assert.equal(notices.length, 3);
  assert(notices[2][0].includes(deletePath));
  assert(notices[2][0].includes('trash failed'));
  assert.equal(logs.filter(l => l[1] === 'FileDelete').length, 2);
}

// 4. 文件夹 receiveFolderSyncModify：非法目录不再吞错 + 去重；并发竞态已存在仍正常忽略
{
  notices.length = 0;
  logs.length = 0;
  let raceCreated = false;
  let snapshotUpdates = 0;
  const plugin = {
    settings: { syncEnabled: true },
    folderSyncTasks: { failed: 0 },
    lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    folderSnapshotManager: { setFolderMtime: () => snapshotUpdates++ },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    recordSyncCompleted: noop,
    app: {
      vault: {
        getAbstractFileByPath: p => (p === 'race-dir' && raceCreated) ? new TFolder(p) : null,
        createFolder: async p => {
          if (p === 'race-dir') {
            raceCreated = true;
            throw new Error('Folder already exists');
          }
          throw new Error('File name cannot contain colon');
        },
      },
    },
  };

  await folderOps.receiveFolderSyncModify({ path: 'bad:dir', pageIndex: 1 }, plugin);
  await folderOps.receiveFolderSyncModify({ path: 'bad:dir', pageIndex: 2 }, plugin);
  assert.equal(plugin.folderSyncTasks.failed, 2);
  assert.equal(snapshotUpdates, 0, 'failed folder creation must not update snapshot');
  assert.equal(logs.length, 2);
  assert.equal(notices.length, 1);
  assert(notices[0][0].includes('bad:dir'));
  assert(notices[0][0].includes('colon'));

  await folderOps.receiveFolderSyncModify({ path: 'race-dir', pageIndex: 3 }, plugin);
  assert.equal(plugin.folderSyncTasks.failed, 2, 'concurrent race where folder now exists must be ignored');
  assert.equal(snapshotUpdates, 1);
  assert.equal(notices.length, 1);
}

// 5. 配置 receiveConfigSyncModify：写入失败弹出一次去重通知并逐次写日志
{
  notices.length = 0;
  logs.length = 0;
  const cfgPath = '.obsidian/bad:config.json';
  const plugin = {
    settings: { configSyncEnabled: true },
    ignoredConfigFiles: new Set(),
    pendingConfigModifies: new Map(),
    lastSyncMtime: new Map(),
    configSyncTasks: { failed: 0 },
    addIgnoredConfigFile: p => plugin.ignoredConfigFiles.add(p),
    removeIgnoredConfigFile: p => plugin.ignoredConfigFiles.delete(p),
    localStorageManager: { syncPathPrefix: 'local://', getMetadata: () => 0, setMetadata: noop },
    configHashManager: { isReady: () => false },
    configManager: { updateFileState: noop },
    recordSyncCompleted: noop,
    app: {
      vault: {
        adapter: {
          exists: async () => false,
          mkdir: async () => { throw new Error('File name cannot contain colon'); },
          stat: async () => null,
          write: async () => { throw new Error('File name cannot contain colon'); },
        },
      },
    },
  };

  await configOps.receiveConfigSyncModify({ path: cfgPath, content: '{}', mtime: 1, pageIndex: 1 }, plugin);
  await configOps.receiveConfigSyncModify({ path: cfgPath, content: '{}', mtime: 1, pageIndex: 2 }, plugin);
  assert.equal(plugin.configSyncTasks.failed, 2);
  assert.equal(logs.filter(l => l[1] === 'ConfigModify').length, 2);
  assert.equal(notices.length, 1);
  assert(notices[0][0].includes(cfgPath));
  assert(notices[0][0].includes('colon'));
}

console.log('Sync failure notice deduplication across note, file, folder, and config passed');
