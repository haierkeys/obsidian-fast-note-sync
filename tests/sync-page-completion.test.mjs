import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
class MockFile {}
const helpers = { dump: noop, dumpError: noop, isPathExcluded: () => false,
  hashContent: x => x, hashContentAsync: async x => x, getPluginDir: () => '.plugin',
  checkAndNotifyCaseConflict: () => false, notifySyncFailureOnce: noop };
const logs = { addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop };
function load(file, extra = {}, globals = {}) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, console,
    window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop },
    ...globals,
    require: id => id === 'obsidian' ? { normalizePath: x => x, TFile: MockFile, Platform: { isMobile: false } }
      : id.includes('helpers') ? helpers
      : id.includes('sync_log_manager') ? { SyncLogManager: { getInstance: () => logs } }
      : extra[id] || {} });
  return module.exports;
}

{
  const { SyncProgressTracker } = load('src/lib/sync/sync_progress_tracker.ts', {
    '../../i18n/lang': { $: key => key }
  }, {
    window: { setTimeout: () => 1, clearTimeout: noop }
  });
  const tracker = new SyncProgressTracker();
  tracker.reset(['file']);
  tracker.recordPageProgress('file', 0, 2, true, true);
  tracker.recordUploadComplete('file');
  for (let i=0; i<10; i++) tracker.recordCompleted('file');
  assert.equal(tracker.isTypeFullyDone('file'), false, 'live ACKs cannot complete unfinished negotiated pages');
  tracker.recordCompleted('file', 0);
  assert.equal(tracker.isTypeFullyDone('file'), false);
  tracker.recordCompleted('file', 0);
  assert.equal(tracker.isTypeFullyDone('file'), true);
}

console.log('PASS: negotiated page completion');
{
  const timers = new Map();
  let nextId = 1;
  const { SyncProgressTracker } = load('src/lib/sync/sync_progress_tracker.ts', {
    '../../i18n/lang': { $: key => key }
  }, {
    window: {
      setTimeout: fn => { const id = nextId++; timers.set(id, fn); return id; },
      clearTimeout: id => timers.delete(id)
    }
  });
  const acks = [];
  const tracker = new SyncProgressTracker();
  tracker.onPageComplete = (_type, page) => acks.push(page);
  tracker.reset(['file']);
  tracker.recordPageProgress('file', 0, 1, false, true);
  tracker.recordPageProgress('file', 1, 1, true, true);
  tracker.recordUploadComplete('file');
  tracker.recordCompleted('file', 0);
  tracker.recordCompleted('file', 1);
  assert.equal(tracker.isTypeFullyDone('file'), true);
  assert.deepEqual(acks, [0]);
  const pending = [...timers.values()];
  timers.clear();
  for (const fn of pending) fn();
  assert.deepEqual(acks, [0], 'completed type must not resend stagnation ACK');
  assert.equal(timers.size, 0, 'completed type must not reschedule stagnation timer');
}
console.log('PASS: completed type stops stagnation timer');
{
  const { checkSyncCompletion } = load('src/lib/sync/operator.ts', {
    '../../i18n/lang': { $: key => key },
    './operator_file': {
      sweepStalledDownloadSessions: async () => 0,
      recoverInterruptedDownloads: async () => {},
      checkAndUploadAttachments: async () => {}
    }
  }, { WebSocket: { OPEN: 1 } });
  for (const failed of [0, 1]) {
    const metadata = new Map();
    const stats = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 });
    const p = {
      syncState: { activeSyncContext: 'current', newConflictedPathsThisRound: new Set(), offlineGuardSkippedThisRound: false },
      settings: { syncEnabled: true, configSyncEnabled: true },
      websocket: { ws: { readyState: 1, bufferedAmount: 0 } },
      progressTracker: { isTypeFullyDone: () => true, getOverallPct: () => 100, forceComplete: noop },
      fileDownloadSessions: new Map(), syncPageStateMap: new Map(),
      noteSyncTasks: stats(), fileSyncTasks: { ...stats(), failed }, configSyncTasks: stats(), folderSyncTasks: stats(),
      resetSyncTasks: noop, updateStatusBar: noop, statusBarManager: { updateConflictBadge: noop },
      expectedSyncCount: 4, localStorageManager: { getMetadata: key => metadata.get(key), setMetadata: (key,value) => metadata.set(key,value) }
    };
    checkSyncCompletion(p);
    assert.equal(metadata.get('isInitSync'), true, 'a completed round enables incremental startup even with failures');
    assert.equal(metadata.has('lastSyncSuccessTime'), failed === 0);
  }
}
console.log('PASS: failed rounds preserve lastSyncSuccessTime but still finish initial sync');
