import assert from 'node:assert/strict';
import { createTsLoader } from './helpers/load_ts.mjs';

const noop = () => {};
class TFile { constructor(path) { this.path = path; this.stat = { mtime: 1, ctime: 1, size: 1 }; } }
class TFolder { constructor(path) { this.path = path; this.children = []; } }
const helpers = { dump: noop, dumpError: noop, isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false, configIsPathExcluded: () => false,
  isPathInConfigSyncDirs: () => true, waitForFolderEmpty: async () => true,
  checkAndNotifyCaseConflict: () => false, notifySyncFailureOnce: noop, isLargeBinarySyncRisk: () => false };
let permanentCalls = 0;
const forbidden = () => { permanentCalls++; throw new Error('unexpected deletion API called'); };
const makeLoader = () => createTsLoader({
  fallbackEmpty: true,
  globals: { window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop } },
  mocks: id => id === 'obsidian' ? { TFile, TFolder, normalizePath: x => x.replace(/\\/g, '/') }
    : id.includes('helpers_obsidian_bypass') ? { ...helpers, vaultDelete: forbidden, adapterRemove: (adapter, p) => adapter.remove(p) }
    : id.includes('utils/helpers') ? { ...helpers, vaultDelete: forbidden, adapterRemove: (adapter, p) => adapter.remove(p) }
    : id.includes('remote_path_guard') ? { blockAliasedRemoteMutation: () => false }
    : id.includes('sync_log_manager') ? { SyncLogManager: { getInstance: () => ({ addLog: noop }) } }
    : (id.includes('file_cloud_preview') || id.includes('http_api_service')) ? {}
    : id.includes('i18n/lang') ? { $: k => k }
    : undefined,
});
const load = (p) => makeLoader().load(p);
const note = load('src/lib/sync/operator_note.ts');
const file = load('src/lib/sync/operator_file.ts');
const folder = load('src/lib/sync/operator_folder.ts');
const config = load('src/lib/sync/operator_config.ts');
function fixture(kind, fail = false, noOp = false) {
  const path = kind === 'setting' ? '.obsidian/example.json' : 'example';
  const item = kind === 'folder' ? new TFolder(path) : new TFile(path);
  const calls = [], removedHashes = [], completed = [];
  let present = true;
  const trashFile = async value => {
    calls.push(['trashFile', value]);
    if (fail) throw new Error('trash unavailable');
    if (!noOp) present = false;
  };
  const remove = async value => {
    calls.push(['remove', value]);
    if (fail) throw new Error('remove unavailable');
    if (!noOp) present = false;
  };
  const p = {
    settings: { syncEnabled: true, configSyncEnabled: true },
    app: {
      fileManager: { trashFile },
      vault: {
        getFileByPath: () => present ? item : null, getAbstractFileByPath: () => present ? item : null,
        trash: forbidden, delete: forbidden,
        adapter: { exists: async () => present, trashLocal: forbidden, remove }
      }
    },
    lockManager: { withLock: async (_, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop, ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(), lastSyncMtime: new Map(), pendingNoteModifies: new Map(), pendingUploadHashes: new Map(),
    fileHashManager: { removeFileHash: path => removedHashes.push(path), getPathHash: () => 'synced', getValidHash: () => 'synced' },
    configHashManager: { isReady: () => true, removeFileHash: path => removedHashes.push(path) },
    configManager: { removeFileState: noop }, folderSnapshotManager: { removeFolder: noop },
    localStorageManager: { savePending: noop, getMetadata: () => 0, setMetadata: noop },
    concurrencyLimiter: { releaseSlot: noop },
    noteSyncTasks: { failed: 0, needDelete: 7 }, fileSyncTasks: { failed: 0, needDelete: 7 },
    folderSyncTasks: { failed: 0, needDelete: 7 }, configSyncTasks: { failed: 0, needDelete: 7 },
    recordSyncCompleted: (...args) => completed.push(args)
  };
  return { p, path, item, calls, removedHashes, completed };
}
for (const [kind, handler, stats] of [
  ['note', note.receiveNoteSyncDelete, 'noteSyncTasks'],
  ['file', file.receiveFileSyncDelete, 'fileSyncTasks'],
  ['folder', folder.receiveFolderSyncDelete, 'folderSyncTasks'],
  ['setting', config.receiveConfigSyncDelete, 'configSyncTasks']
]) {
  for (const [fail, noOp] of [[false, false], [true, false], [false, true]]) {
    const f = fixture(kind, fail, noOp);
    await handler({ path: f.path, pageIndex: 3 }, f.p);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][0], kind === 'setting' ? 'remove' : 'trashFile', kind === 'setting'
      ? 'config deletion must go through adapterRemove/adapter.remove'
      : 'vault item deletion must go through fileManager.trashFile');
    assert.equal(f.p[stats].failed, fail || noOp ? 1 : 0);
    assert.equal(f.p[stats].deleted ?? 0, fail || noOp ? 0 : 1);
    assert.deepEqual(f.completed, [[kind, 3]], 'account for processing once on success or failure');
    if (fail || noOp) {
      assert.equal(f.removedHashes.length, 0, 'failed deletion must preserve sync hashes');
    } else {
      await handler({ path: f.path, pageIndex: 4 }, f.p);
      assert.equal(f.calls.length, 1, 'already absent paths never call the removal API again');
      assert.equal(f.p[stats].deleted, 1);
      assert.equal(f.p[stats].alreadyAbsent, 1);
      assert.deepEqual(f.completed, [[kind, 3], [kind, 4]]);
    }
    assert.equal(f.p[stats].needDelete, 7, 'outcome tracking must not change the server task count');
  }
}
{
  const f = fixture('folder');
  helpers.waitForFolderEmpty = async () => false;
  await load('src/lib/sync/operator_folder.ts').receiveFolderSyncDelete({ path: f.path }, f.p);
  assert.equal(f.calls.length, 0, 'non-empty folders retain the existing skip safeguard');
}
{
  const actual = load('src/lib/utils/helpers.ts');
  const p = { settings: { syncExcludeWhitelist: '.trash/**' }, app: { vault: { configDir: '.obsidian' } } };
  for (const path of ['.trash', '.trash/note.md', '.trash\\nested\\file.png']) {
    assert.equal(actual.isPathExcluded(path, p), true);
    assert.equal(actual.configIsPathExcluded(path, p), true);
    assert.equal(actual.isFolderSyncPathExcluded(path, p), true);
  }
}
console.log('PASS: fileManager.trashFile for notes/files/folders, adapterRemove for config, failure preservation, non-empty folders and trash exclusion');

for (const [kind, handler] of [['note', note.receiveNoteSyncRename], ['file', file.receiveFileSyncRename], ['folder', folder.receiveFolderSyncRename]]) {
  const f = fixture(kind, true);
  const source = kind === 'folder' ? new TFolder('old') : new TFile('old');
  const target = kind === 'folder' ? new TFolder('new') : new TFile('new');
  const get = path => path === 'old' ? source : target;
  f.p.app.vault.getFileByPath = get;
  f.p.app.vault.getAbstractFileByPath = get;
  let renames = 0;
  f.p.app.vault.rename = async () => { renames++; };
  f.p.lastSyncPathRenamed = new Set();
  f.p.fileDownloadSessions = new Map();
  await handler({ oldPath: 'old', path: 'new', pageIndex: 2 }, f.p);
  assert.equal(f.calls.length, 1, 'rename collision must try to trash the old target via fileManager.trashFile');
  assert.equal(f.calls[0][0], 'trashFile');
  assert.equal(f.calls[0][1], target);
  assert.equal(renames, 0, 'failed target recovery must abort rename');
}
assert.equal(permanentCalls, 0, 'no unexpected deletion API called on any path');
console.log('PASS: rename targets use fileManager.trashFile and trash failures abort replacement');
