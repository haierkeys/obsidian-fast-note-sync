import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { proto } from "../src/pb/v1/sync.js";

function load(file, requires = {}) {
  const code = ts.transpileModule(readFileSync("src/" + file + ".ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("module", "exports", "require", "window", code)(mod, mod.exports, key => requires[key] ?? {}, globalThis);
  return mod.exports;
}
const { hashContent, hashArrayBuffer } = load("lib/utils/hash_utils");
const { CommitSession, negotiateCommits } = load("lib/sync/commit_session", {
  "../utils/helpers": { hashContent, hashArrayBuffer, generateUUID: () => crypto.randomUUID() },
  "./offline_tombstone_guard": { isOfflineTombstoneGuardDue: () => false },
});
const { enSendDTOToProtobuf, deReceivePacket } = load("pb/protobuf_mapper", { "./v1/sync": { proto } });
const rev = "sha256:" + "a".repeat(64);
const cap = { protocolVersion: 3, clientOpId: true, resourceHeads: true, commitProtocol: {
  enabled: true, version: 1, note: true, resource: true,
} };

function fixture(respond) {
  let session;
  const calls = [], events = [], dispatched = [], saved = new Map(), outboxEvents = [];
  const hashManager = { getPathHash: path => saved.get(path) ?? null, setBaselineHash: (path, hash) => saved.set(path, hash),
    isReady: () => true, removeFileHash: key => saved.delete(key) };
  const plugin = {
    websocket: { isAuth: true, emit: (...args) => events.push(args) },
    settings: { api: "local", vault: "v", syncEnabled: true, configSyncEnabled: true, offlineDeleteSyncEnabled: true },
    fileHashManager: hashManager, configHashManager: hashManager, folderSnapshotManager: { getMtime: () => null },
    app: { vault: { adapter: { read: async () => "abc", exists: async () => false } } },
    syncState: { activeSyncContext: "c", conflictedPaths: new Set() },
    pendingNoteModifies: new Map(), pendingConfigModifies: new Map(), localStorageManager: { syncPathPrefix: "virtual/" },
    syncOutbox: {
      ackEdit: (path, hash) => outboxEvents.push(["ackEdit", path, hash]),
      ackDelete: path => outboxEvents.push(["ackDelete", path]),
      folderCreated: path => outboxEvents.push(["folderCreated", path]),
    },
  };
  session = new CommitSession(plugin, negotiateCommits(cap), async (action, body, cancel, sent) => {
    if (cancel()) return true;
    calls.push([action, body]);
    sent();
    const ok = { status: true, code: 1, vault: body.vault, context: body.context, data: {
      clientOpId: body.clientOpId, path: body.path, revision: action.endsWith("Delete") ? "deleted:12" : rev,
    } };
    const response = respond?.(action, body, ok, session) ?? ok;
    if (response) session.receive(action + "Ack", response);
  });
  const send = (action, data) => session.send(action, { path: "a", vault: "v", ...data }, undefined,
    (...args) => dispatched.push(args));
  const prepare = (notes = [], delNotes = [], configs = []) => session.prepare(
    { notes, delNotes, context: "c" }, { files: [], delFiles: [] }, { configs, delConfigs: [] }, { folders: [], delFolders: [] });
  return { plugin, saved, session, send, calls, dispatched, events, outboxEvents, prepare };
}
const heads = (body, ok, overrides = {}) => ({ ...ok, data: { kind: body.kind, items: body.paths.map(path => ({
  path, exists: true, deleted: false, revision: rev, contentHash: "old", ...overrides,
})) } });

test("v2 stays legacy and incomplete required capabilities fail closed", () => {
  assert.deepEqual(negotiateCommits({}), { note: false, resource: false, blocked: false });
  assert.equal(negotiateCommits({ ...cap, protocolVersion: 2 }).note, false);
  assert.equal(negotiateCommits({ ...cap, resourceHeads: false, commitProtocol: { ...cap.commitProtocol, requireNoteCommit: true } }).blocked, true);
});

test("conditional setting writes use byte baseline, text wire hash, and scoped operation receipts", async () => {
  const f = fixture((action, data, ok, session) => {
    if (action === "ResourceHeads") return heads(data, ok, { byteHash: "disk" });
    session.receive(action + "Ack", { ...ok, vault: "wrong" });
    session.receive(action + "Ack", { ...ok, data: { ...ok.data, clientOpId: "late" } });
    session.receive(action + "Ack", { ...ok, data: { ...ok.data, path: "other" } });
    return ok;
  });
  f.saved.set("a", "disk");
  await f.send("SettingModify", { content: "中文🙂", contentHash: "bytes", clientOpId: "set-1" });
  const [action, data] = f.calls[1];
  assert.equal(action, "SettingCommit");
  assert.equal(data.contentHash, hashContent("中文🙂"));
  assert.equal(data.baseHash, rev);
  assert.equal(f.dispatched[0][0], "SettingModifyAck");
  assert.equal(f.dispatched[0][1].data.clientOpId, "set-1");
  assert.equal(f.dispatched[0][1].vault, "v");
});

test("explicit reviewed revision bypasses hydration, conflicts keep local baseline and expose the server snapshot", async () => {
  const f = fixture((action, data, ok) => ({ ...ok, status: false, code: 530, details: "REVISION_CHANGED",
    data: { ...ok.data, conflict: { path: "a", revision: rev, content: "changed" } } }));
  await f.send("SettingModify", { baseHash: rev, clientOpId: "op", content: "draft" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1].baseHash, rev);
  assert.equal(f.events[0][0], "SettingCommitConflict");
  assert.equal(f.events[0][1].conflict.content, "changed");
  assert.equal(f.saved.size, 0);
  assert.equal(f.dispatched[0][1].code, 530);
});

test("unseen remote content or tombstone never authorizes a write; matching delete bases and rename targets are scoped", async () => {
  const f = fixture((action, data, ok) => action === "ResourceHeads" ? heads(data, ok) : ok);
  f.saved.set("a", "different");
  await f.send("NoteModify", { clientOpId: "op", content: "abc", contentHash: hashContent("abc") });
  assert.equal(f.calls[1][1].baseHash, "absent");
  await f.send("NoteDelete", {});
  assert.notEqual(f.calls[3][1].baseHash, rev);
  f.saved.set("old", "old");
  await f.send("NoteRename", { oldPath: "old", path: "a" });
  assert.equal(f.calls[5][1].baseHash, rev);
  assert.equal(f.calls[5][1].targetBaseHash, "deleted:12");
  const tomb = fixture((action, data, ok) => action === "ResourceHeads" ?
    heads(data, ok, { exists: false, deleted: true, revision: "deleted:99" }) : ok);
  await tomb.send("FolderModify", {});
  assert.equal(tomb.calls[1][1].baseHash, "absent");
});

test("v3 preflight protects dirty notes and conditionally deletes missing paths before pull", async () => {
  const f = fixture((action, data, ok) => action === "ResourceHeads" ? heads(data, ok) : ok);
  f.saved.set("a.md", "old");
  f.saved.set("b.md", "old");
  await f.prepare([{ path: "a.md", contentHash: hashContent("abc"), mtime: 1, ctime: 1, size: 3 }], [{ path: "b.md" }]);
  assert.deepEqual(f.calls.map(([a]) => a), ["ResourceHeads", "NoteCommit", "ResourceHeads", "NoteCommitDelete"]);
  assert.equal(f.saved.get("a.md"), hashContent("abc"));
  assert.equal(f.saved.has("b.md"), false);
  assert.deepEqual(f.outboxEvents, [["ackEdit", "a.md", hashContent("abc")], ["ackDelete", "b.md"]]);
  f.plugin.app.vault.adapter.exists = async () => true;
  await assert.rejects(f.prepare([], [{ path: "b.md" }]), /recreated/);
  assert.equal(f.calls.at(-1)[0], "ResourceHeads");
});

test("read-only manifest never initiates writes and disconnect releases pending hydration", async () => {
  const f = fixture(() => false);
  f.plugin.settings.readonlySyncEnabled = true;
  await f.prepare([{ path: "a.md", contentHash: "local" }], [{ path: "b.md" }]);
  assert.equal(f.calls.length, 0);
  f.plugin.settings.readonlySyncEnabled = false;
  const pending = f.send("SettingModify", { content: "abc" });
  await new Promise(r => setImmediate(r));
  f.session.close();
  await pending;
  assert.deepEqual(f.calls.map(x => x[0]), ["ResourceHeads"]);
  assert.equal(f.dispatched.length, 0);
});

test("file commits bind the full manifest to the exact announced bytes", async () => {
  const bytes = new TextEncoder().encode("abc").buffer;
  const f = fixture();
  f.plugin.app.vault.adapter.readBinary = async () => bytes;
  await f.send("FileUploadCheck", { size: 3, contentHash: await hashArrayBuffer(bytes), baseHash: "absent" });
  assert.equal(f.calls[0][0], "FileCommit");
  assert.equal(f.calls[0][1].content, "3:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(f.dispatched[0][0], "FileUploadAck");
  await f.send("FileUploadCheck", { size: 2, contentHash: "stale", baseHash: rev });
  assert.equal(f.calls.length, 1);
  assert.equal(f.dispatched[1][1].status, false);
});

test("Protobuf transport preserves reviewed revision and structured conflict data", () => {
  const value = { path: "b", oldPath: "a", baseHash: rev, clientOpId: "n1", targetBaseHash: "deleted:91" };
  const encoded = enSendDTOToProtobuf("NoteCommitRename", value);
  const decoded = proto.v1.StructureCommitRequest.decode(proto.v1.WSMessage.decode(encoded).data);
  for (const [k,v] of Object.entries(value)) assert.equal(decoded[k], v);
  const response = (status, data) => deReceivePacket(proto.v1.WSMessage.encode({
    type: "SettingCommitAck", data: proto.v1.WSResponse.encode({ status, code: status ? 1 : 530, data }).finish(),
  }).finish());
  const ack = response(true, proto.v1.SettingModifyAckMessage.encode(value).finish());
  assert.equal(ack.data.clientOpId, "n1");
  assert.deepEqual(response(false, new TextEncoder().encode(JSON.stringify(value))).data, value);
});

test("duplicate head responses and a stale request do not authorize a conditional write", async () => {
  const f = fixture((action, data, ok) => {
    const reply = heads(data, ok);
    reply.data.items.push(reply.data.items[0]);
    return reply;
  });
  await f.send("SettingModify", { content: "stale" });
  assert.equal(f.calls.length, 1);
  assert.match(f.dispatched[0][1].message, /Invalid resource/);
  const other = fixture((action, data, ok) => heads(data, ok));
  await other.session.send("SettingModify", { vault: "v", path: "a", content: "stale" },
    undefined, (...args) => other.dispatched.push(args), () => true);
  assert.deepEqual(other.calls.map(x => x[0]), ["ResourceHeads"]);
  assert.equal(other.dispatched[0][1].status, false);
});

test("a tombstone retaining an old content hash does not confirm an offline edit", async () => {
  const f = fixture((action, data, ok) => action === "ResourceHeads"
    ? heads(data, ok, { exists: false, deleted: true, revision: "deleted:1", contentHash: hashContent("abc") })
    : { ...ok, status: false, code: 441 });
  await assert.rejects(f.prepare([{ path: "a.md", contentHash: hashContent("abc"), size: 3 }]));
  assert.equal(f.saved.size, 0);
  assert.equal(f.calls[1][1].baseHash, "absent");
});

test("pending settings conflicts block offline writes and preserve their baseline", async () => {
  const f = fixture((action, data, ok) => heads(data, ok));
  f.plugin.websocket.isConfigConflict = path => path === "settings.json";
  f.saved.set("settings.json", "old");
  await f.prepare([], [], [{ path: "settings.json", contentHash: "changed" }]);
  assert.equal(f.saved.get("settings.json"), "old");
  assert.deepEqual(f.calls.map(c => c[0]), ["ResourceHeads"]);
});

test("live nested folder deletes wait for descendant deletes and commit strictly bottom-up", async () => {
  const serverNotes = new Set(["docs/ch1/edit.md"]);
  const serverFiles = new Set(["docs/ch1/edit.assets/1.png"]);
  const serverFolders = new Set(["docs", "docs/ch1", "docs/ch1/edit.assets"]);
  const deleteOrder = [];
  const f = fixture((action, data, ok) => {
    if (action === "ResourceHeads") return heads(data, ok);
    if (action === "NoteCommitDelete") {
      serverNotes.delete(data.path);
      deleteOrder.push(`${action}:${data.path}`);
      return ok;
    }
    if (action === "FileCommitDelete") {
      serverFiles.delete(data.path);
      deleteOrder.push(`${action}:${data.path}`);
      return ok;
    }
    if (action === "FolderCommitDelete") {
      const prefix = data.path + "/";
      const nonEmpty =
        Array.from(serverNotes).some(p => p.startsWith(prefix)) ||
        Array.from(serverFiles).some(p => p.startsWith(prefix)) ||
        Array.from(serverFolders).some(p => p.startsWith(prefix));
      if (nonEmpty) {
        return { ...ok, status: false, code: 441, details: "REVISION_CHANGED", data: { ...ok.data, conflict: { cause: "folder_not_empty", path: data.path } } };
      }
      serverFolders.delete(data.path);
      deleteOrder.push(`${action}:${data.path}`);
      return ok;
    }
    return ok;
  });
  f.saved.set("docs/ch1/edit.md", "old");
  f.saved.set("docs/ch1/edit.assets/1.png", "old");

  // Fire parent-first concurrently (worst-case burst order)
  await Promise.all([
    f.send("FolderDelete", { path: "docs" }),
    f.send("FolderDelete", { path: "docs/ch1" }),
    f.send("FolderDelete", { path: "docs/ch1/edit.assets" }),
    f.send("FileDelete", { path: "docs/ch1/edit.assets/1.png" }),
    f.send("NoteDelete", { path: "docs/ch1/edit.md" }),
  ]);

  assert.equal(serverNotes.size, 0);
  assert.equal(serverFiles.size, 0);
  assert.equal(serverFolders.size, 0);
  assert.equal(f.events.length, 0, "zero conflict events on clean nested folder delete");
  assert.ok(deleteOrder.indexOf("FileCommitDelete:docs/ch1/edit.assets/1.png") < deleteOrder.indexOf("FolderCommitDelete:docs/ch1/edit.assets"));
  assert.ok(deleteOrder.indexOf("FolderCommitDelete:docs/ch1/edit.assets") < deleteOrder.indexOf("FolderCommitDelete:docs/ch1"));
  assert.ok(deleteOrder.indexOf("NoteCommitDelete:docs/ch1/edit.md") < deleteOrder.indexOf("FolderCommitDelete:docs/ch1"));
  assert.ok(deleteOrder.indexOf("FolderCommitDelete:docs/ch1") < deleteOrder.indexOf("FolderCommitDelete:docs"));
});

test("transient folder_not_empty retries silently after recent descendant delete while standalone non-empty fails immediately", async () => {
  let folderAttempts = 0;
  const f = fixture((action, data, ok) => {
    if (action === "ResourceHeads") return heads(data, ok);
    if (action === "FolderCommitDelete" && data.path === "book/a.assets") {
      folderAttempts++;
      if (folderAttempts === 1) {
        return { ...ok, status: false, code: 441, details: "REVISION_CHANGED", data: { ...ok.data, conflict: { cause: "folder_not_empty", path: data.path } } };
      }
      return ok;
    }
    if (action === "FolderCommitDelete" && data.path === "standalone") {
      return { ...ok, status: false, code: 441, details: "REVISION_CHANGED", data: { ...ok.data, conflict: { cause: "folder_not_empty", path: data.path } } };
    }
    return ok;
  });
  f.saved.set("book/a.assets/pic.png", "old");
  await f.send("FileDelete", { path: "book/a.assets/pic.png" });
  await f.send("FolderDelete", { path: "book/a.assets" });
  assert.equal(folderAttempts, 2, "transient folder_not_empty heals silently on retry");
  assert.equal(f.events.length, 0, "silent retry emits no conflict event");
  assert.equal(f.dispatched.at(-1)[1].status, true);

  // Standalone folder with no local descendant deletes must fail immediately without retrying
  await f.send("FolderDelete", { path: "standalone" });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0][0], "FolderCommitConflict");
  assert.equal(f.dispatched.at(-1)[1].code, 441);
});

function moving(respond) {
  const f = fixture(respond);
  const file = { path: "b.md", stat: { mtime: 2, size: 3 } };
  const vault = f.plugin.app.vault;
  vault.getAbstractFileByPath = vault.getFileByPath = path => path === file.path ? file : null;
  vault.read = async () => "abc";
  f.plugin.pendingNoteRenames = new Map([["b.md", { oldPath: "a.md", contentHash: "stale" }]]);
  f.move = () => f.send("NoteRename", { oldPath: "a.md", path: "b.md" });
  return f;
}

const rejected = (ok, conflict, code = 441) => ({ ...ok, status: false, code, data: { ...ok.data, conflict } });

test("move waits for create, retries matching source and deleted target, leaves only the new path", async () => {
  const cloud = new Map();
  const f = moving((action, data, ok) => {
    if (action === "NoteCommit") {
      cloud.set(data.path, data.content);
      // Another device re-saved identical bytes before the move reached the server.
      return { ...ok, data: { ...ok.data, revision: "sha256:" + "b".repeat(64) } };
    }
    if (action === "ResourceHeads") {
      assert.equal(cloud.get("a.md"), "abc");
      return heads(data, ok, { contentHash: hashContent("abc") });
    }
    if (action === "NoteCommitRename") {
      if (data.targetBaseHash !== "deleted:9") return rejected(ok, {
        cause: "target_exists", path: data.path, deleted: true, revision: "deleted:9",
      });
      if (data.baseHash !== rev) return rejected(ok, {
        cause: "modified", path: data.oldPath, revision: rev, content: cloud.get(data.oldPath),
      });
      cloud.set(data.path, cloud.get(data.oldPath));
      cloud.delete(data.oldPath);
    }
    return ok;
  });
  const create = f.send("NoteModify", { path: "a.md", clientOpId: "create", baseHash: "absent", content: "abc", contentHash: hashContent("abc") });
  const move = f.move();
  assert.ok(f.session.hasPendingRename("a.md") && f.session.hasPendingRename("b.md"));
  await Promise.all([create, move]);
  assert.deepEqual([...cloud], [["b.md", "abc"]]);
  assert.equal(f.session.hasPendingRename("a.md"), true, "suppress late replay for the remainder of this scan");
  f.plugin.syncState.activeSyncContext = "next";
  assert.equal(f.session.hasPendingRename("a.md"), false);
  assert.equal(f.plugin.pendingNoteRenames.get("b.md").contentHash, hashContent("abc"));
  const attempts = f.calls.filter(([a]) => a === "NoteCommitRename");
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts.map(([, d]) => d.clientOpId)).size, 3);
  assert.equal(f.events.length, 0);
  assert.equal(f.dispatched.at(-1)[0], "NoteRenameAck");
});

test("other device edits, live destinations and incomplete snapshots surface as conflicts", async () => {
  for (const conflict of [
    { cause: "modified", path: "a.md", revision: rev, content: "other" },
    { cause: "modified", path: "a.md", revision: rev, content: "abc", contentOmitted: true },
    { cause: "target_exists", path: "b.md", revision: rev, deleted: false },
    { cause: "target_exists", path: "wrong.md", revision: "deleted:1", deleted: true },
  ]) {
    const f = moving((action, data, ok) => action === "ResourceHeads" ? heads(data, ok) : rejected(ok, conflict));
    await f.move();
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.events.map(([name]) => name), ["NoteCommitConflict"]);
    assert.equal(f.dispatched[0][1].status, false);
  }
});

test("resource renames retry 530 tombstones at most twice, never after a local recreation", async () => {
  for (const kind of ["File", "Folder"]) {
    for (const recreated of [false, true]) {
      let attempt = 0;
      const f = moving((action, data, ok) => action === "ResourceHeads" ? heads(data, ok) :
        rejected(ok, { path: "b.md", cause: "target_exists", deleted: true, revision: "deleted:" + ++attempt }, 530));
      if (recreated) f.plugin.app.vault.getAbstractFileByPath = () => ({});
      await f.send(kind + "Rename", { oldPath: "a.md", path: "b.md" });
      assert.equal(attempt, recreated ? 1 : 3);
      assert.equal(f.events.length, 1);
    }
  }
});

test("move before initial upload uses normal upload only for a truly absent source", async () => {
  for (const kind of ["Note", "File"]) {
    for (const deleted of [false, true]) {
      const f = moving((action, data, ok) => action === "ResourceHeads"
        ? heads(data, ok, { exists: false, deleted, revision: deleted ? "deleted:3" : "absent" })
        : rejected(ok, { cause: "not_found" }));
      let uploads = 0;
      await f.session.send(kind + "Rename", { vault: "v", oldPath: "a.md", path: "b.md" },
        undefined, () => {}, undefined, async () => { uploads++; });
      assert.equal(uploads, deleted ? 0 : 1);
      assert.equal(f.calls.length, deleted ? 2 : 1);
    }
  }
});

test("a move reserves its destination while its source is busy, including after an error", async () => {
  const { LockManager } = load("lib/sync/lock_manager");
  const locks = new LockManager();
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const edit = locks.withLock("a", () => gate);
  const move = locks.withLock(["a", "b"], () => { order.push("move"); throw Error("failed"); });
  const write = locks.withLock("b", () => order.push("write"));
  const reverse = locks.withLock(["b", "a"], () => order.push("reverse"));
  await locks.withLock("other", () => order.push("other"));
  assert.deepEqual(order, ["other"]);
  release();
  await Promise.all([edit, assert.rejects(move, /failed/), write, reverse]);
  assert.deepEqual(order, ["other", "move", "write", "reverse"]);
});

test("a queued edit, two moves and a final edit chain only their own accepted revisions", async () => {
  const revisions = ["a", "b", "c", "d"].map(letter => "sha256:" + letter.repeat(64));
  let index = 0;
  const f = moving((_action, _data, ok) => ({ ...ok, data: { ...ok.data, revision: revisions[index++] } }));
  f.plugin.pendingNoteRenames.set("c.md", { oldPath: "b.md", contentHash: "stale", mtime: 42, size: 10 });
  await Promise.all([
    f.send("NoteModify", { path: "a.md", clientOpId: "edit", baseHash: "absent", content: "abc", contentHash: hashContent("abc") }),
    f.move(),
    f.send("NoteRename", { oldPath: "b.md", path: "c.md" }),
    f.send("NoteModify", { path: "c.md", clientOpId: "final", content: "abcd", contentHash: hashContent("abcd") }),
  ]);
  assert.deepEqual(f.calls.map(([name, data]) => [name, data.path, data.baseHash]), [
    ["NoteCommit", "a.md", "absent"], ["NoteCommitRename", "b.md", revisions[0]],
    ["NoteCommitRename", "c.md", revisions[1]], ["NoteCommit", "c.md", revisions[2]],
  ]);
  assert.deepEqual(f.plugin.pendingNoteRenames.get("c.md"), { oldPath: "b.md", contentHash: hashContent("abc"), mtime: 0, size: 0 });
  assert.ok(f.dispatched.every(([, frame]) => frame.status));
});

test("a statless source permits a retry only when the adapter confirms absence", async () => {
  for (const state of ["absent", "recreated", "unknown"]) {
    const f = moving((action, data, ok) => action === "ResourceHeads" ? heads(data, ok) :
      data.targetBaseHash === "absent" ? rejected(ok, {
        cause: "target_exists", path: "b.md", deleted: true, revision: "deleted:9",
      }) : ok);
    f.saved.set("a.md", "old");
    const vault = f.plugin.app.vault;
    const stale = { stat: null };
    vault.getAbstractFileByPath = path => path === "a.md" ? stale : vault.getFileByPath(path);
    vault.adapter.exists = async () => {
      if (state === "unknown") throw Error("disk unavailable");
      return state === "recreated";
    };
    await f.move();
    assert.equal(f.calls.length, state === "absent" ? 3 : 2);
    assert.equal(f.dispatched[0][1].status, state === "absent");
    assert.equal(f.plugin.pendingNoteRenames.get("b.md").contentHash, "old");
  }
});

test("an intervening remote edit still conflicts after a locally acknowledged edit", async () => {
  const f = moving((action, data, ok) => action === "NoteCommit" ? ok :
    rejected(ok, { cause: "modified", path: "a.md", revision: "sha256:" + "e".repeat(64), content: "remote" }));
  await Promise.all([
    f.send("NoteModify", { path: "a.md", clientOpId: "edit", baseHash: "absent", content: "abc", contentHash: hashContent("abc") }),
    f.move(),
  ]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1][1].baseHash, rev);
  assert.deepEqual(f.events.map(([name]) => name), ["NoteCommitConflict"]);
  assert.equal(f.dispatched.at(-1)[1].status, false);
});

test("config verification requests setting heads without issuing a write", async () => {
  const f = fixture((action, data, ok) => {
    assert.equal(action, "ResourceHeads");
    assert.equal(data.kind, "setting");
    return heads(data, ok, { lastTime: 5, mtime: 3 });
  });
  const path = ".obsidian/app.json";
  const head = (await f.session.resourceHeads("setting", [path])).get(path);
  assert.equal(head.lastTime, 5);
  assert.equal(head.mtime, 3);
  assert.equal(head.revision, rev);
  assert.equal(f.calls.length, 1);
});
