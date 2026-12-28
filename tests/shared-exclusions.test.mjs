import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { createTsLoader, loadTsModule } from "./helpers/load_ts.mjs";

const {
  buildExclusionsExport,
  readExclusions,
  exportExclusions,
  newExclusions,
} = loadTsModule("src/lib/settings/shared_exclusions.ts");
const { isPathExcluded } = loadTsModule("src/lib/utils/path_rules.ts", {
  mocks: { obsidian: {} },
});

const rule = (pattern, caseSensitive = false) => ({ pattern, caseSensitive });
const dir = ".custom";

// 1. Basic round-trip, leading-dot extensions, trailing-slash folders, and normalization
{
  const text = exportExclusions(
    [rule("Private"), rule("Private/"), rule("Archive/2025/", true), rule("^regex$"), rule(".custom/plugins/fns")],
    [rule("iso"), rule(".tmp"), rule(".LOG"), rule("TMP"), rule("*")],
    dir,
  );
  const accepted = readExclusions(text, dir);
  assert.deepEqual(JSON.parse(JSON.stringify(accepted)), {
    format: "fns-exclusions-v1",
    folders: [rule("Private"), rule("Private/"), rule("Archive/2025/", true)],
    extensions: [rule("iso"), rule("tmp"), rule("log")],
  });

  // Hand-authored bundle with leading `.` uppercase extensions & trailing `/` folders normalizes cleanly
  const handAuthored = readExclusions(
    JSON.stringify({
      format: "fns-exclusions-v1",
      folders: [rule("Private/"), rule("My Notes/Drafts/", true)],
      extensions: [rule(".TMP", true), rule(".Log"), rule("bak")],
    }),
    dir,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(handAuthored)), {
    format: "fns-exclusions-v1",
    folders: [rule("Private/"), rule("My Notes/Drafts/", true)],
    extensions: [rule("tmp", false), rule("log", false), rule("bak", false)],
  });

  // Verify round-trip compatibility with the plugin's actual exclusion matcher (path_rules.ts)
  const mockPlugin = {
    settings: {
      syncExcludeFolders: JSON.stringify(handAuthored.folders),
      syncExcludeExtensions: JSON.stringify(handAuthored.extensions),
      syncExcludeWhitelist: "",
    },
  };
  assert.equal(isPathExcluded("Private/secret.md", mockPlugin), true, "trailing slash folder excludes children");
  assert.equal(isPathExcluded("Private", mockPlugin), true, "trailing slash folder excludes folder itself");
  assert.equal(isPathExcluded("Private2/public.md", mockPlugin), false, "trailing slash folder avoids matching sibling prefix");
  assert.equal(isPathExcluded("My Notes/Drafts/note.md", mockPlugin), true, "case-sensitive trailing slash folder matches exact case");
  assert.equal(isPathExcluded("my notes/drafts/note.md", mockPlugin), false, "case-sensitive trailing slash folder rejects different case");
  assert.equal(isPathExcluded("docs/draft.tmp", mockPlugin), true, "normalized .TMP matches lowercase .tmp file");
  assert.equal(isPathExcluded("docs/draft.TMP", mockPlugin), true, "normalized .TMP matches uppercase .TMP file");
  assert.equal(isPathExcluded("docs/app.log", mockPlugin), true, "normalized .Log matches .log file");
  assert.equal(isPathExcluded("docs/app.bak", mockPlugin), true, "plain bak matches .bak file");
  assert.equal(isPathExcluded("docs/app.txt", mockPlugin), false, "unmatched extension is not excluded");
  assert.equal(isPathExcluded("docs/tmp", mockPlugin), false, "filename without dot is not excluded by extension rule");
}

// 2. Reject malformed JSON, unknown fields, invalid folders (/, //, .., leading /, control chars), invalid extensions, and limits
{
  const baseBundle = {
    format: "fns-exclusions-v1",
    folders: [rule("Private/")],
    extensions: [rule("tmp")],
  };
  assert.equal(readExclusions("not JSON", dir), null);
  assert.equal(readExclusions("[]", dir), null);

  for (const extra of [
    { version: 2 },
    { apiToken: "private" },
    { syncExcludeWhitelist: [] },
    { syncEnabled: true },
    { folders: [rule("Root")], format: "v2" },
    { folders: [rule("root", "false")] },
    { folders: [["root", false]] },
    { folders: [rule("/")] },
    { folders: [rule("//")] },
    { folders: [rule("Private//")] },
    { folders: [rule("Private//Sub")] },
    { folders: [rule("/abs")] },
    { folders: [rule("/abs/")] },
    { folders: [rule("..")] },
    { folders: [rule("../")] },
    { folders: [rule("root/../file")] },
    { folders: [rule("Private /")] },
    { folders: [rule(" Private/")] },
    { folders: [rule("Private/ ")] },
    { folders: [rule("Private/ /Sub")] },
    { folders: [rule("a(b+)+")] },
    { folders: [rule("folder\n")] },
    { folders: [rule("folder\t")] },
    { folders: [rule("folder\u0000")] },
    { folders: [rule("Private\\Sub")] },
    { folders: [rule("Root")], action: "push" },
    { extensions: [rule("")] },
    { extensions: [rule(".")] },
    { extensions: [rule("..tmp")] },
    { extensions: [rule(".*")] },
    { extensions: [rule(".tar.gz")] },
    { extensions: [rule("a.b")] },
    { extensions: [rule(".tmp/")] },
    { extensions: [rule(" .tmp")] },
    { extensions: [rule("." + "a".repeat(33))] },
    { extensions: Array(257).fill(rule("pdf")) },
    { folders: Array(150).fill(rule("中".repeat(200))) },
  ]) {
    assert.equal(
      readExclusions(JSON.stringify({ ...baseBundle, ...extra }), dir),
      null,
      `should reject invalid bundle payload: ${JSON.stringify(extra).slice(0, 80)}`,
    );
  }
}

// 3. Config directory overlap protection (with and without trailing slash)
{
  const bundleWithPrivate = JSON.stringify({
    format: "fns-exclusions-v1",
    folders: [rule("Private")],
    extensions: [],
  });
  const bundleWithPrivateSlash = JSON.stringify({
    format: "fns-exclusions-v1",
    folders: [rule("Private/")],
    extensions: [],
  });

  assert.equal(readExclusions(bundleWithPrivate, "Private/settings"), null);
  assert.equal(readExclusions(bundleWithPrivateSlash, "Private/settings"), null);
  assert.equal(readExclusions(bundleWithPrivateSlash, "Private"), null);
  assert.notEqual(
    readExclusions(bundleWithPrivateSlash, "Private2/settings"),
    null,
    "trailing slash Private/ does not overlap Private2/settings",
  );
  assert.equal(
    readExclusions(bundleWithPrivate, "Private2/settings"),
    null,
    "non-trailing Private prefix would regex-match Private2/settings",
  );
  assert.equal(
    readExclusions(
      JSON.stringify({ format: "fns-exclusions-v1", folders: [rule("Settings/plugins/fns")], extensions: [] }),
      "settings/",
    ),
    null,
  );
  assert.equal(
    readExclusions(
      JSON.stringify({ format: "fns-exclusions-v1", folders: [rule("Settings/")], extensions: [] }),
      "settings/",
    ),
    null,
  );
}

// 4. Deduplication in newExclusions (folders & dot/case-normalized extensions)
{
  const initialFolders = [rule("Private"), rule("Archive/")];
  const folderAdditions = newExclusions(initialFolders, [
    rule("private"),
    rule("Private", true),
    rule("archive/"),
    rule("Archive"),
    rule("New/"),
    rule("new/"),
  ]);
  assert.deepEqual(folderAdditions, [rule("Private", true), rule("Archive"), rule("New/")]);
  assert.equal(initialFolders.length, 2);

  const initialExts = [rule(".tmp"), rule("ISO")];
  const extAdditions = newExclusions(
    initialExts,
    [rule("tmp"), rule(".TMP"), rule("iso"), rule(".log"), rule("LOG"), rule("bak")],
    true,
  );
  assert.deepEqual(extAdditions, [rule(".log"), rule("bak")]);
}

// 5. buildExclusionsExport status reporting: empty, omitted, >256 rules, >64 KiB
{
  const emptyAll = buildExclusionsExport([], [], dir);
  assert.equal(emptyAll.status, "empty");
  assert.equal(emptyAll.text, "");
  assert.equal(emptyAll.exportedCount, 0);
  assert.equal(emptyAll.omittedCount, 0);

  const emptyAfterOmit = buildExclusionsExport([rule("^regex$"), rule(".custom/data.json")], [rule(".*")], dir);
  assert.equal(emptyAfterOmit.status, "empty");
  assert.equal(emptyAfterOmit.text, "");
  assert.equal(emptyAfterOmit.omittedCount, 3);

  const withOmittedAndDups = buildExclusionsExport(
    [rule("Private/"), rule("private/"), rule("bad//path"), rule("..")],
    [rule(".tmp"), rule("TMP"), rule("..bad")],
    dir,
  );
  assert.equal(withOmittedAndDups.status, "ok");
  assert.equal(withOmittedAndDups.exportedCount, 2);
  assert.equal(withOmittedAndDups.omittedCount, 3);
  assert.equal(withOmittedAndDups.duplicateCount, 2);
  assert.ok(readExclusions(withOmittedAndDups.text, dir));

  const manyFolders = Array.from({ length: 257 }, (_, i) => rule(`Folder_${i}/`));
  const tooMany = buildExclusionsExport(manyFolders, [], dir);
  assert.equal(tooMany.status, "too_many_rules");
  assert.equal(tooMany.text, "");
  assert.equal(tooMany.exportedCount, 257);

  // 257 rules with 1 duplicate -> 256 unique rules succeeds
  const exactlyLimit = buildExclusionsExport([...manyFolders.slice(0, 256), rule("folder_0/")], [], dir);
  assert.equal(exactlyLimit.status, "ok");
  assert.equal(exactlyLimit.exportedCount, 256);
  assert.equal(exactlyLimit.duplicateCount, 1);

  const hugeFolders = Array.from({ length: 150 }, (_, i) => rule(`中`.repeat(180) + `_${i}`));
  const tooLarge = buildExclusionsExport(hugeFolders, [], dir);
  assert.equal(tooLarge.status, "too_large");
  assert.equal(tooLarge.text, "");
  assert.ok(tooLarge.byteLength > 65536);
}

// 6. ConfirmModal neutral scrollable preview & Enter-confirm guard
{
  const registeredHotkeys = [];
  const createdDivs = [];
  const buttonActions = [];

  class MockModal {
    constructor(app) {
      this.app = app;
      this.titleEl = { text: "", setText(v) { this.text = v; } };
      this.contentEl = {
        createDiv(opts) {
          const div = { cls: opts?.cls || "", text: "", setText(v) { this.text = v; } };
          createdDivs.push(div);
          return div;
        },
        empty() {},
      };
      this.scope = {
        register(mods, key, cb) {
          registeredHotkeys.push({ mods, key, cb });
        },
      };
    }
    close() {}
  }

  class MockSetting {
    addButton(cb) {
      const btn = {
        text: "",
        cta: false,
        destructive: false,
        setButtonText(t) { this.text = t; return this; },
        setCta() { this.cta = true; return this; },
        setDestructive() { this.destructive = true; return this; },
        onClick(fn) { this.click = fn; return this; },
      };
      cb(btn);
      buttonActions.push(btn);
      return this;
    }
  }

  const { ConfirmModal } = loadTsModule("src/views/confirm-modal.ts", {
    mocks: {
      obsidian: { App: class {}, Modal: MockModal, Setting: MockSetting },
      "src/i18n/lang": { $: (k) => k },
    },
  });

  const previewModal = new ConfirmModal(
    {},
    "Share exclusions",
    "{\n  \"folders\": []\n}",
    () => {},
    "Save",
    "Cancel",
    false,
    undefined,
    { scrollablePreview: true, disableEnterConfirm: true },
  );
  previewModal.onOpen();

  assert.equal(createdDivs.length, 1);
  assert.ok(
    createdDivs[0].cls.includes("fns-modal-preview-message"),
    "scrollable preview should use neutral scrollable preview class",
  );
  assert.ok(
    !createdDivs[0].cls.includes("fns-modal-warning-message"),
    "scrollable preview must not use red error warning class",
  );
  assert.equal(buttonActions[0].cta, true, "non-warning confirm button should use CTA style");
  assert.equal(buttonActions[0].destructive, false, "non-warning confirm button should not be destructive");
  assert.equal(registeredHotkeys.length, 0, "disableEnterConfirm should skip Enter shortcut registration");
}

// 7. tab_sync.ts Generate & Review UX feedback + save failure rollback
{
  const notices = [];
  const modalCalls = [];
  class CapturingConfirmModal {
    constructor(...args) {
      this.args = args;
      modalCalls.push(this);
    }
    open() {
      this.opened = true;
    }
  }

  const loader = createTsLoader({
    mocks: {
      obsidian: {
        moment: { locale: () => "en" },
        Component: class { load() {} unload() {} },
        MarkdownRenderer: { render: () => Promise.resolve() },
        Platform: { isMobile: false, isDesktopApp: true },
        Setting: class {},
      },
      "src/views/confirm-modal": { ConfirmModal: CapturingConfirmModal },
      "src/views/rule-editor-modal": { RuleEditorModal: class {} },
      "src/views/rule-editor": { RuleEditor: class {} },
      "src/lib/utils/helpers": {
        parseRules: (str) => (str ? JSON.parse(str) : []),
        showSyncNotice: (msg, duration) => notices.push({ msg, duration }),
      },
    },
  });
  const { getSyncSettingDefinitions } = loader.load("src/lib/settings/tab_sync.ts");

  let editorEl;
  const buttons = {};
  const fakeSetting = {
    settingEl: { addClass() {}, querySelector() { return null; } },
    infoEl: { addClass() {} },
    controlEl: { addClass() {} },
    setClass() { return this; },
    addTextArea(cb) {
      editorEl = {
        value: "",
        rows: 0,
        isConnected: true,
        focused: false,
        selected: false,
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        focus() { this.focused = true; },
        select() { this.selected = true; },
      };
      cb({ inputEl: editorEl });
      return this;
    },
    addButton(cb) {
      let label = "";
      let clickHandler = null;
      cb({
        setButtonText(t) { label = t; return this; },
        onClick(fn) { clickHandler = fn; return this; },
      });
      buttons[label] = clickHandler;
      return this;
    },
  };

  let saveError = null;
  let reloadCalls = 0;
  let refreshCalls = 0;
  const plugin = {
    isSyncing: false,
    syncState: { activeSyncContext: null },
    settings: {
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
    },
    async saveSettings() {
      if (saveError) throw saveError;
    },
    reloadServices() {
      reloadCalls++;
    },
  };
  const ctx = {
    app: { vault: { configDir: ".obsidian" } },
    plugin,
    roots: [],
    component: {},
    refresh: () => { refreshCalls++; },
    refreshState: () => {},
    resetLastViewMode: () => {},
    setDescWithBreaks: () => {},
    addRuleSetting: () => {},
  };

  const shareDef = getSyncSettingDefinitions(ctx).find((d) => d.id === "sync-share-exclusions");
  assert.ok(shareDef, "sync-share-exclusions definition must exist");
  shareDef.render(fakeSetting, {});

  // 7a. Generate when empty -> clear editor + explicit notice
  editorEl.value = "stale";
  buttons.Generate();
  assert.equal(editorEl.value, "");
  assert.match(notices.at(-1).msg, /No shareable exclusions/i);

  // 7b. Generate when >256 rules -> clear editor + explicit too-many notice
  plugin.settings.syncExcludeFolders = JSON.stringify(
    Array.from({ length: 257 }, (_, i) => rule(`Dir_${i}/`)),
  );
  buttons.Generate();
  assert.equal(editorEl.value, "");
  assert.match(notices.at(-1).msg, /257/);

  // 7c. Generate with portable + omitted rules -> populates editor + reports omitted count
  plugin.settings.syncExcludeFolders = JSON.stringify([rule("Private/"), rule("^regex$")]);
  plugin.settings.syncExcludeExtensions = JSON.stringify([rule(".tmp"), rule(".*")]);
  buttons.Generate();
  assert.equal(editorEl.focused, true);
  assert.equal(editorEl.selected, true);
  assert.match(notices.at(-1).msg, /2.*2/);

  // 7d. Review when bundle has only already-present rules (.tmp vs normalized tmp) -> explicit no-new notice
  buttons.Review();
  assert.equal(modalCalls.length, 0);
  assert.match(notices.at(-1).msg, /already present/i);

  // 7e. Review with new rule + saveSettings failure -> neutral scrollable modal & clean rollback
  editorEl.value = JSON.stringify({
    format: "fns-exclusions-v1",
    folders: [rule("Archive/")],
    extensions: [rule(".log")],
  });
  buttons.Review();
  assert.equal(modalCalls.length, 1);
  const [modal] = modalCalls;
  assert.equal(modal.opened, true);
  assert.equal(modal.args[6], false, "Review modal must not use warning styling");
  assert.deepEqual({ ...modal.args[8] }, { scrollablePreview: true, disableEnterConfirm: true });

  const beforeFolders = plugin.settings.syncExcludeFolders;
  const beforeExts = plugin.settings.syncExcludeExtensions;
  saveError = new Error("disk full");
  modal.args[3](); // invoke onConfirm
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(plugin.settings.syncExcludeFolders, beforeFolders, "folders must roll back on saveSettings failure");
  assert.equal(plugin.settings.syncExcludeExtensions, beforeExts, "extensions must roll back on saveSettings failure");
  assert.equal(reloadCalls, 0, "reloadServices must not run on saveSettings failure");
  assert.equal(refreshCalls, 0, "refresh must not run on saveSettings failure");
  assert.match(notices.at(-1).msg, /Could not save exclusions/i);
}

// 8. HIGH-2: saveSettings() in src/main.ts defers cleanupExcludedHashes() until AFTER saveData() succeeds
{
  const sourcePath = path.resolve(import.meta.dirname, "..", "src", "main.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const stub = new Proxy(function () {}, {
    get: (_t, k) => (k === "prototype" ? {} : stub),
    apply: () => stub,
    construct: () => ({}),
  });
  const mod = { exports: {} };
  vm.runInNewContext(
    code,
    {
      module: mod,
      exports: mod.exports,
      console,
      window: {},
      require: (id) => {
        if (id === "obsidian") {
          return { Plugin: class {}, Platform: {}, Notice: class {}, normalizePath: (x) => x, moment: stub };
        }
        if (id.includes("helpers")) {
          return {
            getPluginDir: () => ".obsidian/plugins/fast-note-sync",
            parseRules: (s) => (s ? JSON.parse(s) : []),
            stringifyRules: (r) => (r.length ? JSON.stringify(r) : ""),
            isPathMatch: (p, pat) => p.startsWith(pat),
            saveApiToken: async () => {},
            saveApiUrl: async () => {},
            saveVault: async () => {},
            saveAutoRedirect: async () => {},
            saveWsPreProbe: async () => {},
            obfuscateToken: (_app, t) => `enc:${t}`,
            dump: () => {},
            dumpError: () => {},
          };
        }
        return new Proxy({}, { get: (_, k) => (k === "__esModule" ? false : stub) });
      },
    },
    { filename: sourcePath },
  );

  const FastSync = mod.exports.default;
  const { saveSettings } = FastSync.prototype;

  // 8a. When saveData() rejects, cleanupExcludedHashes() MUST NOT run
  const eventsFail = [];
  const failingInstance = {
    app: {},
    settings: {
      api: "https://sync.example.com/",
      apiToken: "tok",
      vault: "Vault",
      autoRedirectEnabled: true,
      wsPreProbeEnabled: true,
      syncExcludeFolders: JSON.stringify([rule("Private/")]),
      syncExcludeExtensions: JSON.stringify([rule("tmp")]),
    },
    localStorageManager: {
      setInternalExcludes: () => {},
      getMetadata: () => "",
    },
    fileHashManager: {
      cleanupExcludedHashes: () => eventsFail.push("fileCleanup"),
    },
    configHashManager: {
      cleanupExcludedHashes: () => eventsFail.push("configCleanup"),
    },
    async saveData() {
      eventsFail.push("saveData:fail");
      throw new Error("EIO: write failed");
    },
  };

  await assert.rejects(() => saveSettings.call(failingInstance), /EIO/);
  assert.deepEqual(
    eventsFail,
    ["saveData:fail"],
    "cleanupExcludedHashes must NOT run when saveData() fails",
  );

  // 8b. When saveData() succeeds, cleanupExcludedHashes() runs strictly AFTER saveData()
  const eventsOk = [];
  const okInstance = {
    ...failingInstance,
    fileHashManager: {
      cleanupExcludedHashes: () => eventsOk.push("fileCleanup"),
    },
    configHashManager: {
      cleanupExcludedHashes: () => eventsOk.push("configCleanup"),
    },
    async saveData() {
      eventsOk.push("saveData:ok");
    },
  };

  await saveSettings.call(okInstance);
  assert.deepEqual(
    eventsOk,
    ["saveData:ok", "fileCleanup", "configCleanup"],
    "cleanupExcludedHashes must run after saveData() succeeds",
  );
}
