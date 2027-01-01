import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// P3-02: sync diagnostics must stay an in-memory, whitelist-only buffer. Copied output may
// contain versions, platforms, counts, booleans and fixed labels — never synthetic private
// paths, filenames, free text, note bodies, credentials, server addresses or URL parameters.

const root = path.resolve(import.meta.dirname, '..');

const PRIVATE_VAULT_NAME = 'SyntheticVaultName_7f3c';
const PRIVATE_VAULT_PATH = `/Users/SyntheticUserX/PrivateArea/${PRIVATE_VAULT_NAME}`;
const PRIVATE_RELATIVE_PATH = 'Synthetic Folder/Confidential Note_91ab.md';
const PRIVATE_FILENAME = 'Confidential Note_91ab.md';
const PRIVATE_FREE_TEXT = 'SyntheticFreeText_4c2e plain words that must never be copied';
const PRIVATE_BODY = 'SyntheticNoteBody_5d8f secret paragraph that must not be mirrored';
const PRIVATE_TOKEN = 'syntheticCredentialToken_6a1b';
const PRIVATE_SERVER_URL = 'https://sync.private.invalid:8443/api/sync';
const PRIVATE_URL_PARAM = 'syntheticQueryParam_2e9d';
const PRIVATE_VALUE_FOR_ACTION = 'SyntheticActionValue_03cd';
const ALL_PRIVATE_VALUES = [
  PRIVATE_VAULT_NAME,
  PRIVATE_VAULT_PATH,
  PRIVATE_RELATIVE_PATH,
  PRIVATE_FILENAME,
  PRIVATE_FREE_TEXT,
  PRIVATE_BODY,
  PRIVATE_TOKEN,
  PRIVATE_SERVER_URL,
  PRIVATE_URL_PARAM,
  PRIVATE_VALUE_FOR_ACTION,
];

const obsidianStub = {
  Platform: { isMobile: false, isIosApp: false, isMacOS: true, isWin: false, isLinux: false, isDesktopApp: true, isTablet: false },
  moment: () => ({ format: () => '2026-01-01 00:00:00' }),
};

function load(relPath, extra = {}, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, WeakSet, WeakMap, ArrayBuffer, Uint8Array,
    Error, TypeError, JSON, Object, Array, String, Number, Boolean, Date, Math, BigInt, RegExp,
    URL, encodeURI, encodeURIComponent, decodeURIComponent, Promise, setTimeout, clearTimeout,
    require(id) {
      if (id === 'obsidian') return obsidianStub;
      if (id in extra) return extra[id];
      throw new Error(`Unexpected require: ${id}`);
    },
    ...globals,
  }, { filename: sourcePath });
  return module.exports;
}

function assertNoPrivateValues(text, label) {
  for (const value of ALL_PRIVATE_VALUES) {
    assert.equal(text.includes(value), false, `${label} must not contain synthetic private value: ${value}`);
  }
}

function createDiagnostics(opts = {}) {
  const writes = [];
  const dumps = [];
  const diagnostics = load('src/lib/utils/sync_diagnostics.ts', {
    '../helpers_obsidian_bypass': { dump: (...args) => dumps.push(args) },
    '../../i18n/lang': { $: key => key },
  }, {
    navigator: {
      clipboard: {
        writeText: async (text) => {
          if (opts.failCopy) throw new Error(opts.failCopyMessage || 'clipboard unavailable');
          writes.push(text);
        },
      },
    },
  });
  return { diagnostics, writes, dumps };
}

function makePlugin(overrides = {}) {
  const metadata = {
    isInitSync: true,
    lastNoteSyncTime: 1712345678000,
    lastFileSyncTime: 0,
    lastConfigSyncTime: 42,
    lastFolderSyncTime: 7,
    ...(overrides.metadata || {}),
  };
  return {
    manifest: { version: overrides.version ?? '2.6.0' },
    app: { version: overrides.appVersion ?? '1.8.0' },
    localStorageManager: {
      getMetadata: overrides.getMetadata || ((key) => metadata[key]),
    },
    fileHashManager: {
      getStats: overrides.getStats || (() => ({ totalFiles: 17 })),
    },
    syncState: {
      conflictedPaths: new Set(['synthetic/conflict.md']),
      pendingNoteModifies: new Map([['synthetic/pending.md', 'hash']]),
      negotiated: true,
      syncUpChunkNum: 64,
      syncDownChunkNum: 32,
      pipelineWindowUp: 4,
      pipelineWindowDown: 2,
      ...(overrides.syncState || {}),
    },
    settings: {
      syncEnabled: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      configSyncEnabled: true,
      offlineDeleteSyncEnabled: false,
      cloudPreviewEnabled: false,
      logEnabled: 'console',
      vault: PRIVATE_VAULT_NAME,
      api: PRIVATE_SERVER_URL,
      apiToken: PRIVATE_TOKEN,
      debugRemoteUrls: `${PRIVATE_SERVER_URL}?debug=${PRIVATE_URL_PARAM}`,
      ...(overrides.settings || {}),
    },
  };
}

const privateMessage = `GET ${PRIVATE_SERVER_URL}?access_token=${PRIVATE_TOKEN}&vault=${PRIVATE_URL_PARAM} ${PRIVATE_FREE_TEXT} ${PRIVATE_VAULT_PATH}/${PRIVATE_FILENAME}`;

// 0. In-memory only: no fork persistence, retry queue, baseline protocol or log-writer binding.
{
  const source = fs.readFileSync(path.join(root, 'src/lib/utils/sync_diagnostics.ts'), 'utf8');
  for (const forbidden of [
    'diagnostics.json', 'retryQueue', 'confirmedBaselines', 'bindSyncLogWriter',
    'flushSyncDiagnostics', 'initSyncDiagnostics', 'setTimeout', 'localStorage.setItem',
  ]) {
    assert.equal(source.includes(forbidden), false, `sync_diagnostics must not include ${forbidden}`);
  }
  const { diagnostics } = createDiagnostics();
  for (const removed of [
    'recordDiag', 'recordDiagBufferOnly', 'bindSyncLogWriter', 'initSyncDiagnostics', 'flushSyncDiagnostics',
  ]) {
    assert.equal(removed in diagnostics, false, `unused fork API ${removed} must be absent`);
  }
}

// 1. Startup snapshot + arbitrary log fields: copied text contains only whitelisted numbers,
// booleans and fixed labels. Synthetic private paths, filenames, free text, bodies, credentials
// and URL parameters are all absent.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();

  diagnostics.recordStartupState(plugin);
  diagnostics.mirrorSyncLog({
    action: 'NoteModify',
    status: 'error',
    message: privateMessage,
    path: `${PRIVATE_VAULT_PATH}/${PRIVATE_RELATIVE_PATH}`,
    vault: PRIVATE_VAULT_NAME,
  });
  diagnostics.mirrorSyncLog({
    action: 'FolderDeleteSkipped',
    status: 'cancelled',
    message: `skip ${PRIVATE_RELATIVE_PATH} ${PRIVATE_FREE_TEXT}`,
    path: PRIVATE_RELATIVE_PATH,
    vault: PRIVATE_VAULT_NAME,
  });
  diagnostics.mirrorSyncLog({
    action: 'NoteManualMergeConflict',
    status: 'error',
    message: JSON.stringify({ serverContent: PRIVATE_BODY, baseContent: PRIVATE_BODY, message: PRIVATE_FREE_TEXT, serverHash: PRIVATE_TOKEN }),
    path: PRIVATE_RELATIVE_PATH,
    vault: PRIVATE_VAULT_NAME,
  });
  diagnostics.mirrorSyncLog({
    action: `SyntheticAction ${PRIVATE_FREE_TEXT} ${PRIVATE_VALUE_FOR_ACTION}`,
    status: 'error',
    message: PRIVATE_FREE_TEXT,
    path: PRIVATE_RELATIVE_PATH,
  });

  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assertNoPrivateValues(text, 'copied diagnostics');

  assert.ok(text.includes('Plugin: 2.6.0'));
  assert.ok(text.includes('Obsidian: 1.8.0 (macOS)'));
  assert.ok(text.includes('"pluginVersion":"2.6.0"'));
  assert.ok(text.includes('"isInitSync":true'));
  assert.ok(text.includes('"cursors":{"note":1712345678000,"file":0,"config":42,"folder":7}'));
  assert.ok(text.includes('"hashEntries":17'));
  assert.ok(text.includes('"conflictedPaths":1'));
  assert.ok(text.includes('"pendingNoteModifies":1'));
  assert.ok(text.includes('"negotiated":{"negotiated":true,"chunkUp":64,"chunkDown":32,"windowUp":4,"windowDown":2}'));
  assert.ok(text.includes('"flags":{"syncEnabled":true,"manualSyncEnabled":false,"readonlySyncEnabled":false,"configSyncEnabled":true,"offlineDeleteSyncEnabled":false,"cloudPreviewEnabled":false,"logEnabled":"console"}'));

  assert.ok(text.includes('Diagnostics (5):'));
  assert.ok(text.includes(' error SyncError {"category":"note","conflict":false,"operation":"Modify"}'));
  assert.ok(text.includes(' warn SyncCancelled {"category":"folder","conflict":false}'));
  assert.ok(text.includes(' error SyncError {"category":"note","conflict":true}'));
  assert.ok(text.includes(' error SyncError {"category":"other","conflict":false}'));
  for (const raw of ['NoteModify', 'FolderDeleteSkipped', 'NoteManualMergeConflict', 'SyntheticAction', 'http://', 'https://']) {
    assert.equal(text.includes(raw), false, `copied diagnostics must not include raw value: ${raw}`);
  }
}

// 2. SyncSummary is reduced to whitelisted numeric / boolean / enum fields; extra JSON fields
// (including free text and private paths) are dropped.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  diagnostics.mirrorSyncLog({
    action: 'SyncSummary',
    status: 'success',
    message: JSON.stringify({
      syncType: 'incremental',
      hasChanges: true,
      failed: 0,
      note: { upload: 2, modify: 3, delete: 4 },
      file: { upload: 5, modify: 6, delete: 7 },
      config: { upload: 8, modify: 9, delete: 10 },
      debug: { path: PRIVATE_VAULT_PATH, freeText: PRIVATE_FREE_TEXT, body: PRIVATE_BODY },
      token: PRIVATE_TOKEN,
      url: `${PRIVATE_SERVER_URL}?q=${PRIVATE_URL_PARAM}`,
    }),
    path: PRIVATE_RELATIVE_PATH,
    vault: PRIVATE_VAULT_NAME,
  });
  diagnostics.mirrorSyncLog({
    action: 'SyncSummary',
    status: 'cancelled',
    message: JSON.stringify({ syncType: 'full', hasChanges: false, extra: PRIVATE_FREE_TEXT }),
    path: PRIVATE_RELATIVE_PATH,
  });
  diagnostics.mirrorSyncLog({
    action: 'SyncSummary',
    status: 'success',
    message: JSON.stringify({ syncType: PRIVATE_FREE_TEXT, hasChanges: 'true', failed: '2', note: { upload: PRIVATE_TOKEN } }),
    path: PRIVATE_RELATIVE_PATH,
  });
  diagnostics.mirrorSyncLog({
    action: 'SyncSummary',
    status: 'success',
    message: `not json ${PRIVATE_FREE_TEXT}`,
    path: PRIVATE_RELATIVE_PATH,
  });

  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assertNoPrivateValues(text, 'round summaries');
  assert.ok(text.includes('Rounds (last 4):'));
  assert.ok(text.includes('- {"syncType":"incremental","status":"success","hasChanges":true,"failed":0,"note":{"upload":2,"modify":3,"delete":4},"file":{"upload":5,"modify":6,"delete":7},"config":{"upload":8,"modify":9,"delete":10}}'));
  assert.ok(text.includes('- {"syncType":"full","status":"cancelled","hasChanges":false,"failed":0,"note":{"upload":0,"modify":0,"delete":0},"file":{"upload":0,"modify":0,"delete":0},"config":{"upload":0,"modify":0,"delete":0}}'));
  assert.ok(text.includes('- {"syncType":"other","status":"success","hasChanges":false,"failed":2,"note":{"upload":0,"modify":0,"delete":0},"file":{"upload":0,"modify":0,"delete":0},"config":{"upload":0,"modify":0,"delete":0}}'));
  assert.ok(text.includes('- {"syncType":"other","status":"success","hasChanges":false,"failed":0,"note":{"upload":0,"modify":0,"delete":0},"file":{"upload":0,"modify":0,"delete":0},"config":{"upload":0,"modify":0,"delete":0}}'));
  assert.ok(text.includes(' warn SyncRoundSummary '));
  assert.ok(text.includes(' info SyncRoundSummary '));
  assert.equal(text.includes('"debug"'), false);
  assert.equal(text.includes('"token"'), false);
  assert.equal(text.includes('"url"'), false);
}

// 3. Ring buffer: evicts the oldest info first, otherwise evicts the oldest entry; a new info
// entry added while all retained entries are errors is itself evicted first.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  diagnostics.recordStartupState(plugin);
  for (let i = 0; i < 299; i++) {
    diagnostics.mirrorSyncLog({ action: 'NoteModify', status: 'error' });
  }
  let text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes('Diagnostics (300):'));
  assert.ok(text.includes(' StartupState'));
  diagnostics.mirrorSyncLog({ action: 'NoteModify', status: 'error' });
  text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes('Diagnostics (300):'));
  assert.equal(text.includes(' StartupState'), false, 'oldest info is evicted before errors');
  assert.ok(text.includes('Startup:'), 'startup snapshot line remains available');

  diagnostics.mirrorSyncLog({ action: 'SyncSummary', status: 'success', message: JSON.stringify({ syncType: 'incremental' }) });
  text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes('Diagnostics (300):'));
  assert.equal(text.includes('SyncRoundSummary'), false, 'new info entry is evicted when the ring holds only errors');
  assert.ok(text.includes('Rounds (last 1):'), 'round summary remains in the recent-rounds list');
}

// 4. Only the last 5 sync rounds are kept in the Rounds list.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  for (let i = 1; i <= 7; i++) {
    diagnostics.mirrorSyncLog({
      action: 'SyncSummary',
      status: 'success',
      message: JSON.stringify({ syncType: i % 2 ? 'full' : 'incremental', hasChanges: true, failed: i }),
    });
  }
  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes('Rounds (last 5):'));
  const roundsSection = text.split('Diagnostics')[0];
  const bullets = roundsSection.split('\n').filter(line => line.startsWith('- '));
  assert.equal(bullets.length, 5);
  for (let i = 1; i <= 2; i++) {
    assert.equal(roundsSection.includes(`"failed":${i},`), false, `round ${i} should be trimmed`);
  }
  for (let i = 3; i <= 7; i++) {
    assert.ok(roundsSection.includes(`"failed":${i},`), `round ${i} should remain`);
  }
}

// 5. Free-text / non-boolean / non-numeric values placed in startup fields are dropped or
// normalized to fixed safe defaults.
{
  const plugin = makePlugin({
    version: PRIVATE_FREE_TEXT,
    appVersion: PRIVATE_VAULT_PATH,
    metadata: {
      isInitSync: 'true',
      lastNoteSyncTime: PRIVATE_FREE_TEXT,
      lastFileSyncTime: '123abc',
      lastConfigSyncTime: -5,
      lastFolderSyncTime: '6',
    },
    settings: {
      syncEnabled: 'true',
      manualSyncEnabled: true,
      readonlySyncEnabled: 1,
      configSyncEnabled: 'false',
      offlineDeleteSyncEnabled: true,
      cloudPreviewEnabled: null,
      logEnabled: PRIVATE_FREE_TEXT,
    },
  });
  const { diagnostics } = createDiagnostics();
  diagnostics.recordStartupState(plugin);
  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assertNoPrivateValues(text, 'invalid startup input');
  assert.ok(text.includes('Plugin: n/a'));
  assert.ok(text.includes('Obsidian: n/a (macOS)'));
  assert.ok(text.includes('"pluginVersion":"n/a"'));
  assert.ok(text.includes('"isInitSync":false'));
  assert.ok(text.includes('"cursors":{"note":0,"file":0,"config":0,"folder":6}'));
  assert.ok(text.includes('"flags":{"syncEnabled":false,"manualSyncEnabled":true,"readonlySyncEnabled":false,"configSyncEnabled":false,"offlineDeleteSyncEnabled":true,"cloudPreviewEnabled":false,"logEnabled":"off"}'));
}

// 6. A startup collection failure records a fixed event kind, not the exception text.
{
  const plugin = makePlugin({
    getMetadata: () => { throw new Error(`${PRIVATE_FREE_TEXT} ${PRIVATE_VAULT_PATH}`); },
  });
  const { diagnostics } = createDiagnostics();
  diagnostics.recordStartupState(plugin);
  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assertNoPrivateValues(text, 'startup failure');
  assert.ok(text.includes('Startup: none'));
  assert.ok(text.includes(' warn StartupStateUnavailable'));
  assert.equal(text.includes('SyncLog'), false);
  assert.equal(text.includes('Exception'), false);
}

// 7. Copy succeeds with the exact whitelisted text; clipboard failure returns false and dumps
// only a fixed message (never the thrown text).
{
  const plugin = makePlugin();
  const ok = createDiagnostics();
  ok.diagnostics.recordStartupState(plugin);
  assert.equal(await ok.diagnostics.copySyncDiagnostics(plugin), true);
  const withoutCaptureTime = text => text.replace(/^Captured: .*$/m, 'Captured:');
  assert.match(ok.writes[0], /^Captured: \d{4}-.*Z$/m);
  assert.deepEqual(ok.writes.map(withoutCaptureTime), [withoutCaptureTime(ok.diagnostics.buildSyncDiagnosticsText(plugin))]);
  assertNoPrivateValues(ok.writes[0], 'clipboard output');

  const fail = createDiagnostics({ failCopy: true, failCopyMessage: PRIVATE_FREE_TEXT });
  fail.diagnostics.recordStartupState(plugin);
  assert.equal(await fail.diagnostics.copySyncDiagnostics(plugin), false);
  const dumpText = JSON.stringify(fail.dumps);
  assert.ok(dumpText.includes('SyncDiagnostics: copy failed'));
  assert.equal(dumpText.includes(PRIVATE_FREE_TEXT), false);
}

// 8. Integration with SyncLogManager: new error entries and pending→error transitions are
// mirrored; success entries are ignored; summaries keep only whitelisted fields; raw action,
// message, path and vault never reach the copied diagnostics.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  const syncLogModule = load('src/lib/sync/sync_log_manager.ts', {
    '../utils/sync_diagnostics': diagnostics,
    '../utils/helpers': { dumpError: () => {} },
    '../../i18n/lang': { $: () => '' },
    '../../main': {},
  }, {
    window: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  const manager = syncLogModule.SyncLogManager.getInstance();
  manager.init(plugin);

  manager.addLog('receive', 'NoteModify', privateMessage, 'error', PRIVATE_RELATIVE_PATH, PRIVATE_VAULT_NAME);
  manager.addOrUpdateLog({
    id: 'pending-upload-1', type: 'send', action: 'FileUpload', status: 'pending',
    path: PRIVATE_RELATIVE_PATH, message: PRIVATE_FREE_TEXT, vault: PRIVATE_VAULT_NAME,
  });
  manager.addOrUpdateLog({
    id: 'pending-upload-1', type: 'send', action: 'FileUpload', status: 'error',
    path: PRIVATE_RELATIVE_PATH, message: PRIVATE_FREE_TEXT, vault: PRIVATE_VAULT_NAME,
  });
  manager.addLog('receive', 'NoteMtime', PRIVATE_FREE_TEXT, 'success', PRIVATE_RELATIVE_PATH, PRIVATE_VAULT_NAME);
  manager.addOrUpdateLog({
    id: 'summary-1', type: 'info', action: 'SyncSummary', status: 'success',
    message: JSON.stringify({
      syncType: 'full', hasChanges: true, failed: 1,
      note: { upload: 1, modify: 2, delete: 3 }, file: { upload: 4, modify: 5, delete: 6 }, config: { upload: 7, modify: 8, delete: 9 },
      content: PRIVATE_BODY, path: PRIVATE_VAULT_PATH, token: PRIVATE_TOKEN,
    }),
  });

  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assertNoPrivateValues(text, 'SyncLogManager integration');
  assert.ok(text.includes('Diagnostics (3):'));
  assert.ok(text.includes(' error SyncError {"category":"note","conflict":false,"operation":"Modify","source":"receive"}'));
  assert.ok(text.includes(' error SyncError {"category":"attachment","conflict":false,"operation":"Upload","source":"send"}'));
  assert.ok(text.includes(' warn SyncRoundSummary '));
  assert.ok(text.includes('Rounds (last 1):'));
  assert.ok(text.includes('- {"syncType":"full","status":"success","hasChanges":true,"failed":1,"note":{"upload":1,"modify":2,"delete":3},"file":{"upload":4,"modify":5,"delete":6},"config":{"upload":7,"modify":8,"delete":9}}'));
  for (const raw of ['NoteModify', 'FileUpload', 'NoteMtime', 'SyncSummary']) {
    assert.equal(text.includes(raw), false, `integration output must not include raw action: ${raw}`);
  }
}

// 9. No-detail events keep a space between the event kind and "n/a".
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  diagnostics.recordStartupState(plugin);
  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes(' info StartupState n/a'), 'no-detail event must render "kind n/a" with a space');
  assert.equal(text.includes('StartupStaten/a'), false);
}

// 10. Pending is clamped back to an existing status before diffing: an error entry that
// receives a pending progress update must not be mirrored into the diagnostics buffer twice.
{
  const plugin = makePlugin();
  const { diagnostics } = createDiagnostics();
  const syncLogModule = load('src/lib/sync/sync_log_manager.ts', {
    '../utils/sync_diagnostics': diagnostics,
    '../utils/helpers': { dumpError: () => {} },
    '../../i18n/lang': { $: () => '' },
    '../../main': {},
  }, {
    window: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  const manager = syncLogModule.SyncLogManager.getInstance();
  manager.init(plugin);

  manager.addOrUpdateLog({
    id: 'upload-1', type: 'send', action: 'FileUpload', status: 'pending',
    path: PRIVATE_RELATIVE_PATH, vault: PRIVATE_VAULT_NAME,
  });
  manager.addOrUpdateLog({
    id: 'upload-1', type: 'send', action: 'FileUpload', status: 'error',
    path: PRIVATE_RELATIVE_PATH, vault: PRIVATE_VAULT_NAME,
  });
  manager.addOrUpdateLog({
    id: 'upload-1', type: 'send', action: 'FileUpload', status: 'pending', progress: 50,
    path: PRIVATE_RELATIVE_PATH, vault: PRIVATE_VAULT_NAME,
  });

  const text = diagnostics.buildSyncDiagnosticsText(plugin);
  assert.ok(text.includes('Diagnostics (1):'), 'error entry updated back to pending must not be mirrored twice');
  assert.ok(text.includes(' error SyncError {"category":"attachment","conflict":false,"operation":"Upload","source":"send"}'));
}

// 11. Wiring: the startup snapshot is recorded after restoring and pruning conflicts.
{
  const source = fs.readFileSync(path.join(root, 'src/main.ts'), 'utf8');
  const restoreIndex = source.indexOf('this.syncState.conflictedPaths = storedConflictedPaths');
  const pruneIndex = source.indexOf('this.syncState.pruneMissingConflicts(');
  const recordIndex = source.indexOf('recordStartupState(this)');
  assert.ok(restoreIndex >= 0 && pruneIndex >= 0 && recordIndex >= 0, 'main.ts must restore/prune conflicts and record startup state');
  assert.ok(recordIndex > pruneIndex, 'recordStartupState must run after pruneMissingConflicts');
  assert.ok(recordIndex > restoreIndex, 'recordStartupState must run after restoring conflictedPaths');
}

// 12. Live state uses counts and flags only. Unknown fields must not imply empty queues.
{
  const { diagnostics } = createDiagnostics();
  const plugin = makePlugin({ settings: { manualSyncEnabled: true } });
  plugin.websocket = { isConnected: () => false, isAuth: false, isRegister: true };
  diagnostics.mirrorSyncLog({ action: 'NoteModify' + PRIVATE_TOKEN, type: PRIVATE_FREE_TEXT, status: 'error' });
  diagnostics.mirrorSyncLog({ action: 'SyncSummary', status: 'error', message: '{"stalled":true}' });
  const report = diagnostics.buildSyncReport(plugin, true);
  assertNoPrivateValues(report.text, 'feedback');
  assert.match(report.summary, /diag.offline/);
  assert.match(report.summary, /diag.manual/);
  assert.match(report.summary, /diag.stalled/);
  assert.match(report.text, /diag.expect[\s\S]*diag.actual[\s\S]*diag.steps/);
  assert.doesNotMatch(diagnostics.buildSyncDiagnosticsText(plugin), /diag.expect/);
  assert.doesNotMatch(report.text, /"operation"|"source"|synthetic\//);
  const current = JSON.parse(report.text.match(/^Current: (.+)$/m)[1]);
  assert.equal(current.pending.note, 1);
  assert.equal(current.pending.attachment, null);
  assert.equal(current.noteConflicts, 1);
  assert.equal(current.connected, false);
  plugin.websocket.isConnected = () => { throw new Error(PRIVATE_TOKEN); };
  const unavailable = diagnostics.buildSyncReport(plugin);
  assert.match(unavailable.text, /"connected":null/);
  assert.doesNotMatch(unavailable.summary, /diag.offline/);
  assertNoPrivateValues(unavailable.text, 'inaccessible host state');
  const clean = createDiagnostics().diagnostics.buildSyncReport({});
  assert.equal(clean.summary, 'diag.uncertain');
}

// 13. Feedback uses the safe report only. Clipboard denial keeps the preview and the issue link.
{
  let modal, denied = false;
  const writes = [], opened = [];
  const { diagnostics } = createDiagnostics();
  const view = load('src/lib/settings/tab_debug.ts', {
    'fflate': {}, '../utils/helpers': {}, '../sync/operator': {}, '../../views/debug-log-modal': {},
    '../../views/confirm-modal': { ConfirmModal: class {
      constructor(_app, _title, message, confirm) { Object.assign(this, {message, confirm}); }
      open() { modal = this; }
    } },
    '../utils/sync_diagnostics': diagnostics, '../../i18n/lang': { $: key => key },
    './setting_schema': {}, './setting_modals': {}, './setting_helpers': { buildDebugInfo: () => PRIVATE_TOKEN },
  }, {
    navigator: { clipboard: { writeText: async text => {
      if (denied) throw new Error(PRIVATE_TOKEN);
      writes.push(text);
    } } },
    window: { open: url => opened.push(url) },
  });
  const buttons = new Map();
  const root = {
    createDiv() { return this; },
    setText() {},
    createEl() { return { setText(key) { buttons.set(key, this); }, setAttribute() {} }; },
  };
  view.renderDebugTools({ app: {}, plugin: makePlugin() }, root, true);
  const feedback = buttons.get('setting.support.issue');
  await feedback.onclick();
  assert.equal(writes.length, 1);
  assertNoPrivateValues(writes[0], 'issue clipboard');
  assert.match(writes[0], /diag.prompt/);
  assert.match(modal.message, /diag.conflicts[\s\S]*setting.support.issue_notice/);
  assert.equal(opened.length, 0);
  modal.confirm();
  assert.deepEqual(opened, ['https://github.com/haierkeys/obsidian-fast-note-sync/issues']);
  denied = true;
  await feedback.onclick();
  assert.match(modal.message, /diag.conflicts[\s\S]*setting.support.copy_diagnostics_failed/);
  assert.doesNotMatch(modal.message, /issue_notice/);
  assertNoPrivateValues(modal.message, 'clipboard denial');
  assert.equal(opened.length, 1);
}

console.log('sync-diagnostics tests passed');
