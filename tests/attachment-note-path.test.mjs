// Inbound attachment messages must never touch a note (.md) path: notes are synced on the note
// channel. A server attachment record sharing a note's path used to delete, overwrite, rename or
// rewrite the note on every device.
// Run: node tests/attachment-note-path.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
class TFile { constructor(path) { this.path = path; this.stat = { mtime: 1, ctime: 1, size: 3 }; } }
class TFolder { constructor(path) { this.path = path; this.children = []; } }
const logs = [];
let deleted = [];
const helpers = { dump: noop, dumpError: noop, isPathExcluded: () => false,
  checkAndNotifyCaseConflict: () => false, notifySyncFailureOnce: noop, isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => '50 MB', sleep: async () => {}, logMemorySnapshot: noop,
  vaultDelete: async (_vault, f) => deleted.push(['delete', f.path]) };
const code = ts.transpileModule(fs.readFileSync('src/lib/sync/operator_file.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
const module = { exports: {} };
vm.runInNewContext(code, { module, exports: module.exports, console,
  window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop },
  require: id => id === 'obsidian' ? { TFile, TFolder, normalizePath: x => x.replace(/\\/g, '/').normalize('NFC'), Platform: { isMobile: false } }
    : id.includes('sync_log_manager') ? { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a), addOrUpdateLog: noop }) } }
    : id === './remote_path_guard' ? { blockAliasedRemoteMutation: () => false }
    : id.includes('helpers') ? helpers
    : {} });
const file = module.exports;

function fixture(paths) {
  const items = new Map(paths.map(p => [p, new TFile(p)]));
  const touched = [], sent = [], completed = [];
  deleted = touched;
  const p = {
    settings: { syncEnabled: true, cloudPreviewEnabled: false },
    app: { fileManager: { trashFile: async f => touched.push(['trash', f.path]) }, vault: {
      getFileByPath: path => items.get(path) ?? null,
      getAbstractFileByPath: path => items.get(path) ?? null,
      getFolderByPath: () => ({}),
      delete: async f => touched.push(['delete', f.path]),
      trash: async f => touched.push(['trash', f.path]),
      rename: async (f, to) => touched.push(['rename', f.path, to]),
      readBinary: async () => new ArrayBuffer(3),
      modifyBinary: async f => touched.push(['modifyBinary', f.path]),
    } },
    websocket: { SendMessage: (type, data) => sent.push([type, data.path]) },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    lockManager: { withLock: async (_, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop,
    lastSyncPathDeleted: new Set(), lastSyncPathRenamed: new Set(), lastSyncMtime: new Map(),
    pendingFileDeleteAcks: new Set(), pendingUploadHashes: new Map(), pendingDeleteFilePaths: new Set(),
    fileDownloadSessions: new Map(),
    syncState: { pendingFilePushPageIndex: new Map() },
    fileHashManager: { removeFileHash: noop, setFileHash: noop, getPathHash: () => 'synced', getValidHash: () => 'synced' },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
    fileSyncTasks: { failed: 0 }, totalFilesToDownload: 0,
    recordSyncCompleted: (...args) => completed.push(args),
  };
  return { p, touched, sent, completed };
}

// The note's server spelling may be NFD; the guard looks at the canonical (NFC) path.
const nfd = 'notes/カ\u3099.md';
for (const notePath of ['guidance.md', 'notes/論證圖.md', nfd]) {
  const local = notePath.normalize('NFC');
  const cases = [
    ['FileDelete', file.receiveFileSyncDelete, { path: notePath, pageIndex: 4 }],
    ['FileUpdate', file.receiveFileSyncUpdate, { path: notePath, pathHash: 'h', contentHash: 'c', size: 3, mtime: 2, ctime: 2, lastTime: 9, pageIndex: 4 }],
    ['FileMtime', file.receiveFileSyncMtime, { path: notePath, mtime: 2, ctime: 2, pageIndex: 4 }],
    ['FileRename (source)', file.receiveFileSyncRename, { oldPath: notePath, path: 'moved.pdf', pageIndex: 4 }],
    ['FileRename (target)', file.receiveFileSyncRename, { oldPath: 'scan.pdf', path: notePath, pageIndex: 4 }],
  ];
  for (const [label, handler, data] of cases) {
    logs.length = 0;
    const f = fixture([local, 'scan.pdf']);
    await handler(data, f.p);
    const tag = `${label} ${JSON.stringify(notePath)}`;
    assert.deepEqual(f.touched, [], `${tag}: note must not be deleted, renamed or rewritten`);
    assert.deepEqual(f.sent, [], `${tag}: no attachment download may be requested for a note path`);
    assert.deepEqual(f.completed, [['file', 4]], `${tag}: page accounted for exactly once`);
    assert.equal(f.p.fileSyncTasks.failed, 0, tag);
    assert(logs.some(l => String(l[1]).endsWith('NotePathSkipped')), `${tag}: skip is logged`);
  }
}

// Ordinary attachments are still handled.
{
  const f = fixture(['scan.pdf']);
  await file.receiveFileSyncDelete({ path: 'scan.pdf', pageIndex: 1 }, f.p);
  // Remote deletions may delete permanently or move to the local trash; either way the attachment goes.
  assert.equal(f.touched.length, 1);
  assert(['delete', 'trash'].includes(f.touched[0][0]) && f.touched[0][1] === 'scan.pdf', JSON.stringify(f.touched));
  assert.deepEqual(f.completed, [['file', 1]]);
}
{
  const f = fixture(['scan.pdf']);
  await file.receiveFileSyncRename({ oldPath: 'scan.pdf', path: 'moved.pdf', pageIndex: 1 }, f.p);
  assert.deepEqual(f.touched, [['rename', 'scan.pdf', 'moved.pdf']]);
}
console.log('PASS: attachment delete/update/mtime/rename messages skip note (.md) paths, including NFD spellings; attachments still handled (delete, rename)');
