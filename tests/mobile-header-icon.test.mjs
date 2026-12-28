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

function loadMenuManager({ isMobile = true, activeDoc } = {}) {
  const setIconCalls = [];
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
          Menu: class {},
          MenuItem: class {},
          setIcon: (el, icon) => {
            setIconCalls.push({ el, icon });
          },
          Platform: { isMobile },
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
  return { MenuManager: menuMod.MenuManager, setIconCalls };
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
