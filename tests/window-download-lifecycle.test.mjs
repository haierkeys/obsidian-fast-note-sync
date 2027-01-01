// #359-2 regression test: windowed download sessions must stop DownloadWindow credits and send
// requestChunk(id, -1) at most once on failure/stall/cancel (never after normal completion),
// SyncChunkError must immediately fail the exact matching sessionId without killing a newer
// session for the same path, and requestChunk(-1) must be a silent no-op when disconnected.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function createLoader() {
  const cache = new Map();
  const noop = () => {};
  const load = (relPath) => {
    const abs = path.resolve(root, relPath);
    if (cache.has(abs)) return cache.get(abs);
    const mod = { exports: {} };
    cache.set(abs, mod.exports);
    const code = ts.transpileModule(fs.readFileSync(abs, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const req = (id) => {
      if (id.endsWith("i18n/lang")) return { $: key => key };
      if (id === "obsidian") {
        return { Platform: { isMobile: false }, TFile: class {}, TAbstractFile: class {}, normalizePath: (p) => p };
      }
      if (id.endsWith("utils/helpers")) {
        return {
          dump: noop,
          dumpError: noop,
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          notifySyncFailureOnce: noop,
          showSyncNotice: noop,
          hashContent: (s) => `h:${s}`,
          hashArrayBuffer: async () => "h:buf",
          hashFileAsync: async () => "h:file",
          isPathExcluded: () => false,
          getSafeCtime: () => 1,
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => "",
          checkAndNotifyCaseConflict: () => false,
          sleep: async () => {},
        };
      }
      if (id.endsWith("sync_log_manager")) {
        return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
      }
      if (id.endsWith("http_api_service")) return { HttpApiService: class {} };
      if (id.endsWith("file_cloud_preview")) return { FileCloudPreview: { isRestrictedType: () => false } };
      if (id.endsWith("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
      if (id.endsWith("remote_delete_guard")) return { decideRemoteDeleteAction: async () => "delete" };
      if (id.endsWith("websocket_action")) return { ClientReceiveAuth: "Authorization", ClientReceiveInfo: "ClientInfo" };
      if (id.endsWith("websocket_types")) return { isStructuredMessageData: (d) => Boolean(d && typeof d === "object") };
      if (id.endsWith("operator")) return { receiveOperators: new Map() };
      if (id.endsWith("protobuf_mapper")) return { enSendDTOToProtobuf: () => new Uint8Array(), deReceivePacket: () => ({}) };
      if (id.endsWith("operator_note")) return { cleanupNoteUploadGuards: noop };
      if (id.endsWith("operator_config")) return { cleanupConfigUploadSnapshots: noop };
      if (id.endsWith("websocket_client")) return { WebSocketClient: class {} };
      if (id.endsWith("websocket_error_handler")) return { handleWebSocketErrorResponse: noop, formatAuthorizationError: () => "" };
      if (id.endsWith("websocket_message_filter")) return { WebSocketMessageFilter: class {} };
      if (id.endsWith("websocket_handshake")) return { WebSocketHandshakeCoordinator: class {} };
      if (id.startsWith(".")) {
        const resolved = path.resolve(path.dirname(abs), id);
        const withTs = fs.existsSync(`${resolved}.ts`) ? `${resolved}.ts` : resolved;
        return load(path.relative(root, withTs));
      }
      return {};
    };
    vm.runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      console,
      Uint8Array,
      ArrayBuffer,
      DataView,
      TextDecoder,
      TextEncoder,
      Blob,
      performance,
      window: { setTimeout, clearTimeout },
      require: req,
    });
    cache.set(abs, mod.exports);
    return mod.exports;
  };
  return load;
}

const load = createLoader();
const { FileDownloadStorage } = load("src/lib/sync/file/file_download_storage.ts");
const { handleFileChunkDownload, receiveSyncChunkError } = load("src/lib/sync/operator_file.ts");
const { WebSocketManager } = load("src/lib/sync/websocket_manager.ts");

function makePlugin() {
  const requests = [];
  const released = [];
  const completed = [];
  const plugin = {
    settings: { syncEnabled: true, vault: "v" },
    fileDownloadSessions: new Map(),
    fileSyncTasks: { failed: 0 },
    downloadedChunksCount: 0,
    recordSyncCompleted: (type, page) => completed.push([type, page]),
    concurrencyLimiter: { releaseSlot: (key) => released.push(key) },
    websocket: {
      requestChunk: (sessionId, index) => {
        requests.push([sessionId, index]);
        return true;
      },
    },
    app: {
      vault: {
        adapter: {
          exists: async () => false,
          rmdir: async () => {},
          mkdir: async () => {},
          writeBinary: async () => {},
        },
      },
    },
  };
  return { plugin, requests, released, completed };
}

function makeCredits() {
  let stopped = 0;
  return {
    get stopped() { return stopped; },
    stop() { stopped++; },
    resolve() { throw new Error("Unexpected chunk 9"); },
    committed() {},
  };
}

function makeChunkPacket(sessionId, chunkIndex, payloadBytes = [1, 2, 3, 4]) {
  const sid = new TextEncoder().encode(sessionId.padEnd(36, "0").slice(0, 36));
  const buf = new ArrayBuffer(40 + payloadBytes.length);
  const u8 = new Uint8Array(buf);
  u8.set(sid, 0);
  new DataView(buf).setUint32(36, chunkIndex, false);
  u8.set(payloadBytes, 40);
  return buf;
}

(async () => {
  // 1. failSession stops credits and sends -1 AT MOST ONCE (even across failSession -> cleanupSession)
  {
    const storage = new FileDownloadStorage();
    const { plugin, requests, released, completed } = makePlugin();
    const credits = makeCredits();
    const session = {
      path: "video.mp4",
      sessionId: "sess-fail-00000000000000000000000001",
      totalChunks: 4,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      pageIndex: 2,
      initialSlotKey: "download_video.mp4",
      windowed: true,
      credits,
    };
    plugin.fileDownloadSessions.set(session.sessionId, session);

    await storage.failSession(plugin, session, "write error", () => {});
    assert.ok(credits.stopped >= 1, "credits must be stopped on failSession");
    assert.deepEqual(requests, [[session.sessionId, -1]], "must send -1 cancel exactly once");
    assert.deepEqual(released, ["download_video.mp4"]);
    assert.deepEqual(completed, [["file", 2]]);
    assert.equal(plugin.fileSyncTasks.failed, 1);
  }

  // 2. sweepStalledSessions stops credits and sends -1 EXACTLY ONCE
  {
    const storage = new FileDownloadStorage();
    const { plugin, requests, released } = makePlugin();
    const credits = makeCredits();
    const session = {
      path: "stall.bin",
      sessionId: "sess-stall-0000000000000000000000002",
      totalChunks: 4,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      pageIndex: 3,
      initialSlotKey: "download_stall.bin",
      lastActivityAt: 1000,
      windowed: true,
      credits,
    };
    plugin.fileDownloadSessions.set(session.sessionId, session);

    const swept = await storage.sweepStalledSessions(plugin, () => {}, 5000, 20000);
    assert.equal(swept, 1);
    assert.ok(credits.stopped >= 1);
    assert.deepEqual(requests, [[session.sessionId, -1]], "stalled sweep must send -1 cancel exactly once");
    assert.deepEqual(released, ["download_stall.bin"]);
  }

  // 3. cancelAllSessions stops credits and sends -1 EXACTLY ONCE
  {
    const storage = new FileDownloadStorage();
    const { plugin, requests } = makePlugin();
    const credits = makeCredits();
    const session = {
      path: "cancel.bin",
      sessionId: "sess-cancel-000000000000000000000003",
      totalChunks: 4,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      windowed: true,
      credits,
    };
    plugin.fileDownloadSessions.set(session.sessionId, session);

    storage.cancelAllSessions(plugin);
    assert.equal(credits.stopped, 1);
    assert.deepEqual(requests, [[session.sessionId, -1]]);
    assert.equal(plugin.fileDownloadSessions.size, 0);
  }

  // 4. Normal completion (isCompleting=true) stops credits and NEVER sends -1
  {
    const storage = new FileDownloadStorage();
    const { plugin, requests } = makePlugin();
    const credits = makeCredits();
    const session = {
      path: "done.bin",
      sessionId: "sess-done-00000000000000000000000004",
      totalChunks: 4,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      windowed: true,
      isCompleting: true,
      credits,
    };
    plugin.fileDownloadSessions.set(session.sessionId, session);

    await storage.cleanupSession(plugin, session, () => {}, false);
    assert.equal(credits.stopped, 1);
    assert.deepEqual(requests, [], "must never send -1 after normal chunk completion");
  }

  // 5. handleFileChunkDownload error path (credits.resolve throws) stops credits, sends -1 once, releases slot
  {
    const { plugin, requests, released, completed } = makePlugin();
    const credits = makeCredits();
    const sid = "sess-chunk-err-000000000000000000005";
    const session = {
      path: "bad.bin",
      sessionId: sid,
      totalChunks: 10,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      pageIndex: 4,
      initialSlotKey: "download_bad.bin",
      windowed: true,
      credits,
    };
    plugin.fileDownloadSessions.set(sid, session);

    await handleFileChunkDownload(makeChunkPacket(sid, 9), plugin);
    assert.ok(credits.stopped >= 1);
    assert.deepEqual(requests, [[sid, -1]], "chunk error must cancel server window once");
    assert.deepEqual(released, ["download_bad.bin"]);
    assert.deepEqual(completed, [["file", 4]]);
    assert.equal(plugin.fileDownloadSessions.has(sid), false);
  }

  // 6. SyncChunkError fails exact sessionId immediately without killing a newer session for the same path
  {
    const { plugin, requests, released, completed } = makePlugin();
    const oldCredits = makeCredits();
    const newCredits = makeCredits();
    const oldId = "sess-old-000000000000000000000000006";
    const newId = "sess-new-000000000000000000000000007";
    const newSession = {
      path: "video.mp4",
      sessionId: newId,
      totalChunks: 8,
      size: 16 * 1024 * 1024,
      ctime: 1,
      mtime: 1,
      lastTime: 1,
      pageIndex: 5,
      initialSlotKey: "download_video.mp4",
      windowed: true,
      credits: newCredits,
    };
    plugin.fileDownloadSessions.set(newId, newSession);

    // Stale error for oldId must NOT touch newSession for the same path!
    await receiveSyncChunkError({ session: oldId }, plugin);
    assert.equal(newCredits.stopped, 0, "stale SyncChunkError must not stop newer session");
    assert.equal(plugin.fileDownloadSessions.get(newId), newSession);
    assert.deepEqual(released, []);
    assert.equal(plugin.fileSyncTasks.failed, 0);

    // Matching SyncChunkError for newId immediately fails, stops credits, releases slot, and does NOT echo -1
    await receiveSyncChunkError({ session: newId }, plugin);
    assert.ok(newCredits.stopped >= 1);
    assert.equal(plugin.fileDownloadSessions.has(newId), false);
    assert.deepEqual(released, ["download_video.mp4"]);
    assert.deepEqual(completed, [["file", 5]]);
    assert.equal(plugin.fileSyncTasks.failed, 1);
    assert.deepEqual(requests, [], "SyncChunkError must not echo redundant -1 back to server");
    assert.equal(oldCredits.stopped, 0);
  }

  // 7. WebSocketManager.requestChunk(id, -1) is a silent no-op when disconnected / unauthenticated / throwing
  {
    const mgr = Object.create(WebSocketManager.prototype);
    let sendCalls = 0;
    mgr.plugin = { settings: { vault: "v" } };
    mgr.client = {
      isAuth: true,
      isConnected: () => false,
      Send: () => { sendCalls++; },
    };
    assert.equal(mgr.requestChunk("sess-1", -1), false);
    assert.equal(sendCalls, 0, "must not send when disconnected");

    mgr.client.isConnected = () => true;
    mgr.client.isAuth = false;
    assert.equal(mgr.requestChunk("sess-1", -1), false);
    assert.equal(sendCalls, 0, "must not send when unauthenticated");

    mgr.client.isAuth = true;
    mgr.client.Send = () => { throw new Error("socket closed"); };
    assert.equal(mgr.requestChunk("sess-1", -1), false, "must swallow send error cleanly");
  }

  console.log("window download lifecycle tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });
