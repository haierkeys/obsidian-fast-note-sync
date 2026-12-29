import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load_ts.mjs";

const bytes = text => new TextEncoder().encode(text).buffer;
const digest = text => createHash("sha256").update(text).digest("hex");
const revision = text => "sha256:" + digest("rev:" + text);
class TFile {
  constructor(vault, path, text) {
    this.vault = vault;
    this.path = path;
    this.name = path.split("/").at(-1);
    this.extension = path.split(".").at(-1);
    this.stat = { mtime: 1, size: bytes(text).byteLength };
    this.text = text;
  }
}
class TFolder {}
const { MirrorReview, planMirror, parseMirrorItems, canMirrorFile } = loadTsModule("src/lib/sync/mirror.ts", {
  globals: { crypto: webcrypto, atob, btoa },
  mocks: {
    obsidian: { TFile, TFolder, normalizePath: x => x.replace(/^\/+/, "") },
    "./operator_file": { hasPendingDownloadCommit: (p, key) => p.interrupted.has(key) },
    "../storage/file_cloud_preview": { FileCloudPreview: { isRestrictedType: () => true } },
    "../utils/helpers": {
      generateUUID: () => webcrypto.randomUUID(), hashContent: digest,
      hashArrayBuffer: input => digest(Buffer.from(input)),
      isFolderSyncPathExcluded: path => path.startsWith("skip/"),
      isLargeBinarySyncRisk: () => false,
      isPathInConfigSyncDirs: path => path.startsWith("config/")
    }
  }
});

function item(path, text = "", kind = "note") {
  return { path, kind, digest: digest(text), size: bytes(text).byteLength, mtime: 1, revision: revision(text) };
}
const inventory = (...list) => new Map(list.map(x => [x.path, x]));
function fixture(direction, local = {}, remote = {}, target) {
  const files = new Map(), backups = new Map(), sent = [], hashes = new Map();
  const vault = {
    configDir: ".obsidian",
    getAbstractFileByPath: path => files.get(path),
    getFileByPath: path => files.get(path),
    getAllLoadedFiles: () => [...files.values()],
    readBinary: file => bytes(file.text),
    modifyBinary: (file, body) => vault.createBinary(file.path, body),
    createBinary: (path, body) => files.set(path, new TFile(vault, path, new TextDecoder().decode(body))),
    adapter: {
      exists: path => files.has(path),
      mkdir() {},
      copy: (path, target) => backups.set(target, files.get(path).text),
      readBinary: target => bytes(backups.get(target)),
      trashLocal(path) { backups.set(path, files.get(path).text); files.delete(path); }
    }
  };
  for (const [path, text] of Object.entries(local)) files.set(path, new TFile(vault, path, text));
  const plugin = {
    app: { vault },
    interrupted: new Set(), lastSyncMtime: new Map(),
    settings: { syncEnabled: true, manualSyncEnabled: true, vault: "v", apiToken: "token", api: "local" },
    syncState: {
      conflictedPaths: new Set(), pendingFileRenames: [],
      ...Object.fromEntries(["NoteRenames","UploadHashes","NoteModifies","NoteDeleteAcks","FileDeleteAcks",
        "DeleteNotePaths","DeleteFolderPaths","DeleteFilePaths"].map(key => ["pending" + key, new Set()]))
    },
    fileDownloadSessions: new Set(),
    fileHashManager: { isReady: () => true, getPathHash: path => hashes.get(path), setFileHash: (path, hash) => hashes.set(path, hash), removeFileHash: path => hashes.delete(path) },
    folderSnapshotManager: { isReady: () => true },
    websocket: {
      isAuth: true, ws: {}, isRegister: true,
      unRegister() { this.ws = null; this.isRegister = this.isAuth = false; },
      register() { this.ws = {}; this.isRegister = this.isAuth = true; }
    },
    lockManager: { withLock: (_key, run) => run() },
    api: { async mirrorRequest(kind, query = "", change) {
      if (change) {
        sent.push(change);
        if (plugin.reject) throw Error("Server refused");
        return { path: change.path, operationId: change.operationId };
      }
      const params = new URLSearchParams(query), path = params.get("path");
      if (params.has("check")) return { path, revision: plugin.revived ? revision("new") : "absent" };
      const items = Object.entries(remote)
        .filter(([name]) => (!path || name === path) && kind === (name.endsWith(".md") ? "note" : "file"))
        .map(([name, text]) => text === null
          ? { ...item(name, "", kind), revision:"deleted:1" }
          : { ...item(name, text, kind), content: btoa(plugin.corrupt ? "bad" : text) });
      return { items, count: items.length };
    } }
  };
  const review = new MirrorReview(plugin, direction, () => !plugin.closed, () => true, target);
  return { plugin, files, backups, sent, hashes, review, apply: list => review.apply(new Set(list), () => {}) };
}

test("malformed inventories and case collisions never imply deletion", () => {
  for (const reply of [{}, {items: [], count: 2}, {items: [{...item("a.md"),revision:""}],count:1}]) {
    assert.throws(() => parseMirrorItems("note", reply));
  }
  const { plugin } = fixture("push");
  assert.throws(() => planMirror(plugin, "push", inventory(item("a.md")), inventory(item("A.md"))));
  assert.throws(() => planMirror(plugin, "pull", inventory(item("Note.md")), inventory(item("note.md"))));
});
test("protected files and their ancestors survive both directions", () => {
  const { plugin } = fixture("push");
  plugin.syncState.conflictedPaths.add("conflict.md");
  plugin.interrupted.add("partial.bin");
  plugin.settings.cloudPreviewEnabled = true;
  const protectedItems = inventory(item("config/a.md"), item("skip/x.md"), item("conflict.md"), item("../a.md"),
    item("partial.bin","", "file"), item(".obsidian/config.md"), item("images", "", "folder"),
    item("images/pic.png", "abc", "file"), {...item("large.md"), size: 33554433});
  assert.equal(planMirror(plugin, "push", new Map(), protectedItems).length, 0);
  assert.equal(planMirror(plugin, "pull", protectedItems, new Map()).length, 0);
});
test("push sends reviewed bytes before deletion and checks the returned operation", async () => {
  const f = fixture("push", {"a.md":"中文👋"}, {"z.md":"old"});
  const list = await f.review.scan();
  assert.equal(f.sent.length, 0);
  await f.apply(list);
  assert.deepEqual(f.sent.map(x => x.op), ["put","delete"]);
  assert.equal(f.sent[0].base, "absent");
  assert.equal(Buffer.from(f.sent[0].content, "base64").toString(), "中文👋");
  assert.equal(f.sent[1].base, revision("old"));
  assert.equal(f.plugin.websocket.isAuth, true);
  await assert.rejects(f.apply(list));
});
test("refusing a transfer prevents cleanup and restores the connection", async () => {
  const f = fixture("push", {"a.md":"a"}, {"b.md":"b"});
  f.plugin.reject = true;
  await assert.rejects(f.apply(await f.review.scan()));
  assert.deepEqual(f.sent.map(x => x.op), ["put"]);
  assert.equal(f.hashes.size, 0);
  assert.equal(f.plugin.websocket.isAuth, true);
});
test("pull backs up replaced files and trash is used for extras", async () => {
  const f = fixture("pull", {"a.md":"old","remove.md":"extra"}, {"a.md":"new","empty.md":""});
  await f.apply(await f.review.scan());
  assert.equal(f.files.get("a.md").text, "new");
  assert.equal(f.files.get("empty.md").text, "");
  assert.equal(f.files.has("remove.md"), false);
  assert.deepEqual([...f.backups.values()], ["old","extra"]);
  assert.equal(f.sent.length, 0);
});
test("review expires on account, connection, queue, content, exclusion or permission changes", async () => {
  for (const change of [
    f => {f.plugin.settings.vault = "new";}, f => {f.plugin.closed = true;},
    f => {f.plugin.settings.readonlySyncEnabled = true;}, f => {f.plugin.websocket.ws = {};},
    f => {f.plugin.syncState.pendingNoteRenames.add("a.md");}, f => {f.plugin.settings.syncExcludeFolders = "new";},
    f => {f.files.get("a.md").text = "new";}, f => {f.remote["a.md"] = "new";}
  ]) {
    const remote = {"a.md":"server"};
    const f = fixture("push", {"a.md":"old"}, remote);
    const list = await f.review.scan();
    change({...f,remote});
    await assert.rejects(f.apply(list));
    assert.equal(f.sent.length, 0);
  }
});
test("a revived remote path or invalid download cannot replace local content", async () => {
  for (const remote of [{},{"a.md":"changed"}]) {
    const f = fixture("pull", {"a.md":"local"}, remote);
    f.plugin.revived = f.plugin.corrupt = true;
    await assert.rejects(f.apply(await f.review.scan()));
    assert.equal(f.files.get("a.md").text, "local");
  }
});
test("cleanup takes only selected remote extras or excluded items and never touches local files", async () => {
  const f = fixture("cleanup", {"a.md":"local","skip/x.md":"local"}, {"a.md":"server","b.md":"b","skip/x.md":"x"});
  const list = await f.review.scan();
  assert.equal(list.length, 2);
  const excluded = list.find(x => x.excluded);
  assert.equal(excluded.path,"skip/x.md");
  await assert.rejects(f.apply([]));
  await f.apply([excluded]);
  assert.deepEqual(f.sent.map(x => x.path), ["skip/x.md"]);
  assert.equal(f.files.get("skip/x.md").text, "local");
});

test("push without history reads and sends only the exact local file, without remote cleanup", async () => {
  const path = "folder/one.json";
  const f = fixture("push", {[path]:"new","other.md":"more"}, {"cloud.md":"keep"}, {path});
  f.plugin.app.vault.readBinary = file => {
    assert.equal(file.path, path);
    return bytes(file.text);
  };
  const list = await f.review.scan();
  assert.equal(list.length,1);
  assert.equal(list[0].op,"create");
  assert.equal(f.sent.length,0);
  await f.apply(list);
  assert.deepEqual(f.sent.map(x => [x.path, x.op, x.base]), [[path,"put","absent"]]);
  assert.deepEqual([...f.hashes], [[path,digest("new")]]);
});

test("single note pull backs up just the target and preserves local extras", async () => {
  const path = "a.md";
  const f = fixture("pull", {[path]:"old","extra.md":"keep"}, {[path]:"new","other.md":"ignore"}, {path});
  f.plugin.settings.readonlySyncEnabled = true;
  assert.equal(canMirrorFile(f.plugin,"pull",path),true);
  assert.equal(canMirrorFile(f.plugin,"push",path),false);
  const list = await f.review.scan();
  assert.equal(list[0].op,"replace");
  await f.apply(list);
  assert.equal(f.files.get(path).text,"new");
  assert.equal(f.files.get("extra.md").text,"keep");
  assert.equal(f.files.has("other.md"),false);
  assert.deepEqual([...f.backups.values()],["old"]);
  assert.deepEqual([...f.hashes], [[path,digest("new")]]);
});

test("identical copies repair only the reviewed baseline, with no transfer", async () => {
  for (const direction of ["pull","push"]) {
    const path = "same.bin";
    const f = fixture(direction, {[path]:"same"}, {[path]:"same"}, {path});
    f.hashes.set(path,"stale");
    const list = await f.review.scan();
    assert.equal(list[0].op,"verify");
    await f.apply(list);
    assert.equal(f.hashes.get(path),digest("same"));
    assert.equal(f.sent.length+f.backups.size,0);
  }
});

test("single-file requests never fall back to vault mirroring, cleanup, deletion or revival", async () => {
  const path = "one.md";
  for (const f of [
    fixture("cleanup", {}, {[path]:"a"},{path}),
    fixture("push", {}, {[path]:"a"},{path}),
    fixture("pull", {[path]:"a"}, {}, {path}),
    fixture("push", {[path]:"a"}, {[path]:null}, {path}),
    fixture("pull", {[path]:"a"}, {[path]:null}, {path}),
    fixture("pull", {[path]:"a"}, {"ONE.md":"b"}, {path}),
    fixture("push", {[path]:"a"}, {}, {path:""}),
    fixture("pull", {[path]:"a"}, {}, {path,retryDelete:true})
  ]) {
    await assert.rejects(f.review.scan());
    assert.equal(f.sent.length+f.backups.size,0);
  }
});

test("single-file scope rejects aliases, stale choices, pending writes and protected paths", async () => {
  const path = "safe.bin";
  for (const invalidate of [
    f => { f.plugin.app.vault.adapter.getRealPath = () => "alias.bin"; },
    f => { f.plugin.syncState.pendingUploadHashes.add(path); },
    f => { f.plugin.syncState.conflictedPaths.add(path); },
    f => { f.plugin.interrupted.add(path); },
    f => { f.files.get(path).text = "NEW"; },
    f => { f.plugin.settings.apiToken = "new"; }
  ]) {
    const f = fixture("pull", {[path]:"old"}, {[path]:"new"}, {path});
    const list = await f.review.scan();
    for (const name of ["", "../a.md", "config/x.json", ".obsidian/x.json", "skip/a.bin"]) {
      assert.equal(canMirrorFile(f.plugin,"pull",name),false);
    }
    assert.throws(() => {list[0].op="delete";});
    invalidate(f);
    await assert.rejects(f.apply(list));
    assert.equal(f.backups.size+f.sent.length+f.hashes.size,0);
  }
});

test("explicit attachment deletion rechecks cloud absence and acknowledged local bytes", async () => {
  const path = "one.bin", target = {path,retryDelete:true};
  const f = fixture("pull", {[path]:"old","other.bin":"keep"}, {}, target);
  await assert.rejects(f.review.scan());
  f.hashes.set(path,digest("old"));
  await f.apply(await f.review.scan());
  assert.equal(f.files.has(path),false);
  assert.equal(f.files.get("other.bin").text,"keep");
  assert.deepEqual([...f.backups.values()],["old"]);
  assert.equal(f.hashes.has(path),false);
  assert.equal(f.sent.length,0);
  for (const invalidate of [
    t => { t.plugin.revived=true; },
    t => { t.hashes.delete(path); },
    t => { t.files.get(path).text="NEW"; },
    t => { t.plugin.syncState.pendingUploadHashes.add(path); }
  ]) {
    const t = fixture("pull", {[path]:"old"}, {}, target);
    t.hashes.set(path,digest("old"));
    const list = await t.review.scan();
    invalidate(t);
    await assert.rejects(t.apply(list));
    assert.ok(t.files.has(path));
    assert.equal(t.sent.length+t.backups.size,0);
  }
});

test("file picker lists eligible directions without history or local content reads", async () => {
  const f = fixture("pull", {"new.md":"n","local.png":"x","gone.png":"x","Both.md":"a","same.md":"b"},
    {"cloud.pdf":"x","gone.png":null,"both.md":"b","same.md":"b","skip/a.md":"ignored"});
  f.plugin.app.vault.readBinary = () => { throw Error("unexpected local read"); };
  const choices = async () => Array.from(await f.review.fileOptions(), row => row.direction + " " + row.path).sort();
  assert.deepEqual(await choices(), ["pull cloud.pdf","pull same.md","push local.png","push new.md","push same.md"]);
  f.plugin.settings.readonlySyncEnabled = true;
  assert.deepEqual(await choices(), ["pull cloud.pdf","pull same.md"]);
  f.plugin.settings.vault = "other";
  await assert.rejects(choices);
  assert.equal(f.sent.length, 0);
});

test("explicit local trash is bound to the reviewed attachment without accessing the server", async () => {
  const path = "Café.png";
  const f = fixture("pull", {[path]:"local","keep.md":"unchanged"}, {}, {path});
  f.plugin.api.mirrorRequest = () => assert.fail("local operation contacted server");
  const stale = await f.review.prepareLocalTrash();
  f.files.get(path).text = "other";
  await assert.rejects(stale);
  assert.equal(f.files.size, 2);
  const confirmed = await f.review.prepareLocalTrash();
  await confirmed();
  assert.equal(f.backups.get(path), "other");
  assert.deepEqual([...f.files.keys()], ["keep.md"]);
  await assert.rejects(confirmed);
  await assert.rejects(fixture("pull", {"n.md":"note"}, {}, {path:"n.md"}).review.prepareLocalTrash());
  await assert.rejects(fixture("pull", {[path]:"x"}).review.prepareLocalTrash());
});
