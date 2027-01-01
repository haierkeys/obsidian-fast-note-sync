// 本机时钟比服务端快时，已报过的文件夹下一轮不得重报（无网络）
// With a local clock ahead of the server's, folders already reported must not be reported again (no network)
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const ts = require("typescript");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const noop = () => {};
class TFolder { constructor(p) { this.path = p; } }
let clock = 0;
class FakeDate extends Date { static now() { return clock; } }
const load = (source, extra = {}) => {
  const mod = { exports: {} };
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, {
    module: mod, exports: mod.exports, console, Date: FakeDate, window: { setTimeout: noop, clearTimeout: noop }, ...extra,
    require: (id) => (id === "obsidian" ? { TFolder } : {
      dump: noop, isFolderSyncPathExcluded: () => false, debounce: () => noop,
      LocalStateFileMirror: class { async read() { return null; } scheduleWrite() {} flush() {} },
    }),
  });
  return mod.exports;
};
const { FolderSnapshotManager } = load(read("src/lib/storage/folder_snapshot_manager.ts"));
const { receiveFolderSyncEnd } = load(read("src/lib/sync/operator_folder.ts"));
// 取出真正的扫描判断与发送后回调 / Take the real scan condition and the after-send callback from the source
const cut = (file, from, to) => { const src = read(file); const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a > 0 && b > a, from); return src.slice(a, b); };
const { scan, sent } = load(`
  export function scan(plugin, all, isLoadLastTime) {
    const folderTime = Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"));
    const folders = [];
    for (const file of all) {
      ${cut("src/lib/sync/vault_scanner.ts", "const mtime = plugin.folderSnapshotManager.getMtime(file.path)", "folders.push({")}
      folders.push(file);
    }
    return folders;
  }
  export function sent(plugin, folderData) {
    ${cut("src/lib/sync/batch_sender.ts", "const paths = folderData.folders.map((f) => f.path);", "}")}
  }
`);

(async () => {
  for (const skew of [-5000, 0, 5000]) {
    const local = new Map();
    const meta = new Map([["lastFolderSyncTime", 1000]]);
    const plugin = {
      settings: { syncEnabled: true }, folderSyncTasks: {}, syncState: { reportedFolderPaths: [] }, syncTypeCompleteCount: 0,
      app: { vault: { getAllLoadedFiles: () => [], getName: () => "v" }, loadLocalStorage: (k) => local.get(k) ?? null, saveLocalStorage: (k, v) => local.set(k, v) },
      localStorageManager: { getMetadata: (k) => meta.get(k) ?? 0, setMetadata: (k, v) => meta.set(k, v) },
    };
    plugin.folderSnapshotManager = new FolderSnapshotManager(plugin);
    const all = [new TFolder("a"), new TFolder("a/b"), new TFolder("c")];
    let server = 10_000;
    const round = async () => {
      server += 1000;
      clock = server + skew;
      const folders = scan(plugin, all, true);
      sent(plugin, { folders });
      await receiveFolderSyncEnd({ lastTime: server + 20 }, plugin);
      return folders.map((x) => x.path);
    };
    assert.deepEqual([...await round()], ["a", "a/b", "c"], "folders missing from the snapshot are reported");
    assert.deepEqual([...await round()], [], `reported once only, clock skew ${skew} ms`);
    all.push(new TFolder("new"));
    assert.deepEqual([...await round()], ["new"]);
    assert.deepEqual([...await round()], []);
  }
  console.log("folder report tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });
