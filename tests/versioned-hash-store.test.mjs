import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load(source, imports) {
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
  } });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { module, exports: module.exports, require: name => imports[name],
    window: { setTimeout, clearTimeout } });
  return module.exports;
}

const helpersSource = fs.readFileSync(new URL('../src/lib/utils/helpers.ts', import.meta.url), 'utf8');
const noop = () => {};
const dir = 'plugin';
const baseHelpers = 'const dump = () => {}; const getPluginDir = () => "plugin"; const configAddPathExcluded = () => {};\n';
const { LocalStateFileMirror } = load(baseHelpers + helpersSource.slice(
  helpersSource.indexOf('export class LocalStateFileMirror'), helpersSource.indexOf('export const waitForFolderEmpty'),
), {});
const { VersionedHashStore } = load(fs.readFileSync(new URL('../src/lib/storage/versioned_hash_store.ts', import.meta.url), 'utf8'),
  { '../utils/helpers': { dump: noop, getPluginDir: () => dir, LocalStateFileMirror } });
const primary = `${dir}/syncHashMap.json`, previous = `${dir}/syncHashMap.previous.json`;
const snapshot = (revision, data) => JSON.stringify({ format: 'fast-note-sync-hash-state', kind: 'baseline', version: 1, revision, data });

function fixture(local, mirrors) {
  const files = new Map(mirrors);
  const adapter = {
    exists: async path => files.has(path), read: async path => files.get(path),
    write: async (path, data) => { files.set(path, data); },
  };
  const plugin = { app: {
    loadLocalStorage: () => local, saveLocalStorage: noop,
    vault: { getName: () => 'fixture', adapter },
  } };
  const open = () => new VersionedHashStore(plugin, 'fns-syncHashMap', 'syncHashMap.json', 'baseline');
  return { open, files, adapter };
}

test('highest valid revision wins even when it is empty; legacy ties do not overwrite', async () => {
  const { open } = fixture(snapshot(3, { deleted: 'old' }), [
    [primary, '{"deleted":"older"}'], [previous, snapshot(4, {})],
  ]);
  const loaded = await open().load();
  assert.equal(loaded.source, 'mirror');
  assert.equal(loaded.snapshot.revision, 4);
  assert.equal(Object.keys(loaded.snapshot.data).length, 0);
  const legacy = fixture('{"a":"one"}', [[primary, '{"a":"other"}']]);
  assert.equal((await legacy.open().load()).source, 'conflict');
});

test('torn mirror with silent local failure preserves the verified slot and can retry', async () => {
  const good = snapshot(8, { kept: 'last' });
  const { open, files, adapter } = fixture(snapshot(7, { stale: 'old' }), [[primary, good]]);
  const store = open();
  await store.load();
  const write = adapter.write;
  adapter.write = (path, data) => write(path, data.slice(0, 18));
  store.save({});
  await assert.rejects(store.flushAsync(), /did not persist/);
  assert.equal(files.get(primary), good);
  assert.equal(store.getDiagnostics().lastLocalStorageWriteVerified, false);
  const fallback = await open().load();
  assert.equal(fallback.snapshot.revision, 8);
  assert.equal(fallback.damagedMirror, true);
  adapter.write = write;
  await store.flushAsync();
  assert.equal((await open().load()).snapshot.revision, 9);
});
