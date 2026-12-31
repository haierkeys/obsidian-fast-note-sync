import assert from "node:assert/strict";
import ts from "typescript";
import { createTsLoader } from "./helpers/load_ts.mjs";

/**
 * Loads SettingTab and setting helpers under a given Obsidian locale code (e.g., "zh-cn" or "en").
 * 在指定 Obsidian 语言区域代码（如 "zh-cn" 或 "en"）下加载 SettingTab 与设置辅助模块。
 */
function loadSettingsUnderLocale(localeCode, { isMobile = false, isTablet = false } = {}) {
  class MockComponent {
    loaded = false;
    load() {
      this.loaded = true;
    }
    unload() {
      this.loaded = false;
    }
  }

  class MockPluginSettingTab {
    constructor(app, plugin) {
      this.app = app;
      this.plugin = plugin;
      this.containerEl = null;
    }
  }

  class MockSetting {
    constructor(containerEl) {
      this.settingEl = createMockEl("setting-item");
      this.infoEl = createMockEl("setting-item-info");
      this.controlEl = createMockEl("setting-item-control");
      this.nameEl = createMockEl("setting-item-name");
      containerEl?.children?.push(this.settingEl);
    }
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    setClass() { return this; }
    addText() { return this; }
    addTextArea() { return this; }
    addToggle() { return this; }
    addDropdown() { return this; }
    addSlider() { return this; }
    addButton() { return this; }
  }

  const loader = createTsLoader({
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
    },
    globals: {
      window: {
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (cb) => {
          cb();
          return 1;
        },
        cancelAnimationFrame: () => {},
      },
    },
    mocks: {
      obsidian: {
        App: class {},
        Component: MockComponent,
        PluginSettingTab: MockPluginSettingTab,
        Setting: MockSetting,
        SearchComponent: class {},
        MarkdownRenderer: { render: () => Promise.resolve() },
        Platform: { isMobile, isTablet, isDesktopApp: !isMobile, isMacOS: false },
        setIcon: () => {},
        requestUrl: async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0) }),
        moment: { locale: () => localeCode },
      },
      "react/jsx-runtime": {
        jsx: () => null,
        jsxs: () => null,
        Fragment: Symbol("Fragment"),
      },
      "react-dom/client": {
        createRoot: () => ({ render: () => {}, unmount: () => {} }),
      },
      fflate: {
        unzipSync: () => ({}),
      },
      "src/views/settings-view": {
        SettingsView: () => null,
        SupportView: () => null,
      },
      "src/views/share-manage-modal": { ShareManageModal: class {} },
      "src/views/debug-log-modal": { DebugLogModal: class {} },
      "src/views/confirm-modal": { ConfirmModal: class {} },
      "src/views/rule-editor-modal": { RuleEditorModal: class {} },
      "src/views/rule-editor": { RuleEditor: class {} },
      "src/lib/settings/setting_modals": { InputModal: class {}, VaultNameModal: class {} },
      "src/lib/settings/vault_name": { updateVaultName: async () => {} },
      "src/lib/utils/helpers": {
        debounce: (fn) => fn,
        parseRules: () => [],
        getPluginDir: () => ".custom-cfg/plugins/fast-note-sync",
        showSyncNotice: () => {},
        dump: () => {},
        dumpError: () => {},
      },
      "src/lib/utils/sync_diagnostics": { copySyncDiagnostics: async () => true },
      "src/lib/sync/operator": {
        resetSettingSyncTime: async () => {},
        rebuildAllHashes: async () => {},
        clearAllHashes: async () => {},
      },
    },
  });

  const settingMod = loader.load("src/setting.tsx");
  const helpersMod = loader.load("src/lib/settings/setting_helpers.ts");
  return { ...settingMod, ...helpersMod };
}

function createMockEl(initialClass = "") {
  const classes = new Set(initialClass ? initialClass.split(/\s+/).filter(Boolean) : []);
  const el = {
    dataset: {},
    children: [],
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
    addClass: (...cs) => cs.forEach((c) => classes.add(c)),
    removeClass: (...cs) => cs.forEach((c) => classes.delete(c)),
    toggleClass: (c, force) => {
      if (force) classes.add(c);
      else classes.delete(c);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    createDiv: (cls = "") => createMockEl(cls),
    setText: () => {},
    empty: () => {},
    scrollIntoViewCalls: [],
    scrollIntoView(arg) {
      this.scrollIntoViewCalls.push(arg);
    },
  };
  return el;
}

function createMockPlugin(overrides = {}) {
  return {
    settings: {
      syncEnabled: true,
      configSyncEnabled: false,
      logEnabled: "off",
      api: "https://sync.example.com",
      apiToken: "token",
      vault: "MyVault",
      startupDelay: 500,
      offlineSyncStrategy: "",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      pdfSyncEnabled: true,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: true,
      cloudPreviewRemoteUrl: "",
      cloudPreviewAutoDeleteLocal: false,
      cloudPreviewDynamicAttachment: false,
      offlineDeleteSyncEnabled: false,
      syncUpdateDelay: 0,
      isShowNotice: true,
      manualSyncEnabled: false,
      readonlySyncEnabled: false,
      debugRemoteUrls: "",
      showVersionInfo: false,
      configSyncOtherDirs: "",
      networkLibrary: "requestUrl",
      autoPauseMinimized: false,
      sharedPaths: [],
      showShareIcon: true,
      updateSource: "github",
      mobileStatusDotPosition: "menu-bar",
      showUpgradeBadge: true,
      concurrencyControlEnabled: true,
      maxConcurrentUploads: 20,
      showConcurrencyIndicator: true,
      showSyncIndicator: false,
      autoRedirectEnabled: true,
      allowedRedirectDomains: "",
      wsPreProbeEnabled: true,
      mobileToastTop: 110,
      mobileBlurPauseEnabled: true,
      binarySyncLimitEnabled: true,
      protobufEnabled: true,
      noteSyncLimit: 20,
      attachmentSyncLimit: 50,
      hashSyncLimitEnabled: false,
      hashSyncLimit: 50000,
      largeFileNoticeShown: [],
      ...overrides,
    },
    localStorageManager: {
      getMetadata: () => "MacBook",
      setMetadata: () => {},
      clearSyncTime: () => {},
    },
    websocket: {
      sendClientInfo: () => {},
      isAuth: true,
    },
    getCommandHotkey: () => "Mod+Shift+Q",
    setCommandHotkey: async () => {},
    saveSettings: async () => {},
    saveAndReloadServices: async () => {},
  };
}

// 1. Test toPlainSearchDesc sanitization and ${configDir} substitution
{
  const { toPlainSearchDesc } = loadSettingsUnderLocale("zh-cn");
  const raw = "开启后，将同步 <b>${configDir}</b> 目录下的配置。<br />| 规则 | 说明 |\n| --- | --- |\n| `Folder1` | **精确**匹配 |";
  const cleaned = toPlainSearchDesc(raw, ".my-obsidian");
  assert.ok(cleaned.includes(".my-obsidian"), "should replace ${configDir}");
  assert.ok(!cleaned.includes("<b>") && !cleaned.includes("<br"), "should strip HTML tags");
  assert.ok(!cleaned.includes("---"), "should strip Markdown table dividers");
  assert.ok(!cleaned.includes("**") && !cleaned.includes("`"), "should strip Markdown inline markers");
  assert.ok(cleaned.includes("精确") && cleaned.includes("Folder1"), "should preserve inner text");
}

// 2. Test Chinese locale definitions structure, searchability, icon, and conditional visibility
{
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const app = { vault: { configDir: ".my-config" } };
  const plugin = createMockPlugin();
  const tab = new SettingTab(app, plugin);

  assert.equal(tab.icon, "wifi", "SettingTab sidebar icon should use plugin wifi icon");

  const defs = tab.getSettingDefinitions();
  assert.ok(defs.length > 8, "should have 1 shell header group + per-item tab groups");
  assert.equal(defs[0].id, "fns-shell-header");
  assert.equal(defs[0].items[0].searchable, false, "shell header should not be indexed in global search");

  const expectedTabs = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"];
  const seenTabOrder = [];
  const seenIds = new Set();
  const allSearchable = [];
  const groupsByItemId = new Map();

  for (const group of defs.slice(1)) {
    assert.equal(group.items.length, 1, `each item group ${group.id} should wrap a single item`);
    const matchedTab = expectedTabs.find((t) => group.cls.includes(`fns-declarative-tab-${t}`));
    assert.ok(matchedTab, `group ${group.id} must carry a valid tab class`);
    if (seenTabOrder.at(-1) !== matchedTab) {
      seenTabOrder.push(matchedTab);
    }

    const item = group.items[0];
    assert.ok(item.id && !seenIds.has(item.id), `item id should be non-empty and unique: ${item.id}`);
    seenIds.add(item.id);
    groupsByItemId.set(item.id, group);

    if (item.searchable !== false) {
      assert.ok(item.name && item.name.trim().length > 0, `searchable item ${item.id} must have a non-empty name`);
      if (typeof item.desc === "string") {
        assert.ok(!/<\/?[a-z]+/i.test(item.desc), `search desc of ${item.id} must not contain raw HTML`);
      }
      allSearchable.push(item);
    }
  }
  assert.deepEqual(seenTabOrder, expectedTabs, "should expose all 7 tabs in canonical order");

  // Verify custom blocks use bare groups while standard settings use item groups
  assert.ok(groupsByItemId.get("general-startup-delay").cls.includes("fns-declarative-item-group"));
  assert.ok(groupsByItemId.get("general-support-view").cls.includes("fns-declarative-bare-group"));
  assert.ok(groupsByItemId.get("remote-setup-panel").cls.includes("fns-declarative-bare-group"));

  // Verify Chinese locale text is indexed directly
  const startupItem = allSearchable.find((i) => i.id === "general-startup-delay");
  assert.ok(startupItem.name.includes("启动延迟"), `expected Chinese name, got: ${startupItem.name}`);
  const autoConfigItem = allSearchable.find((i) => i.id === "sync-auto-config");
  assert.ok(autoConfigItem.desc.includes(".my-config"), "should substitute vault configDir in search desc");
  const debugToolsItem = allSearchable.find((i) => i.id === "debug-tools");
  assert.ok(debugToolsItem.desc.includes("重建哈希") && debugToolsItem.desc.includes("清理同步缓存"));

  // Verify conditional visible predicates propagate to both group and item
  const cloudTypeLimitGroup = groupsByItemId.get("cloud-type-limit");
  assert.equal(cloudTypeLimitGroup.visible(), false);
  assert.equal(cloudTypeLimitGroup.items[0].visible(), false);
  plugin.settings.cloudPreviewEnabled = true;
  assert.equal(cloudTypeLimitGroup.visible(), true);
  assert.equal(cloudTypeLimitGroup.items[0].visible(), true);

  const httpWarnGroup = groupsByItemId.get("remote-http-warning");
  assert.equal(httpWarnGroup.visible(), false);
  plugin.settings.api = "http://insecure.local";
  assert.equal(httpWarnGroup.visible(), true);

  const logViewGroup = groupsByItemId.get("debug-log-view");
  assert.equal(logViewGroup.visible(), false);
  plugin.settings.logEnabled = "internal";
  assert.equal(logViewGroup.visible(), true);
}

// 3. Test English locale automatically indexes English names and descriptions
{
  const { SettingTab } = loadSettingsUnderLocale("en");
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, createMockPlugin());
  const defs = tab.getSettingDefinitions();
  const startupGroup = defs.find((g) => g.items?.[0]?.id === "general-startup-delay");
  assert.ok(/startup delay/i.test(startupGroup.items[0].name), `expected English name, got: ${startupGroup.items[0].name}`);
}

// 4. Test scrollIntoView auto-tab-switch on global search jump + cleanup restoration
{
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, createMockPlugin());
  tab.activeTab = "GENERAL";
  tab.searchQuery = "old-query";

  const mockGroupEl = createMockEl("setting-group fns-declarative-tab-group fns-declarative-tab-DEBUG");
  const mockSettingEl = createMockEl("setting-item");
  mockSettingEl.closest = () => mockGroupEl;
  const mockSetting = { settingEl: mockSettingEl };

  const unbind = tab.bindDeclarativeRow("DEBUG", mockSetting, { listEl: mockSettingEl });
  assert.equal(mockGroupEl.dataset.tabId, "DEBUG");
  assert.equal(tab.activeTab, "GENERAL");

  // Simulate Obsidian global search jumping to a setting row in DEBUG tab
  mockSettingEl.scrollIntoView({ behavior: "smooth", block: "center" });
  assert.equal(tab.activeTab, "DEBUG", "scrollIntoView should automatically switch activeTab to DEBUG");
  assert.equal(tab.searchQuery, "", "scrollIntoView jump should clear local in-tab search query");
  assert.equal(mockSettingEl.scrollIntoViewCalls.length, 1, "original scrollIntoView should still execute");

  // Cleanup restores original scrollIntoView
  unbind();
  tab.activeTab = "GENERAL";
  mockSettingEl.scrollIntoView({ block: "nearest" });
  assert.equal(tab.activeTab, "GENERAL", "unbound row should no longer switch tab");
  assert.equal(mockSettingEl.scrollIntoViewCalls.length, 2);
}

// 5. Test dual-compatibility refresh() and refreshState()
{
  const { SettingTab } = loadSettingsUnderLocale("zh-cn");
  const tab = new SettingTab({ vault: { configDir: ".obsidian" } }, createMockPlugin());

  // Legacy Obsidian (< 1.13.0): no update() or refreshDomState()
  let displayCalls = 0;
  tab.display = () => {
    displayCalls += 1;
  };
  tab.refresh();
  tab.refreshState();
  assert.equal(displayCalls, 2, "legacy mode should fall back to display()");

  // Modern Obsidian (>= 1.13.0): update() and refreshDomState() exist
  let updateCalls = 0;
  let refreshDomStateCalls = 0;
  tab.update = () => {
    updateCalls += 1;
  };
  tab.refreshDomState = () => {
    refreshDomStateCalls += 1;
  };
  tab.declarativeMounted = true;
  tab.refresh();
  tab.refreshState();
  assert.equal(updateCalls, 1, "declarative refresh() should invoke update()");
  assert.equal(refreshDomStateCalls, 1, "declarative refreshState() should invoke refreshDomState()");
  assert.equal(displayCalls, 2, "declarative mode should not invoke legacy display()");
}

// The narrow picker and the wide tab bar share selection, including after a search.
{
  const { SettingTab } = loadSettingsUnderLocale("en");
  const tab = new SettingTab({}, createMockPlugin());
  const buttons = [];
  const picker = { createEl() {} };
  const list = {
    createEl() {
      const button = { ...createMockEl(), createSpan() {}, setAttribute() {}, focus() { this.focused = true; } };
      buttons.push(button);
      return button;
    },
    addEventListener(k, fn) { this[k] = fn; },
    querySelector(selector) { return buttons.find(b => selector.includes(b.dataset.tabId)); },
  };
  const header = {
    createEl: () => picker,
    createDiv: () => list,
    querySelectorAll: () => buttons,
    querySelector: () => picker,
    win: { requestAnimationFrame: cb => cb() },
  };
  tab.activeTab = "GENERAL";
  tab.searchQuery = "server";
  tab.syncDeclarativeView = () => tab.updateHeaderSelection(header);
  tab.renderHeader({ createDiv: () => header }, true);
  assert.equal(picker.value, "");
  assert.equal(buttons[0].tabIndex, 0);
  picker.value = "SYNC";
  picker.onchange();
  assert.equal(tab.searchQuery, "");
  assert.equal(tab.activeTab, "SYNC");
  assert.equal(buttons[3].tabIndex, 0);
  for (const [key, expected] of [["End", "DEBUG"], ["ArrowRight", "GENERAL"], ["ArrowLeft", "DEBUG"], ["Home", "GENERAL"]]) {
    list.keydown({ key, preventDefault() {} });
    assert.equal(picker.value, expected);
    assert.equal(buttons.filter(b => b.tabIndex === 0).length, 1);
    assert.ok(buttons.find(b => b.dataset.tabId === expected).focused);
  }
}
