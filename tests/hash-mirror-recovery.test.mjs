import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { baselinePath, cachePath, fixture, previous, root } from "./helpers/hash-state.mjs";

test("explicit slot recovery backs up original sources and wins even when localStorage stays stale", async () => {
  const old = Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`old/${i}.bin`, String(i)]));
  const chosen = Object.fromEntries(Array.from({ length: 6609 }, (_, i) => [`files/${i}.bin`, String(i)]));
  const snapshot = data => JSON.stringify({ format: "fast-note-sync-hash-state", version: 1, kind: "baseline", revision: 3, data });
  const f = fixture({ local: new Map([["fns-fileHashMap", "{}"], ["fns-syncHashMap", JSON.stringify(old)]]),
    files: new Map([[cachePath, "{}"], [baselinePath, snapshot({ other: "unused" })], [previous(baselinePath), snapshot(chosen)]]),
    metadata: new Map([["isInitSync", true], ["lastNoteSyncTime", 45]]), maySave: key => key === "fns-hashStateDevice" });
  const manager = f.open();
  await manager.initialize();
  assert.equal(manager.requiresRecovery(), true);
  await assert.rejects(manager.recoverFromMirrors(), /Choose a syncHashMap mirror slot/);
  await manager.recoverFromMirrors(1);
  assert.equal(manager.isReady(), false, "only a validated restart can resume");
  assert.equal(f.metadata.get("lastNoteSyncTime"), 45);
  assert.equal(Object.keys(JSON.parse(f.local.get("fns-syncHashMap"))).length, 63);
  const backups = [...f.files].filter(([path]) => path.includes("/hash-state-backups/"));
  assert.equal(backups.length, 5);
  assert.ok(backups.some(([path, raw]) => path.endsWith("syncHashMap.previous.json.mirror.json") && raw === snapshot(chosen)));
  assert.equal(JSON.parse(f.files.get(baselinePath)).revision, 4);

  const restarted = f.open();
  await restarted.initialize();
  assert.equal(restarted.isReady(), true);
  assert.equal(restarted.wasExplicitlyRecovered(), true);
  assert.equal(restarted.requiresFullSync(), true);
  assert.equal(restarted.getRestoreDiagnostics().baselineEntries, 6609);
  assert.equal(restarted.getAllPaths().length, 0, "the restore does not authorize offline deletion");
  assert.equal(restarted.getPathHash("files/0.bin", "0"), "0");
  restarted.flush();
});

test("a backup read-back mismatch preserves the original snapshots and keeps sync paused", async () => {
  const original = '{"image.bin":"ack"}';
  const f = fixture({ local: new Map([["fns-syncHashMap", "{}"]]), files: new Map([[baselinePath, original]]) });
  const manager = f.open();
  await manager.initialize();
  const adapter = f.plugin.app.vault.adapter;
  const write = adapter.write;
  adapter.write = (path, data) => write(path, path.includes("/hash-state-backups/") ? data.slice(0, 1) : data);
  await assert.rejects(manager.recoverFromMirrors(0), /backup verification failed/);
  assert.equal(manager.requiresRecovery(), true);
  assert.equal(manager.isReady(), false);
  assert.equal(f.files.get(baselinePath), original);
  assert.equal(f.files.has(previous(baselinePath)), false);
  assert.equal(f.local.get("fns-syncHashMap"), "{}");
});

test("the Obsidian command requires confirmation and forwards the chosen slot", async () => {
  const source = fs.readFileSync(new URL("src/main.ts", root), "utf8");
  const ast = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
  let method, registration;
  function visit(node) {
    if (ts.isMethodDeclaration(node) && node.name.getText(ast) === "chooseHashRecoverySource") method = node.getText(ast);
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "this.addCommand" &&
      node.getText(ast).includes('id: "recover-hash-state-from-mirrors"')) registration = node.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(method && registration);
  const { outputText } = ts.transpileModule(`class Commands { ${method} register() { ${registration}; } } exports.methods = Commands.prototype;`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {}, choices = [], commands = [], confirmations = [], slots = [];
  vm.runInNewContext(outputText, {
    exports, $: key => key, showSyncNotice: () => {}, dump: () => {},
    SuggestModal: class { open() { choices.push(this); } },
    require: () => ({ ConfirmModal: class {
      constructor(_app, _title, _message, confirm) { confirmations.push(confirm); }
      open() {}
    } }),
  });
  const plugin = { app: {}, isSyncing: false, addCommand: command => commands.push(command),
    fileHashManager: { requiresRecovery: () => true, recoverFromMirrors: async slot => slots.push(slot) },
    chooseHashRecoverySource: exports.methods.chooseHashRecoverySource };
  exports.methods.register.call(plugin);
  assert.equal(commands[0].checkCallback(true), true);
  assert.equal(choices.length, 0);
  commands[0].checkCallback(false);
  choices[0].onChooseSuggestion(choices[0].getSuggestions("previous")[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(slots, []);
  confirmations[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(slots, [1]);
  plugin.isSyncing = true;
  assert.equal(commands[0].checkCallback(false), false);
});

test("the settings debug export reports the startup hash source without exporting stored hashes", async () => {
  const f = fixture({ files: new Map([[baselinePath, '{"private-name.zip":"private-hash"}']]) });
  const manager = f.open();
  await manager.initialize();
  manager.flush();
  const source = ts.createSourceFile("setting.tsx", fs.readFileSync(new URL("src/setting.tsx", root), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const settingTab = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "SettingTab");
  const method = settingTab.members.find(node => ts.isMethodDeclaration(node) && node.name.getText(source) === "getDebugInfo");
  const { outputText } = ts.transpileModule(`class Export { ${method.getText(source)} } exports.read = Export.prototype.getDebugInfo;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, Platform: {}, window: {}, FORK_BUILD: "fixture-fork" });
  const json = exports.read.call({ app: {}, plugin: {
    ...f.plugin, fileHashManager: manager, websocket: { isConnected: () => false },
    versionManager: { isServerNew: () => false, isPluginNew: () => false },
  } });
  const result = JSON.parse(json);
  assert.equal(result.forkBuild, "fixture-fork");
  assert.equal(result.hashRestore.baselineSource, "mirror");
  assert.equal(result.hashRestore.baselineEntries, 1);
  assert.equal(result.hashPersistence.confirmedBaselines, 0);
  assert.equal(result.hashPersistence.needsFullSync, true);
  for (const privateValue of ["private-name.zip", "private-hash", f.plugin.settings.apiToken]) {
    assert.equal(json.includes(privateValue), false);
  }
});
