import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTsLoader } from "./helpers/load_ts.mjs";

// #276: a path in conflictedPaths must not upload (local edits or server NeedPush) until the user
// resolves it, and its base/remote backups survive the start-of-sync cleanup.
// #276：冲突未解决的路径必须暂停上传（本地修改与服务端 NeedPush 均不发送），
// 且其 base/remote 备份在每轮同步开始清理 conflict-notes 时保留。
const root = path.resolve(import.meta.dirname, "..");
class TFile { constructor(p) { this.path = p; this.extension = p.split(".").pop(); this.stat = { size: 1, mtime: 5, ctime: 1 }; } }
const logs = [];
const helpers = new Proxy({
  readVaultNoteText: (app, file) => app.vault.read(file),
  isPathExcluded: () => false,
  hashContent: s => `h${s.length}`,
  hashContentAsync: async s => `h${s.length}`,
  getPluginDir: () => ".obsidian/plugins/fns",
  generateUUID: () => "ctx",
}, { get: (target, name) => target[name] ?? (() => undefined) });
function load(name, extra = {}) {
  const loader = createTsLoader({
    fallbackEmpty: true,
    globals: { window: { setTimeout: () => 1, clearTimeout() {} } },
    mocks: (id) => {
      if (id in extra) return extra[id];
      if (id === "obsidian") return { TFile, TFolder: class {}, normalizePath: p => p, Platform: { isMobile: false } };
      if (id.includes("utils/helpers")) return helpers;
      if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a), addOrUpdateLog() {} }) } };
      if (id.includes("i18n")) return { $: k => k };
      if (id.includes("operator_file") || id.includes("operator_config") || id.includes("operator_folder") || id.includes("file_cloud_preview") || id.includes("confirm-modal") || id.includes("sync_progress_tracker")) return {};
      return undefined;
    },
  });
  return loader.load(`src/lib/sync/${name}.ts`);
}
const note = load("operator_note");

function fixture(conflicted) {
  const file = new TFile("a/x.md"), sent = [], completed = [];
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    app: { vault: { getFileByPath: p => (p === file.path ? file : null), read: async () => "local" } },
    lockManager: { withLock: async (_, fn) => fn() },
    websocket: { SendMessage: async (action, data) => sent.push([action, data.path]) },
    syncState: { conflictedPaths: new Set(conflicted ? [file.path] : []), pendingNotePushPageIndex: new Map() },
    fileHashManager: { getPathHash: () => "base", getValidHash: () => null },
    lastSyncMtime: new Map(), pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(),
    localStorageManager: { savePending() {} },
    concurrencyLimiter: { waitForSlot: async () => true },
    isIgnoredFile: () => false, addIgnoredFile() {}, removeIgnoredFile() {},
    recordSyncCompleted: (...a) => completed.push(a),
  };
  return { file, plugin, sent, completed };
}

for (const conflicted of [false, true]) {
  const f = fixture(conflicted);
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, conflicted ? [] : [["NoteModify", "a/x.md"]], `local edit, conflicted=${conflicted}`);
  const g = fixture(conflicted);
  const logStart = logs.length;
  await note.receiveNoteUpload({ path: "a/x.md", pageIndex: 2 }, g.plugin);
  assert.deepEqual(g.sent, conflicted ? [] : [["NoteModify", "a/x.md"]], `server NeedPush, conflicted=${conflicted}`);
  assert.equal(g.completed.length, conflicted ? 1 : 0, "a paused NeedPush still completes its page");
  const conflictLogs = logs.slice(logStart).filter(l => l[1] === "NoteModifyConflict");
  assert.equal(conflictLogs.length, conflicted ? 1 : 0, "conflicted NeedPush records a NoteModifyConflict log");
  if (conflicted) {
    assert.equal(conflictLogs[0][3], "cancelled", "the conflict pause log is marked cancelled");
  }
}

// The NoteModifyConflict action used by receiveNoteUpload must be translated in all six locales.
{
  const locales = ["en", "zh-CN", "zh-TW", "ja", "ko", "ru"];
  for (const locale of locales) {
    const source = fs.readFileSync(path.join(root, `src/i18n/locales/${locale}.ts`), "utf8");
    assert.match(source, /"ui\.log\.action\.NoteModifyConflict"\s*:\s*"[^"]+"/, `${locale} defines ui.log.action.NoteModifyConflict`);
  }
}

// Start-of-sync cleanup keeps backups of paths still in conflict
{
  const operator = load("operator", { "./operator_note": note });
  const dir = ".obsidian/plugins/fns/conflict-notes";
  const keepStem = `${dir}/a_x_h6`; // "a/x.md" -> safeName "a_x", hashContent -> "h6"
  const files = [`${keepStem}.base.md`, `${keepStem}.remote.md`, `${dir}/old_h9.base.md`, `${dir}/old_h9.remote.md`];
  const removed = [];
  const plugin = {
    isSyncing: false, settings: {},
    app: { vault: { adapter: { exists: async () => true, list: async () => ({ files }), remove: async f => removed.push(f) } } },
    syncState: { conflictedPaths: new Set(["a/x.md"]), newConflictedPathsThisRound: new Set() },
    menuManager: { ribbonIconStatus: false }, websocket: { triggerReconnect() {} },
  };
  await operator.handleSync(plugin);
  assert.deepEqual(removed, [`${dir}/old_h9.base.md`, `${dir}/old_h9.remote.md`], "only resolved/stale backups are removed");
}
console.log("conflict upload pause tests passed");
