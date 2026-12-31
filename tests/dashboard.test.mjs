import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { createTsLoader, loadTsModule } from "./helpers/load_ts.mjs";

function createMockElement(tag = "div") {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    open: false,
    value: 0,
    text: "",
    title: "",
    id: "",
    scrollTop: 0,
    offsetWidth: 200,
    offsetHeight: 160,
    dataset: {},
    children,
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
    addClass(...cs) {
      cs.flatMap((c) => String(c).split(/\s+/)).filter(Boolean).forEach((c) => classes.add(c));
      return el;
    },
    removeClass(...cs) {
      cs.flatMap((c) => String(c).split(/\s+/)).filter(Boolean).forEach((c) => classes.delete(c));
      return el;
    },
    toggleClass(c, force) {
      if (force) classes.add(c);
      else classes.delete(c);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "id") el.id = String(v);
    },
    getAttribute(k) { return attrs.get(k); },
    setCssProps() {},
    setText(t) { el.text = String(t); },
    empty() { children.length = 0; },
    remove() { el.removed = (el.removed || 0) + 1; },
    focus() {},
    contains() { return false; },
    querySelector() { return null; },
    getBoundingClientRect() { return { left: 10, top: 20, right: 46, bottom: 56, width: 36, height: 36 }; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (list) listeners.set(type, list.filter((f) => f !== fn));
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    createEl(childTag, opts = {}) {
      const child = createMockElement(childTag);
      if (opts.cls) child.addClass(opts.cls);
      if (opts.text) child.setText(opts.text);
      if (opts.attr) {
        for (const [k, v] of Object.entries(opts.attr)) child.setAttribute(k, v);
      }
      children.push(child);
      return child;
    },
    createDiv(opts) {
      return el.createEl("div", typeof opts === "string" ? { cls: opts } : opts);
    },
    createSpan(opts) {
      return el.createEl("span", typeof opts === "string" ? { cls: opts } : opts);
    },
  };
  return el;
}

// 1. SyncDashboard preferences, sync guards, render vault dedupe, checklist navigation, and dispose idempotency
{
  let started = 0;
  let opened = 0;
  let disposed = 0;
  let actions;
  let frame;
  let display;
  let isMobile = true;
  const listeners = new Set();
  const navigatedTabs = [];
  const statusItems = [];

  const { SyncDashboard, readPreferences, canStartSync } = loadTsModule("src/lib/ui/dashboard.ts", {
    mocks: {
      obsidian: {
        Modal: class { open() { opened++; } close() {} },
        Platform: { get isMobile() { return isMobile; } },
        setIcon() {},
      },
      "../../i18n/lang": { $: key => key },
      "../sync/operator": { startupSync: () => started++ },
      "../../views/conflict-list-modal": { ConflictListModal: class { open() {} } },
      "./floating": {
        mountStatusControls: (app, options) => {
          actions = options;
          return { dispose() { disposed++; }, update(state) { display = state; } };
        },
      },
    },
  });

  for (const invalid of [null, 42, true, "sync", { action: "pushFull", floating: "true", log: true }]) {
    const prefs = readPreferences(invalid);
    assert.equal(prefs.floating, false);
    assert.equal(prefs.panel, false);
    assert.equal(prefs.sync, false);
    assert.equal(prefs.action, "popup");
    assert.equal("log" in prefs, false, "redundant desktop log shortcut preference should not exist");
  }

  const win = {
    requestAnimationFrame(cb) { frame = cb; return 1; },
    cancelAnimationFrame() { frame = null; },
  };
  let localVaultName = "SharedVault";
  const plugin = {
    app: {
      loadLocalStorage() { return null; },
      saveLocalStorage(key, value) { assert.equal(value.apiToken, undefined); },
      vault: { getName: () => localVaultName },
      workspace: { containerEl: { win } },
    },
    addCommand() {},
    addStatusBarItem() {
      const item = createMockElement("div");
      statusItems.push(item);
      return item;
    },
    activateLogView() {},
    activateSettings() {},
    settingTab: {
      navigateToTab(id) { navigatedTabs.push(id); },
    },
    websocket: {
      isRegister: true, isAuth: false,
      addStatusListener(fn) { listeners.add(fn); },
      removeStatusListener(fn) { listeners.delete(fn); },
    },
    syncState: { conflictedPaths: new Set(), activeSyncContext: null },
    settings: { syncEnabled: true, configSyncEnabled: false, vault: "SharedVault", api: "", apiToken: "" },
  };

  const dashboard = new SyncDashboard(plugin);
  assert.equal(actions, undefined, "floating controls default to off");
  assert.equal(frame, undefined, "no idle rendering without controls");
  dashboard.configure({ floating: true, action: "sync" });
  actions.activate();
  assert.equal(started, 0);
  assert.equal(opened, 1, "disconnected devices are guided to setup");
  plugin.websocket.isAuth = true;
  actions.activate();
  assert.equal(started, 1);
  plugin.syncState.activeSyncContext = "pending";
  actions.activate();
  assert.equal(started, 1);
  plugin.syncState.activeSyncContext = null;
  plugin.isSyncing = true;
  dashboard.setProgress(46, "upload");
  frame();
  assert.equal(display.progress, 46);
  assert.equal(canStartSync(plugin), false);
  plugin.isSyncing = false;
  plugin.settings.syncEnabled = false;
  assert.equal(canStartSync(plugin), false);
  plugin.settings.configSyncEnabled = true;
  assert.equal(canStartSync(plugin), true);
  plugin.websocket.isRegister = false;
  assert.equal(canStartSync(plugin), false);

  // Desktop status bar shortcuts reuse a single container instead of leaking new status bar items
  isMobile = false;
  dashboard.configure({ panel: true, sync: true });
  assert.equal(statusItems.length, 1, "first desktop shortcut enable creates one status bar item");
  assert.equal(statusItems[0].classList.contains("fns-hidden"), false);
  assert.equal(statusItems[0].children.length, 2, "only panel and sync shortcuts are rendered");
  dashboard.configure({ panel: false, sync: false });
  assert.equal(statusItems.length, 1, "disabling shortcuts hides rather than removing container");
  assert.equal(statusItems[0].classList.contains("fns-hidden"), true);
  assert.equal(statusItems[0].children.length, 0);
  dashboard.configure({ panel: true });
  assert.equal(statusItems.length, 1, "re-enabling shortcuts reuses the same status bar item");
  assert.equal(statusItems[0].classList.contains("fns-hidden"), false);
  assert.equal(statusItems[0].children.length, 1);

  // Dashboard render deduplicates identical local/remote vault names and delegates checklist nav to navigateToTab
  let closedCount = 0;
  const root = createMockElement("div");
  plugin.getCompletedTasks = () => 3;
  plugin.getTotalTasks = () => 8;
  const controls = createMockElement("div");
  dashboard.renderSections(controls);
  const cells = controls.children[0].children;
  assert.equal(cells.length, 4);
  assert.ok(cells.every(cell => cell.children.length === 2));
  cells[1].children[0].onclick();
  assert.equal(cells[1].children[0].getAttribute("aria-pressed"), "false");
  const popup = createMockElement("div");
  dashboard.render(popup, () => {}, true)();
  assert.equal(popup.children[0].children[3].hidden, true);
  assert.equal(popup.children[0].children[4].hidden, false);
  const updateView = dashboard.render(root, () => { closedCount++; }, false);
  updateView();
  const body = root.children[0];
  const conflictButton = body.children[5].children[3];
  assert.equal(conflictButton.disabled, true);
  plugin.syncOutbox = { attachmentConflicts: () => [{ path: "a.png" }] };
  updateView();
  assert.equal(conflictButton.disabled, false);
  plugin.syncState.conflictedPaths.add("b.md");
  updateView();
  assert.equal(body.children[0].text, "ui.menu.conflicts · 2");
  plugin.syncState.conflictedPaths.clear();
  delete plugin.syncOutbox;
  updateView();
  assert.equal(conflictButton.disabled, true);
  const detail = body.children[2];
  assert.equal(detail.text, "ui.tools.device · SharedVault", "identical local and remote vault names should be deduplicated");
  localVaultName = "LocalVault";
  plugin.settings.vault = "RemoteVault";
  updateView();
  assert.equal(detail.text, "ui.tools.device · LocalVault · RemoteVault", "distinct local and remote vault names should both appear");

  assert.equal(body.children[3].hidden, false);
  assert.match(body.children[3].text, /3 \/ 8/);
  const guide = body.children[6];
  const navContainer = guide.children[3];
  assert.equal(navContainer.children.length, 3);
  navContainer.children[0].onclick();
  navContainer.children[2].onclick();
  assert.deepEqual(navigatedTabs, ["REMOTE", "DISPLAY"], "checklist buttons should call settingTab.navigateToTab");
  assert.equal(closedCount, 2);

  // dispose() is idempotent and guards subsequent configure/refresh/setProgress
  dashboard.refresh();
  dashboard.dispose();
  assert.equal(frame, null);
  assert.equal(listeners.size, 0);
  assert.equal(disposed, 1);
  assert.equal(statusItems[0].removed, 1);

  dashboard.dispose();
  assert.equal(disposed, 1, "second dispose() call must be a no-op");
  assert.equal(statusItems[0].removed, 1, "second dispose() must not remove status bar item again");
  dashboard.configure({ floating: true, panel: true });
  dashboard.setProgress(90, "after-dispose");
  dashboard.refresh();
  assert.equal(frame, null, "post-dispose configure/refresh must not schedule work");
}

// 2. Floating button conflict warning icon persistence & setPointerCapture resilience
{
  const appliedIcons = [];
  const scheduledTimers = [];
  const body = createMockElement("body");
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    body,
    activeElement: null,
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type) { docListeners.delete(type); },
  };
  const win = {
    innerWidth: 400,
    innerHeight: 800,
    setTimeout(fn, ms) {
      const id = scheduledTimers.length + 1;
      scheduledTimers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const timer = scheduledTimers.find((t) => t.id === id);
      if (timer) timer.cleared = true;
    },
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type) { winListeners.delete(type); },
  };

  const { mountStatusControls } = loadTsModule("src/lib/ui/floating.ts", {
    mocks: {
      obsidian: { setIcon: (_el, icon) => appliedIcons.push(icon) },
      "../../i18n/lang": { $: (k) => k },
    },
  });

  const controls = mountStatusControls({
    loadLocalStorage: () => null,
    saveLocalStorage: () => {},
    workspace: { containerEl: { doc, win } },
  }, {
    activate: () => {},
    clickOpensPopup: () => true,
    renderPopup: () => () => {},
  });

  // Persistent conflict warning must keep git-merge icon without scheduling a 1s logo revert
  controls.update({ icon: "git-merge", label: "Conflicts · 2", tone: "warning" }, true, "Quick actions");
  assert.deepEqual(appliedIcons, ["git-merge"]);
  assert.equal(scheduledTimers.length, 0, "conflict warning must not schedule a timer to overwrite git-merge with wifi");
  const ball = body.children[0];
  assert.equal(ball.dataset.tone, "warning");
  assert.equal(ball.classList.contains("is-idle"), false);

  // Synthetic pointerdown whose setPointerCapture throws must not crash
  ball.setPointerCapture = () => { throw new Error("NotFoundError"); };
  assert.doesNotThrow(() => {
    ball.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 99, clientX: 10, clientY: 20 });
  }, "setPointerCapture failure must be caught safely");

  // Idempotent dispose
  controls.dispose();
  const removedCount = ball.removed;
  controls.dispose();
  assert.equal(ball.removed, removedCount, "floating controls dispose() should be idempotent");
  controls.update({ icon: "wifi", label: "Connected", tone: "idle" }, true, "Quick actions");
  assert.deepEqual(appliedIcons, ["git-merge"], "post-dispose update() must be ignored");
}

// 3. activateLogView(true) ("View failures") must NOT collapse an already-open Sync Log sidebar
{
  const sourcePath = path.resolve(import.meta.dirname, "..", "src", "main.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let onlyFailedRequests = 0;
  const stub = new Proxy(function () {}, {
    get: (_t, k) => k === "prototype" ? {} : stub,
    apply: () => stub,
    construct: () => ({}),
  });
  const mod = { exports: {} };
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    window: {},
    require: (id) => {
      if (id === "obsidian") {
        return { Plugin: class {}, Platform: {}, Notice: class {}, normalizePath: (x) => x, moment: stub };
      }
      if (id.includes("sync_log_manager")) {
        return {
          SyncLogManager: {
            getInstance: () => ({
              requestOnlyFailedFilter: () => { onlyFailedRequests++; },
            }),
          },
        };
      }
      return new Proxy({}, { get: (_, k) => k === "__esModule" ? false : stub });
    },
  }, { filename: sourcePath });

  const { activateLogView } = mod.exports.default.prototype;
  const leaf = { view: { containerEl: { isShown: () => true } } };
  let collapsed = 0;
  let expanded = 0;
  let revealed = 0;
  const events = [];
  const fakePlugin = {
    app: {
      workspace: {
        rightSplit: {
          collapsed: false,
          collapse() { collapsed++; },
          expand() { expanded++; },
        },
        getLeavesOfType: () => [leaf],
        revealLeaf() { revealed++; },
        trigger(ev) { events.push(ev); },
      },
    },
  };

  await activateLogView.call(fakePlugin, true);
  assert.equal(onlyFailedRequests, 1, "View failures should request failed-only filter");
  assert.deepEqual(events, ["fns:log-view-set-only-failed"]);
  assert.equal(collapsed, 0, "View failures must NOT collapse an already-open Sync Log sidebar");
  assert.equal(revealed, 1, "View failures should reveal the open log leaf");
  assert.equal(expanded, 1, "View failures should keep right sidebar expanded");

  await activateLogView.call(fakePlugin);
  assert.equal(collapsed, 1, "normal log toggle should still collapse when already visible");
}

// 4. SettingTab.navigateToTab() & Display tab opt-in ordering + visibility
{
  const loader = createTsLoader({
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
    globals: { window: { setTimeout, clearTimeout, requestAnimationFrame: (cb) => { cb(); return 1; }, cancelAnimationFrame: () => {} } },
    mocks: {
      obsidian: {
        App: class {},
        Component: class { load() {} unload() {} },
        PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = null; } },
        Setting: class {},
        SearchComponent: class {},
        MarkdownRenderer: { render: () => Promise.resolve() },
        Platform: { isMobile: false, isTablet: false, isDesktopApp: true, isMacOS: false },
        setIcon: () => {},
        requestUrl: async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0) }),
        moment: { locale: () => "en" },
      },
      "react/jsx-runtime": { jsx: () => null, jsxs: () => null, Fragment: Symbol("Fragment") },
      "react-dom/client": { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
      fflate: { unzipSync: () => ({}) },
      "src/views/settings-view": { SettingsView: () => null, SupportView: () => null },
      "src/views/share-manage-modal": { ShareManageModal: class {} },
      "src/views/debug-log-modal": { DebugLogModal: class {} },
      "src/views/confirm-modal": { ConfirmModal: class {} },
      "src/views/rule-editor-modal": { RuleEditorModal: class {} },
      "src/views/rule-editor": { RuleEditor: class {} },
      "src/lib/settings/setting_modals": { InputModal: class {}, VaultNameModal: class {} },
      "src/lib/settings/vault_name": { updateVaultName: async () => {} },
      "src/lib/utils/helpers": { debounce: (fn) => fn, parseRules: () => [], getPluginDir: () => "", showSyncNotice: () => {}, dump: () => {}, dumpError: () => {} },
      "src/lib/utils/sync_diagnostics": { copySyncDiagnostics: async () => true },
      "src/lib/sync/operator": { resetSettingSyncTime: async () => {}, rebuildAllHashes: async () => {}, clearAllHashes: async () => {} },
    },
  });

  const { SettingTab } = loader.load("src/setting.tsx");
  const { getDisplaySettingDefinitions } = loader.load("src/lib/settings/tab_display.ts");

  let settingOpened = 0;
  let openedTabId = null;
  const tab = new SettingTab(
    {
      vault: { configDir: ".obsidian" },
      setting: {
        open() { settingOpened++; },
        openTabById(id) { openedTabId = id; },
      },
    },
    { manifest: { id: "fast-note-sync" } },
  );

  let searchInputValue = "token";
  let syncCalls = 0;
  tab.activeTab = "GENERAL";
  tab.searchQuery = "token";
  tab.searchComponent = { setValue(v) { searchInputValue = v; } };
  tab.declarativeMounted = true;
  tab.syncDeclarativeView = () => { syncCalls++; };

  tab.navigateToTab("REMOTE");
  assert.equal(tab.activeTab, "REMOTE");
  assert.equal(tab.searchQuery, "");
  assert.equal(searchInputValue, "", "navigateToTab should clear live searchComponent input");
  assert.equal(settingOpened, 1);
  assert.equal(openedTabId, "fast-note-sync");
  assert.equal(syncCalls, 1, "navigateToTab should force syncDeclarativeView even when Settings is already open");

  // Legacy already-open fallback triggers refresh()
  let refreshCalls = 0;
  tab.declarativeMounted = false;
  tab.containerEl = { isConnected: true };
  tab.refresh = () => { refreshCalls++; };
  tab.navigateToTab("DISPLAY");
  assert.equal(tab.activeTab, "DISPLAY");
  assert.equal(refreshCalls, 1, "navigateToTab should force refresh() in legacy mode when already open");

  // Display settings order, conditional action visibility, and no duplicate desktop log toggle
  const prefs = { floating: false, panel: false, sync: false, action: "popup" };
  let refreshStateCalls = 0;
  const displayCtx = {
    app: { vault: { configDir: ".obsidian" } },
    plugin: {
      settings: { isShowNotice: true, mobileToastTop: 110, showShareIcon: true, showUpgradeBadge: true, showSyncIndicator: false, showConcurrencyIndicator: true, showVersionInfo: false, mobileStatusDotPosition: "top-right" },
      dashboard: {
        preferences: prefs,
        configure(change) { Object.assign(prefs, change); },
      },
    },
    refreshState() { refreshStateCalls++; },
    setDescWithBreaks() {},
    bindDeclarativeRow() {},
  };

  const displayDefs = getDisplaySettingDefinitions(displayCtx);
  const ids = displayDefs.map((d) => d.id);
  assert.equal(ids.includes("display-dashboard-log"), false, "duplicate desktop log shortcut must be removed");

  const noticeIdx = ids.indexOf("display-show-notice");
  const dotPosIdx = ids.indexOf("display-mobile-status-dot-pos");
  const floatingIdx = ids.indexOf("display-dashboard-floating");
  const actionIdx = ids.indexOf("display-dashboard-action");
  const panelIdx = ids.indexOf("display-dashboard-panel");
  const syncIdx = ids.indexOf("display-dashboard-sync");
  assert.ok(noticeIdx >= 0 && dotPosIdx > noticeIdx);
  assert.ok(floatingIdx > dotPosIdx, "opt-in floating toggle must appear below existing Display settings");
  assert.ok(actionIdx > floatingIdx && panelIdx > actionIdx && syncIdx > panelIdx);

  const actionDef = displayDefs[actionIdx];
  assert.equal(actionDef.visible(), false, "Single-click action dropdown should be hidden when floating button is OFF");

  // Simulate toggling floating ON through the rendered setting definition
  let onChangeHandler;
  const mockSetting = {
    settingEl: createMockElement("div"),
    setClass() { return this; },
    addToggle(cb) {
      cb({
        setValue() { return this; },
        onChange(fn) { onChangeHandler = fn; return this; },
      });
      return this;
    },
  };
  displayDefs[floatingIdx].render(mockSetting);
  onChangeHandler(true);
  assert.equal(prefs.floating, true);
  assert.equal(refreshStateCalls, 1, "toggling floating button must call ctx.refreshState()");
  assert.equal(actionDef.visible(), true, "Single-click action dropdown should be visible when floating button is ON");
}

console.log("dashboard tests passed");
