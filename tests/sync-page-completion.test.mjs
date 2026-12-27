import assert from 'node:assert/strict';
import { loadTsModule } from './helpers/load_ts.mjs';

const noop = () => {};
class MockFile {}
const helpers = { dump: noop, dumpError: noop, isPathExcluded: () => false,
  hashContent: x => x, hashContentAsync: async x => x, getPluginDir: () => '.plugin',
  checkAndNotifyCaseConflict: () => false, notifySyncFailureOnce: noop };
const summaryLogs = [];
const logs = { addLog: noop, addOrUpdateLog: log => summaryLogs.push(log), logReceivedMessage: noop };
function load(file, extra = {}, globals = {}) {
  return loadTsModule(file, {
    fallbackEmpty: true,
    globals: {
      window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop },
      ...globals,
    },
    mocks: id => {
      if (id in extra) return extra[id];
      if (id === 'obsidian') return { normalizePath: x => x, TFile: MockFile, Platform: { isMobile: false } };
      if (id.includes('helpers')) return helpers;
      if (id.includes('sync_log_manager')) return { SyncLogManager: { getInstance: () => logs } };
      if (id.includes('i18n/lang')) return { $: key => key };
      if (id.includes('operator_config') || id.includes('operator_folder') || id.includes('operator_note') || id.includes('file_cloud_preview') || id.includes('confirm-modal') || id.includes('websocket_action')) return {};
      return undefined;
    },
  });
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
      applyDeferredFileSyncTime: () => {},
      recoverInterruptedDownloads: async () => {},
      checkAndUploadAttachments: async () => {}
    }
  }, { WebSocket: { OPEN: 1 } });
  for (const failed of [0, 1]) {
    const metadata = new Map();
    const stats = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 5, alreadyAbsent: 5, failed: 0 });
    const p = {
      syncState: { activeSyncContext: 'current', newConflictedPathsThisRound: new Set(), offlineGuardSkippedThisRound: false },
      settings: { syncEnabled: true, configSyncEnabled: true },
      websocket: { ws: { readyState: 1, bufferedAmount: 0 } },
      progressTracker: { isTypeFullyDone: () => true, getOverallPct: () => 100, forceComplete: noop },
      fileDownloadSessions: new Map(), syncPageStateMap: new Map(),
      noteSyncTasks: stats(), fileSyncTasks: { ...stats(), failed }, configSyncTasks: stats(),
      folderSyncTasks: { ...stats(), deleted: failed },
      resetSyncTasks: noop, updateStatusBar: noop, statusBarManager: { updateConflictBadge: noop },
      expectedSyncCount: 4, localStorageManager: { getMetadata: key => metadata.get(key), setMetadata: (key,value) => metadata.set(key,value) }
    };
    checkSyncCompletion(p);
    const summary = JSON.parse(summaryLogs.findLast(log => log.action === 'SyncSummary').message);
    assert.equal(summary.alreadyAbsent, 20);
    assert.equal(summary.note.delete + summary.file.delete + summary.config.delete, 0);
    assert.equal(summary.folder.delete, failed);
    assert.equal(summary.hasChanges, Boolean(failed));
    assert.equal(metadata.get('isInitSync'), true, 'a completed round enables incremental startup even with failures');
    assert.equal(metadata.has('lastSyncSuccessTime'), failed === 0);
  }
}
console.log('PASS: failed rounds preserve lastSyncSuccessTime but still finish initial sync');
