// Regression tests for mobile menu-bar header status icon injection (Obsidian 1.16+ iOS native chrome).
// 移动端顶栏同步菜单图标注入回归测试（兼容 Obsidian 1.16+ iOS 原生顶栏）。
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadTsModule } from "./helpers/load_ts.mjs";


const noop = () => {};

/**
 * Creates a minimal fake DOM element supporting class, attribute, child, and selector operations.
 * 创建支持类名、属性、子节点与基础选择器查询的最小模拟 DOM 元素。
 */
function createFakeEl(tag = "div", cls = "") {
  const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
  const attrs = new Map();
  const children = [];
  let parent = null;

  const matches = (el, sel) => {
    const parts = sel.trim().split(/\s+/);
    const last = parts[parts.length - 1];
    if (last.startsWith(".")) {
      return el.classes.has(last.slice(1));
    }
    return false;
  };

  const collect = (node, sel, out) => {
    for (const child of node.children) {
      if (sel.includes(" ")) {
        const [ancestorSel, descSel] = sel.split(/\s+/, 2);
        if (matches(child, ancestorSel)) {
          collect(child, descSel, out);
        } else {
          collect(child, sel, out);
        }
      } else {
        if (matches(child, sel)) out.push(child);
        collect(child, sel, out);
      }
    }
  };

  const el = {
    tag,
    classes,
    attrs,
    children,
    onclick: null,
    removed: false,
    get parent() {
      return parent;
    },
    set parent(p) {
      parent = p;
    },
    addClass(...names) {
      for (const name of names) {
        for (const part of String(name).split(/\s+/).filter(Boolean)) {
          classes.add(part);
        }
      }
    },
    removeClass(...names) {
      for (const name of names) classes.delete(name);
    },
    toggleClass(name, active) {
      if (active) classes.add(name);
      else classes.delete(name);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (child.parent) child.remove();
      child.parent = el;
      child.removed = false;
      children.push(child);
      return child;
    },
    prepend(child) {
      if (child.parent) child.remove();
      child.parent = el;
      child.removed = false;
      children.unshift(child);
      return child;
    },
    createEl(childTag, opts = {}) {
      const child = createFakeEl(childTag, opts.cls || "");
      if (opts.attr) {
        for (const [k, v] of Object.entries(opts.attr)) child.setAttribute(k, v);
      }
      return el.appendChild(child);
    },
    createDiv(childCls = "") {
      return el.createEl("div", { cls: childCls });
    },
    empty() {
      for (const c of children) {
        c.parent = null;
        c.removed = true;
      }
      children.length = 0;
    },
    remove() {
      if (parent) {
        const idx = parent.children.indexOf(el);
        if (idx >= 0) parent.children.splice(idx, 1);
        parent = null;
      }
      el.removed = true;
    },
    querySelectorAll(sel) {
      const out = [];
      collect(el, sel, out);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    closest() {
      return null;
    },
    addEventListener: noop,
  };

  return el;
}

function loadMenuManager({ isMobile = true, isMacOS = false, activeDoc } = {}) {
  const setIconCalls = [];
  const createdMenus = [];

  class FakeMenuItem {
    constructor() {
      this.title = "";
      this.icon = "";
      this.dom = createFakeEl("div", "menu-item");
      this.titleEl = createFakeEl("div", "menu-item-title");
      this.titleEl.createSpan = (opts = {}) => this.titleEl.createEl("span", opts);
    }
    setIcon(icon) {
      this.icon = icon;
      return this;
    }
    setTitle(title) {
      this.title = title;
      return this;
    }
    setChecked() {
      return this;
    }
    onClick(cb) {
      this._onClick = cb;
      return this;
    }
  }

  class FakeMenu {
    constructor() {
      this.items = [];
      this.parentEl = null;
      this.shownAtMouseEvent = null;
      this.shownAtPosition = null;
      this.shownDoc = null;
      createdMenus.push(this);
    }
    addItem(cb) {
      const item = new FakeMenuItem();
      cb(item);
      this.items.push(item);
      return this;
    }
    addSeparator() {
      return this;
    }
    setParentElement(el) {
      this.parentEl = el;
      return this;
    }
    showAtMouseEvent(evt) {
      this.shownAtMouseEvent = evt;
    }
    showAtPosition(pos, doc) {
      this.shownAtPosition = pos;
      this.shownDoc = doc;
    }
    hide() {}
  }

  const menuMod = loadTsModule("src/lib/ui/menu_manager.ts", {
    globals: {
      activeDocument: activeDoc ?? createFakeEl("document"),
      window: { setTimeout: () => 1, clearTimeout: noop },
      MutationObserver: class {
        observe() {}
      },
    },
    mocks: (id) => {
      if (id === "obsidian") {
        return {
          Menu: FakeMenu,
          MenuItem: FakeMenuItem,
          setIcon: (el, icon) => {
            setIconCalls.push({ el, icon });
          },
          Platform: { isMobile, isMacOS },
          WorkspaceLeaf: class {},
          normalizePath: (p) => p,
          Notice: class {},
        };
      }
      if (
        id.includes("sync/operator") ||
        id.includes("history-modal") ||
        id.includes("share-modal") ||
        id.includes("recycle-bin-modal") ||
        id.includes("about-modal") ||
        id.includes("status_bar_manager") ||
        id.includes("sync_log_manager") ||
        id.includes("conflict_manager")
      ) {
        return {};
      }
      if (id.includes("i18n/lang")) return { $: (k) => k };
      if (id.includes("utils/helpers")) return { showSyncNotice: noop };
      return undefined;
    },
  });
  return { MenuManager: menuMod.MenuManager, setIconCalls, createdMenus };
}

test("updateMobileHeaderIcon uses ItemView.addAction and recreates only when icon changes", () => {
  const activeDoc = createFakeEl("document");
  const { MenuManager } = loadMenuManager({ isMobile: true, activeDoc });

  const leafContent = createFakeEl("div", "workspace-leaf-content");
  const viewActions = leafContent.createDiv("view-actions");
  const addActionCalls = [];

  const leaf = {
    view: {
      containerEl: leafContent,
      addAction(icon, title, cb) {
        const btn = viewActions.createEl("button", {
          cls: "clickable-icon view-action",
          attr: { "aria-label": title },
        });
        viewActions.prepend(btn);
        addActionCalls.push({ icon, title, cb, btn });
        return btn;
      },
    },
  };

  const plugin = {
    settings: {
      mobileStatusDotPosition: "menu-bar",
      showUpgradeBadge: false,
      concurrencyControlEnabled: false,
      showConcurrencyIndicator: false,
    },
    versionManager: {
      validateAndRefreshTags: noop,
      hasNewVersion: () => false,
    },
    app: {
      workspace: {
        iterateRootLeaves: (cb) => cb(leaf),
      },
    },
  };

  const mm = new MenuManager(plugin);
  const menuEvents = [];
  mm.showRibbonMenu = (e) => menuEvents.push(e);

  // First injection: connected -> wifi
  // 首次注入：已连接 -> wifi
  mm.updateMobileHeaderIcon(true);
  assert.equal(addActionCalls.length, 1);
  assert.equal(addActionCalls[0].icon, "wifi");
  assert.equal(addActionCalls[0].title, "ui.menu.ribbon_title");
  const firstBtn = addActionCalls[0].btn;
  assert.equal(firstBtn.classes.has("fns-status-action"), true);
  assert.equal(firstBtn.classes.has("fns-ribbon-container"), true);
  assert.equal(firstBtn.getAttribute("data-fns-icon"), "wifi");
  assert.ok(firstBtn.querySelector(".fns-ribbon-badge"));

  // Clicking the addAction callback triggers showRibbonMenu
  // 点击回调应触发 showRibbonMenu
  const fakeEvent = { type: "click" };
  addActionCalls[0].cb(fakeEvent);
  assert.deepEqual(menuEvents, [fakeEvent]);

  // Same status again: must NOT recreate button (no native bar flicker)
  // 相同状态重复调用：不应重建按钮，避免原生顶栏闪烁
  mm.updateMobileHeaderIcon(true);
  assert.equal(addActionCalls.length, 1);
  assert.equal(firstBtn.removed, false);

  // Status changed to disconnected: old button removed, new addAction("wifi-off") called
  // 连接状态变为断开：移除旧按钮并重新调用 addAction("wifi-off")
  mm.updateMobileHeaderIcon(false);
  assert.equal(firstBtn.removed, true);
  assert.equal(addActionCalls.length, 2);
  assert.equal(addActionCalls[1].icon, "wifi-off");
  assert.equal(addActionCalls[1].btn.getAttribute("data-fns-icon"), "wifi-off");
  assert.equal(viewActions.querySelectorAll(".fns-status-action").length, 1);
});

test("updateMobileHeaderIcon falls back to DOM injection when view has no addAction", () => {
  const activeDoc = createFakeEl("document");
  const { MenuManager, setIconCalls } = loadMenuManager({ isMobile: true, activeDoc });

  const leafContent = createFakeEl("div", "workspace-leaf-content");
  const viewActions = leafContent.createDiv("view-actions");
  const leaf = { view: { containerEl: leafContent } };

  const plugin = {
    settings: { mobileStatusDotPosition: "menu-bar", showUpgradeBadge: false },
    versionManager: { validateAndRefreshTags: noop, hasNewVersion: () => false },
    app: { workspace: { iterateRootLeaves: (cb) => cb(leaf) } },
  };

  const mm = new MenuManager(plugin);
  mm.updateMobileHeaderIcon(false);
  assert.equal(viewActions.querySelectorAll(".fns-status-action").length, 1);
  assert.equal(setIconCalls.length, 1);
  assert.equal(setIconCalls[0].icon, "wifi-off");

  // Same status is skipped
  // 相同状态跳过重复渲染
  mm.updateMobileHeaderIcon(false);
  assert.equal(setIconCalls.length, 1);

  // Status toggle updates icon in place
  // 状态变更时更新图标
  mm.updateMobileHeaderIcon(true);
  assert.equal(setIconCalls.length, 2);
  assert.equal(setIconCalls[1].icon, "wifi");
  assert.equal(viewActions.querySelectorAll(".fns-status-action").length, 1);
});

test("cleanupMobileHeaderIcons removes buttons from root leaves even if activeDocument differs", () => {
  // Simulate iOS native settings sheet where activeDocument is NOT the workspace document
  // 模拟 iOS 原生设置页（activeDocument 指向设置页而非主工作区文档）
  const settingsSheetDoc = createFakeEl("document");
  const { MenuManager } = loadMenuManager({ isMobile: true, activeDoc: settingsSheetDoc });

  const leafContent = createFakeEl("div", "workspace-leaf-content");
  const viewActions = leafContent.createDiv("view-actions");
  const leaf = {
    view: {
      containerEl: leafContent,
      addAction(icon, title) {
        const btn = viewActions.createEl("button", {
          cls: "clickable-icon view-action",
          attr: { "aria-label": title },
        });
        return btn;
      },
    },
  };

  const plugin = {
    settings: { mobileStatusDotPosition: "menu-bar", showUpgradeBadge: false },
    versionManager: { validateAndRefreshTags: noop, hasNewVersion: () => false },
    app: { workspace: { iterateRootLeaves: (cb) => cb(leaf) } },
  };

  const mm = new MenuManager(plugin);
  mm.updateMobileHeaderIcon(true);
  assert.equal(viewActions.querySelectorAll(".fns-status-action").length, 1);

  mm.cleanupMobileHeaderIcons();
  assert.equal(viewActions.querySelectorAll(".fns-status-action").length, 0);
});

test("MenuManager.init and layout-change inject mobile header icon in menu-bar mode", () => {
  const activeDoc = createFakeEl("document");
  const { MenuManager } = loadMenuManager({ isMobile: true, activeDoc });

  const listeners = new Map();
  const leafContent = createFakeEl("div", "workspace-leaf-content");
  const viewActions = leafContent.createDiv("view-actions");
  const addActionCalls = [];
  let leaves = [];

  const plugin = {
    settings: {
      mobileStatusDotPosition: "menu-bar",
      showUpgradeBadge: false,
      concurrencyControlEnabled: false,
      showConcurrencyIndicator: false,
    },
    manifest: { id: "fast-note-sync" },
    versionManager: { validateAndRefreshTags: noop, hasNewVersion: () => false },
    addStatusBarItem: () => createFakeEl("div"),
    registerEvent: noop,
    addCommand: noop,
    app: {
      workspace: {
        getActiveFile: () => null,
        iterateRootLeaves: (cb) => leaves.forEach(cb),
        on: (event, cb) => {
          listeners.set(event, cb);
          return {};
        },
      },
    },
  };

  const mm = new MenuManager(plugin);
  mm.init();
  assert.equal(addActionCalls.length, 0);

  // Leaf mounts later and triggers layout-change
  // 叶子稍后挂载并触发 layout-change
  leaves = [
    {
      view: {
        containerEl: leafContent,
        addAction(icon, title) {
          const btn = viewActions.createEl("button", {
            cls: "clickable-icon view-action",
            attr: { "aria-label": title },
          });
          addActionCalls.push({ icon, title, btn });
          return btn;
        },
      },
    },
  ];
  listeners.get("layout-change")?.();
  assert.equal(addActionCalls.length, 1);
  assert.equal(addActionCalls[0].icon, "wifi-off");
});

function createRibbonMenuPlugin({ nativeMenus, pluginNew = true, serverNew = false, showVersionInfo = true, nativeChrome = false } = {}) {
  const leafContent = createFakeEl("div", "workspace-leaf-content");
  leafContent.ownerDocument = {
    body: {
      classList: {
        contains: (cls) => nativeChrome && cls === "has-native-chrome",
      },
    },
  };
  return {
    manifest: { id: "fast-note-sync", version: "2.5.1" },
    settings: { showVersionInfo },
    isSyncing: false,
    currentSyncType: null,
    syncState: { activeSyncContext: null, conflictedPaths: new Set() },
    websocket: { isRegister: true, isAuth: false },
    shareIndicatorManager: { getSharedCount: () => 0, isFilterActive: false },
    localStorageManager: { getMetadata: () => "2.5.2" },
    versionManager: {
      isPluginNew: () => pluginNew,
      isServerNew: () => serverNew,
      getVersionData: () => ({ server: { current: "3.7.2" } }),
    },
    app: {
      vault: {
        getConfig: (key) => (key === "nativeMenus" ? nativeMenus : undefined),
      },
      workspace: {
        iterateRootLeaves: (cb) => cb({ view: { containerEl: leafContent } }),
      },
    },
  };
}

test("showRibbonMenu appends text up-arrow for version upgrades in native menu mode (desktop & iOS)", () => {
  // 1. Desktop macOS with nativeMenus enabled
  // 1. 桌面端 macOS 开启原生菜单
  const desktopNative = loadMenuManager({ isMobile: false, isMacOS: true });
  const mmDesktopNative = new desktopNative.MenuManager(
    createRibbonMenuPlugin({ nativeMenus: true, pluginNew: true, serverNew: true })
  );
  mmDesktopNative.showRibbonMenu();
  const desktopItems = desktopNative.createdMenus[0].items;
  const pluginItem = desktopItems.find((it) => it.title.startsWith("ui.menu.plugin:"));
  const serverItem = desktopItems.find((it) => it.title.startsWith("ui.menu.server:"));
  assert.equal(pluginItem.title, "ui.menu.plugin: v2.5.1 ↑");
  assert.equal(serverItem.title, "ui.menu.server: v3.7.2 ↑");
  assert.equal(pluginItem.titleEl.querySelector(".fns-menu-badge"), null);
  assert.equal(serverItem.titleEl.querySelector(".fns-menu-badge"), null);

  // 2. Mobile iOS with has-native-chrome enabled (pluginNew=true, serverNew=false)
  // 2. 移动端 iOS 开启原生界面（仅插件有更新）
  const activeDoc = createFakeEl("document");
  activeDoc.body = { classList: { contains: (cls) => cls === "has-native-chrome" } };
  const mobileNative = loadMenuManager({ isMobile: true, activeDoc });
  const mmMobileNative = new mobileNative.MenuManager(
    createRibbonMenuPlugin({ nativeChrome: true, pluginNew: true, serverNew: false })
  );
  mmMobileNative.showRibbonMenu();
  const mobileItems = mobileNative.createdMenus[0].items;
  const mobilePluginItem = mobileItems.find((it) => it.title.startsWith("ui.menu.plugin:"));
  const mobileServerItem = mobileItems.find((it) => it.title.startsWith("ui.menu.server:"));
  assert.equal(mobilePluginItem.title, "ui.menu.plugin: v2.5.1 ↑");
  assert.equal(mobileServerItem.title, "ui.menu.server: v3.7.2");
  assert.equal(mobilePluginItem.titleEl.querySelector(".fns-menu-badge"), null);
});

test("showRibbonMenu keeps DOM icon and red badge when native menus are disabled", () => {
  const desktopDom = loadMenuManager({ isMobile: false, isMacOS: true });
  const mmDesktopDom = new desktopDom.MenuManager(
    createRibbonMenuPlugin({ nativeMenus: false, pluginNew: true, serverNew: true })
  );
  mmDesktopDom.showRibbonMenu();
  const items = desktopDom.createdMenus[0].items;
  const pluginItem = items.find((it) => it.title.startsWith("ui.menu.plugin:"));
  const serverItem = items.find((it) => it.title.startsWith("ui.menu.server:"));
  assert.equal(pluginItem.title, "ui.menu.plugin: v2.5.1");
  assert.equal(serverItem.title, "ui.menu.server: v3.7.2");
  assert.ok(pluginItem.titleEl.querySelector(".fns-menu-badge"));
  assert.ok(serverItem.titleEl.querySelector(".fns-menu-badge"));
  assert.equal(
    desktopDom.setIconCalls.filter((c) => c.icon === "circle-arrow-up").length,
    2
  );
});

test("isUsingNativeMenu follows Obsidian platform defaults when nativeMenus config is unset", () => {
  const macDefault = loadMenuManager({ isMobile: false, isMacOS: true });
  const mmMac = new macDefault.MenuManager(createRibbonMenuPlugin({ nativeMenus: undefined }));
  assert.equal(mmMac.isUsingNativeMenu(), true);

  const winDefault = loadMenuManager({ isMobile: false, isMacOS: false });
  const mmWin = new winDefault.MenuManager(createRibbonMenuPlugin({ nativeMenus: undefined }));
  assert.equal(mmWin.isUsingNativeMenu(), false);

  const mobileClassic = loadMenuManager({ isMobile: true });
  const mmMobileClassic = new mobileClassic.MenuManager(createRibbonMenuPlugin({ nativeChrome: false }));
  assert.equal(mmMobileClassic.isUsingNativeMenu(), false);
});

test("showRibbonMenu anchors to .view-actions top-right on (0, 0) synthetic native-chrome click", () => {
  const mobile = loadMenuManager({ isMobile: true });
  const plugin = createRibbonMenuPlugin({ nativeChrome: true });
  const mm = new mobile.MenuManager(plugin);

  const ownerDoc = { defaultView: { innerWidth: 430 } };
  const viewActions = createFakeEl("div", "view-actions mod-raised");
  viewActions.getBoundingClientRect = () => ({ left: 281, top: 59, right: 418, bottom: 103, width: 137, height: 44 });
  const anchorBtn = createFakeEl("button", "clickable-icon view-action fns-status-action");
  anchorBtn.ownerDocument = ownerDoc;
  anchorBtn.closest = (sel) => (sel === ".view-actions" ? viewActions : null);
  anchorBtn.getBoundingClientRect = () => ({ left: 282, top: 59, right: 326, bottom: 102, width: 44, height: 43 });

  // Synthetic (0, 0) click forwarded by Obsidian 1.16 _navActions
  // Obsidian 1.16 _navActions 转发的 (0, 0) 合成点击
  mm.showRibbonMenu({ clientX: 0, clientY: 0 }, anchorBtn);
  const nativeMenu = mobile.createdMenus[0];
  assert.equal(nativeMenu.shownAtMouseEvent, null);
  assert.equal(nativeMenu.parentEl, anchorBtn);
  assert.deepEqual({ ...nativeMenu.shownAtPosition }, { x: 418, y: 59, overlap: true, left: true });
  assert.equal(nativeMenu.shownDoc, ownerDoc);

  // Close active menu, then test real mouse/touch click with valid coordinates
  // 关闭当前菜单，再测试带真实坐标的点击
  nativeMenu.hide();
  const realEvt = { clientX: 300, clientY: 80 };
  mm.showRibbonMenu(realEvt, anchorBtn);
  const realMenu = mobile.createdMenus[1];
  assert.equal(realMenu.shownAtMouseEvent, realEvt);
  assert.equal(realMenu.shownAtPosition, null);

  // Close active menu, then test left-side ribbon icon fallback without event
  // 关闭当前菜单，再测试左侧 ribbonIcon 无事件回退
  realMenu.hide();
  const desktopDoc = { defaultView: { innerWidth: 1200 } };
  mm.ribbonIcon = createFakeEl("div", "fns-ribbon-container");
  mm.ribbonIcon.ownerDocument = desktopDoc;
  mm.ribbonIcon.getBoundingClientRect = () => ({ left: 10, top: 40, right: 40, bottom: 80, width: 30, height: 40 });
  mm.showRibbonMenu();
  const ribbonMenu = mobile.createdMenus[2];
  assert.equal(ribbonMenu.parentEl, mm.ribbonIcon);
  assert.deepEqual({ ...ribbonMenu.shownAtPosition }, { x: 10, y: 80 });
});
