import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Read-only explanation of the sync exclusion judgment.
// The authoritative `excluded` must equal the `isPathExcluded` result;
// hit lists only describe which rules contributed. Settings are never modified.

const root = path.resolve(import.meta.dirname, '..');

const obsidianStub = {
  Platform: { isMobile: false, isIosApp: false, isMacOS: true, isWin: false, isLinux: false, isDesktopApp: true, isTablet: false },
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

const pathRules = load('src/lib/utils/path_rules.ts');
const { explainPathSyncRules } = load('src/lib/utils/path_rule_explainer.ts', { './path_rules': pathRules });

function makePlugin(settings) {
  return {
    settings,
    app: { vault: { configDir: '.obsidian' } },
    localStorageManager: { syncPathPrefix: '.local-storage' },
  };
}

const base = makePlugin({
  syncExcludeFolders: '',
  syncExcludeExtensions: '',
  syncExcludeWhitelist: '',
  configSyncOtherDirs: '',
});

// 0. Read-only: explanation must not modify the plugin settings.
{
  const settings = {
    syncExcludeFolders: '',
    syncExcludeExtensions: '',
    syncExcludeWhitelist: '',
    configSyncOtherDirs: '',
  };
  Object.freeze(settings);
  const plugin = makePlugin(settings);
  const before = JSON.stringify(settings);
  for (const p of ['Notes/Daily.md', '.trash/note.md', 'a/b/cache.TMP']) {
    explainPathSyncRules(plugin, p);
  }
  assert.equal(JSON.stringify(settings), before, 'explainPathSyncRules must not mutate settings');
  assert.equal(Object.isFrozen(settings), true);
}

// 1. No rules configured: any normal path is synced, authoritative judgment matches isPathExcluded.
{
  for (const p of ['Notes/Daily.md', 'a/b/c.txt', '.hidden/file.md']) {
    const result = explainPathSyncRules(base, p);
    assert.equal(result.excluded, pathRules.isPathExcluded(p, base), `excluded must match isPathExcluded for ${p}`);
    assert.equal(result.excluded, false);
    assert.equal(result.whitelisted, false);
    assert.equal(result.external, false);
    assert.equal(result.trash, false);
    assert.equal(JSON.stringify(result.whitelistHits), JSON.stringify([]));
    assert.equal(JSON.stringify(result.extensionHits), JSON.stringify([]));
    assert.equal(JSON.stringify(result.folderHits), JSON.stringify([]));
  }
}

// 2. Whitelist hit forces sync even when folder exclusion also matches.
{
  const plugin = makePlugin({
    syncExcludeFolders: '[{"pattern":"Notes","caseSensitive":false}]',
    syncExcludeWhitelist: '[{"pattern":"Notes/Important","caseSensitive":false}]',
    syncExcludeExtensions: '',
    configSyncOtherDirs: '',
  });
  const result = explainPathSyncRules(plugin, 'Notes/Important/x.md');
  assert.equal(result.excluded, pathRules.isPathExcluded('Notes/Important/x.md', plugin));
  assert.equal(result.excluded, false);
  assert.equal(result.whitelisted, true);
  assert.equal(JSON.stringify(result.whitelistHits), JSON.stringify([{ pattern: 'Notes/Important', caseSensitive: false }]));
  assert.equal(JSON.stringify(result.folderHits), JSON.stringify([{ pattern: 'Notes', caseSensitive: false }]));
}

// 3. Folder rule excludes the path.
{
  const plugin = makePlugin({
    syncExcludeFolders: 'Archive\n^tmp/',
    syncExcludeExtensions: '',
    syncExcludeWhitelist: '',
    configSyncOtherDirs: '',
  });
  const result = explainPathSyncRules(plugin, 'Archive/old.md');
  assert.equal(result.excluded, pathRules.isPathExcluded('Archive/old.md', plugin));
  assert.equal(result.excluded, true);
  assert.equal(JSON.stringify(result.folderHits.map((h) => h.pattern)), JSON.stringify(['Archive']));

  const result2 = explainPathSyncRules(plugin, 'tmp/cache.bin');
  assert.equal(result2.excluded, true);
  assert.equal(JSON.stringify(result2.folderHits.map((h) => h.pattern)), JSON.stringify(['^tmp/']));
}

// 4. Extension exclusion matches with and without leading dot, case-insensitively.
{
  const plugin = makePlugin({
    syncExcludeFolders: '',
    syncExcludeExtensions: 'tmp\n.log',
    syncExcludeWhitelist: '',
    configSyncOtherDirs: '',
  });
  const result = explainPathSyncRules(plugin, 'a/b/cache.TMP');
  assert.equal(result.excluded, true);
  assert.equal(JSON.stringify(result.extensionHits), JSON.stringify(['tmp']));

  const result2 = explainPathSyncRules(plugin, 'a/b/run.log');
  assert.equal(result2.excluded, true);
  assert.equal(JSON.stringify(result2.extensionHits), JSON.stringify(['.log']));

  const result3 = explainPathSyncRules(plugin, 'a/b/note.md');
  assert.equal(result3.excluded, false);
  assert.equal(JSON.stringify(result3.extensionHits), JSON.stringify([]));
}

// 5. `.trash` and external documents are always excluded.
{
  const plugin = makePlugin({
    syncExcludeFolders: '[{"pattern":".trash","caseSensitive":false}]',
    syncExcludeExtensions: '',
    syncExcludeWhitelist: '[{"pattern":"\\\\.trash","caseSensitive":false}]',
    configSyncOtherDirs: '',
  });
  const trash = explainPathSyncRules(plugin, '.trash/note.md');
  assert.equal(trash.excluded, true);
  assert.equal(trash.trash, true);
  // Whitelist cannot rescue recovery copies — isPathExcluded still excludes.
  assert.equal(trash.whitelisted, true);
  assert.equal(trash.excluded, pathRules.isPathExcluded('.trash/note.md', plugin));

  const external = explainPathSyncRules(plugin, 'file:/Users/someone/Private/x.md');
  assert.equal(external.excluded, true);
  assert.equal(external.external, true);
  assert.equal(external.excluded, pathRules.isPathExcluded('file:/Users/someone/Private/x.md', plugin));
}

// 6. Config-sync scope is reported, and the explanation never claims final sync.
{
  const plugin = makePlugin({
    syncExcludeFolders: '',
    syncExcludeExtensions: '',
    syncExcludeWhitelist: '',
    configSyncOtherDirs: 'ExtraConfig',
  });
  assert.equal(explainPathSyncRules(plugin, '.obsidian/app.json').configScope, true);
  assert.equal(explainPathSyncRules(plugin, 'ExtraConfig/a.json').configScope, true);
  assert.equal(explainPathSyncRules(plugin, 'Notes/Daily.md').configScope, false);
}

// 7. Windows separators normalize for matching, input path is preserved as given.
{
  const plugin = makePlugin({
    syncExcludeFolders: '[{"pattern":"Notes","caseSensitive":false}]',
    syncExcludeExtensions: '',
    syncExcludeWhitelist: '',
    configSyncOtherDirs: '',
  });
  const result = explainPathSyncRules(plugin, 'Notes\\Daily.md');
  assert.equal(result.inputPath, 'Notes\\Daily.md');
  assert.equal(result.normalizedPath, 'Notes/Daily.md');
  assert.equal(result.excluded, true);
}

console.log('rule-explainer: all checks passed');
