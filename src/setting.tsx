import { setIcon, App, PluginSettingTab, Platform, SearchComponent, Component, type Setting, type SettingDefinitionGroup, type SettingDefinitionItem, type SettingGroup, } from "obsidian";
import type { Root } from "react-dom/client";

import { isCustomBlockDef, renderDescWithBreaks, renderRuleSetting, type SettingTabRenderContext, } from "./lib/settings/setting_helpers";
import { getShortcutSettingDefinitions, renderShortcutSettings } from "./lib/settings/tab_shortcut";
import { getGeneralSettingDefinitions, renderGeneralSettings } from "./lib/settings/tab_general";
import { getDisplaySettingDefinitions, renderDisplaySettings } from "./lib/settings/tab_display";
import { getRemoteSettingDefinitions, renderRemoteSettings } from "./lib/settings/tab_remote";
import { getDebugSettingDefinitions, renderDebugSettings } from "./lib/settings/tab_debug";
import { getCloudSettingDefinitions, renderCloudSettings } from "./lib/settings/tab_cloud";
import { getSyncSettingDefinitions, renderSyncSettings } from "./lib/settings/tab_sync";
import type { TabId } from "./lib/settings/setting_schema";
import { debounce } from "./lib/utils/helpers";
import type FastSync from "./main";
import { $ } from "./i18n/lang";


export type { PluginSettings, TabId } from "./lib/settings/setting_schema";
export { DEFAULT_SETTINGS } from "./lib/settings/setting_schema";
export { InputModal, VaultNameModal } from "./lib/settings/setting_modals";

const TAB_ORDER: TabId[] = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"];
const HIGHLIGHT_CLASS_RE = /flash|highlight|search-result|focus/i;

/**
 * Plugin settings tab shell managing layout, tab switching, search filtering, and mobile swipe gestures.
 * Supports Obsidian 1.13+ declarative global settings search while preserving the horizontal tab UI,
 * and falls back cleanly to legacy imperative display() on Obsidian < 1.13.0.
 * 插件设置面板外壳，负责布局、选项卡切换、搜索过滤与移动端滑动手势。
 * 在 Obsidian 1.13+ 上通过声明式 API 接入全局设置总搜索并保留原有横向 Tab 界面，在 < 1.13.0 上自动回退旧版 display()。
 */
export class SettingTab extends PluginSettingTab {
  plugin: FastSync;
  roots: Root[] = [];

  // Active tab (defaults to General).
  // 设置当前活动选项卡，默认为通用。
  activeTab: TabId = "GENERAL";
  searchQuery: string = "";
  headerScrollLeft: number = 0;

  // Cached DOM elements to avoid unnecessary re-renders.
  // 缓存结构，避免频繁重绘导致卡顿。
  private contentEl: HTMLElement | null = null;
  private searchComponent: SearchComponent | null = null;
  // Last rendered view mode (TabId or "SEARCH").
  // 用于记录上次渲染的模式（TabId 或 "SEARCH"）。
  private lastViewMode: string = "";

  private component: Component = new Component();
  private legacyCleanups: Array<() => void> = [];
  // Tracks whether Obsidian 1.13+ declarative mode is actively driving this tab.
  // 标记当前是否由 Obsidian 1.13+ 声明式模式驱动渲染。
  private declarativeMounted: boolean = false;

  /**
   * Creates the plugin settings tab instance.
   * 创建插件设置选项卡实例。
   * @param app Obsidian application instance / Obsidian 应用实例
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  constructor(app: App, plugin: FastSync) {
    super(app, plugin);
    this.plugin = plugin;
    // Use the plugin's primary icon in Obsidian's settings sidebar (Obsidian 1.11+, safe no-op on older versions).
    // 在 Obsidian 设置侧边栏中使用插件主图标（Obsidian 1.11+ 生效，旧版安全忽略）。
    (this as unknown as { icon?: string }).icon = "wifi";
  }

  /**
   * Returns declarative setting definitions for Obsidian 1.13+ global settings search and rendering.
   * Keeps all 7 tab groups visible to Obsidian's indexer and switches active tab via CSS classes.
   * 返回适用于 Obsidian 1.13+ 全局设置搜索与渲染的声明式设置定义。
   * 保持 7 个分类分组对索引器可见，通过 CSS 类控制当前激活选项卡的显示。
   * @returns Declarative setting definition items / 声明式设置项定义数组
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const ctx = this.getRenderContext();

    const shellHeaderGroup: SettingDefinitionGroup = {
      type: "group",
      id: "fns-shell-header",
      cls: "fns-declarative-shell-header",
      items: [
        {
          id: "fns-shell-search-and-tabs",
          name: "",
          searchable: false,
          render: (setting: Setting) => {
            this.declarativeMounted = true;
            setting.settingEl.addClass("fns-setting-custom-block", "fns-declarative-shell-row");
            setting.infoEl.addClass("fns-hidden");
            setting.controlEl.addClass("fns-hidden");

            const shellContainer = setting.settingEl.createDiv("fns-declarative-shell-container");
            this.renderSearch(shellContainer, true);
            this.renderHeader(shellContainer, true);

            const cleanups: Array<() => void> = [];

            // Attach mobile swipe gesture listeners onto the settings container.
            // 在移动端为设置容器挂载横向滑动切 Tab 监听。
            if (Platform.isMobile) {
              cleanups.push(this.attachSwipeListeners(this.containerEl, true));
            }

            // Observe highlight class changes on inactive tab items as a fallback for global search jump.
            // 监听非激活选项卡内设置项的高亮类名变化，作为全局搜索跳转切 Tab 的兜底机制。
            cleanups.push(this.observeSearchJumpHighlights(this.containerEl));

            // Sync initial tab visibility once Obsidian finishes appending sibling tab groups.
            // 在 Obsidian 完成同级分组挂载后同步初始选项卡显隐状态。
            this.syncDeclarativeView();
            const rafId = window.requestAnimationFrame(() => {
              this.syncDeclarativeView();
            });
            cleanups.push(() => window.cancelAnimationFrame(rafId));

            return () => {
              this.declarativeMounted = false;
              for (const fn of cleanups) {
                try {
                  fn();
                } catch {
                  // Ignore cleanup errors on detached nodes.
                  // 忽略已分离节点的清理异常。
                }
              }
            };
          },
        },
      ],
    };

    const tabEntries: Array<{ tabId: TabId; defs: ReturnType<typeof getGeneralSettingDefinitions> }> = [
      { tabId: "GENERAL", defs: getGeneralSettingDefinitions(ctx) },
      { tabId: "DISPLAY", defs: getDisplaySettingDefinitions(ctx) },
      { tabId: "REMOTE", defs: getRemoteSettingDefinitions(ctx) },
      { tabId: "SYNC", defs: getSyncSettingDefinitions(ctx) },
      { tabId: "SHORTCUT", defs: getShortcutSettingDefinitions(ctx) },
      { tabId: "CLOUD", defs: getCloudSettingDefinitions(ctx) },
      { tabId: "DEBUG", defs: getDebugSettingDefinitions(ctx) },
    ];

    // Wrap each setting item in its own SettingDefinitionGroup so Obsidian/themes render
    // individual cards matching the original FNS UI instead of merging a whole tab into one container.
    // Custom blocks (SupportView, SettingsView, toolbars, banners) use a bare group with no outer card chrome.
    // 将每个设置项包裹为独立的 SettingDefinitionGroup，以还原原版 FNS 每项独立卡片的视觉样式；
    // 自定义整块区域（赞助卡片、远端引导面板、工具按钮组、提示横幅）使用无外框的 bare 分组，避免双层卡片嵌套。
    const tabGroups: SettingDefinitionGroup[] = [];
    for (const { tabId, defs } of tabEntries) {
      for (const def of defs) {
        const variantCls = isCustomBlockDef(def) ? "fns-declarative-bare-group" : "fns-declarative-item-group";
        tabGroups.push({
          type: "group",
          id: `fns-group-${def.id ?? tabId}`,
          cls: `fns-declarative-tab-group fns-declarative-tab-${tabId} ${variantCls}`,
          ...(def.visible !== undefined ? { visible: def.visible } : {}),
          items: [def],
        });
      }
    }

    return [shellHeaderGroup, ...tabGroups];
  }

  /**
   * Unmounts React roots and unloads child components when the tab closes.
   * 选项卡关闭时卸载所有 React 根节点并释放子组件。
   */
  hide(): void {
    this.unmountRoots();
    this.component.unload();
  }

  /**
   * Re-renders the settings tab view (compatible with both Obsidian 1.13+ declarative mode and legacy display()).
   * 重新渲染设置面板视图（同时兼容 Obsidian 1.13+ 声明式模式与旧版 display()）。
   */
  refresh(): void {
    const updateFn = (this as unknown as { update?: () => void }).update;
    if (typeof updateFn === "function") {
      updateFn.call(this);
      if (this.declarativeMounted) {
        this.syncDeclarativeView();
      }
      return;
    }
    (this as unknown as { display(): void }).display();
  }

  /**
   * Re-evaluates conditional visibility/disabled states in place when supported, falling back to refresh().
   * 在支持声明式 API 时原地刷新条件显隐与禁用状态，旧版回退到 refresh()。
   */
  refreshState(): void {
    const refreshDomStateFn = (this as unknown as { refreshDomState?: () => void }).refreshDomState;
    if (this.declarativeMounted && typeof refreshDomStateFn === "function") {
      refreshDomStateFn.call(this);
      this.syncDeclarativeView();
      return;
    }
    this.refresh();
  }

  /**
   * Opens plugin settings on a specific tab, clearing any active search filter and forcing a view sync even if already open.
   * 打开插件设置并跳转到指定选项卡，清除当前搜索词并在面板已打开时强制刷新视图。
   * @param id Target settings tab identifier / 目标设置选项卡标识
   */
  navigateToTab(id: TabId): void {
    this.searchQuery = "";
    this.searchComponent?.setValue("");
    this.activeTab = id;
    const settingApi = (this.app as unknown as {
      setting?: { open?: () => void; openTabById?: (tabId: string) => void };
    })?.setting;
    if (settingApi) {
      settingApi.open?.();
      const pluginId = this.plugin?.manifest?.id;
      if (pluginId) {
        settingApi.openTabById?.(pluginId);
      }
    } else {
      this.plugin?.activateSettings?.();
    }
    if (this.declarativeMounted) {
      this.syncDeclarativeView();
    } else if (this.containerEl && this.containerEl.isConnected !== false) {
      this.refresh();
    }
  }

  /**
   * Builds the shared render context passed to individual tab renderers.
   * 构建传递给各个子选项卡渲染器的共享渲染上下文。
   * @returns Shared setting tab render context / 共享的设置面板渲染上下文
   */
  private getRenderContext(): SettingTabRenderContext {
    return {
      app: this.app,
      plugin: this.plugin,
      roots: this.roots,
      component: this.component,
      refresh: () => this.refresh(),
      refreshState: () => this.refreshState(),
      resetLastViewMode: () => {
        this.lastViewMode = "";
      },
      registerCleanup: (cleanup) => {
        this.legacyCleanups.push(cleanup);
      },
      bindDeclarativeRow: (tabId, setting, group) => this.bindDeclarativeRow(tabId, setting, group),
      setDescWithBreaks: (el, desc) => renderDescWithBreaks(this.app, this.component, el, desc),
      addRuleSetting: (
        set,
        name,
        desc,
        getRules,
        onSave,
        showCaseSensitive,
        addButtonText,
        inputPlaceholder,
        editButtonText,
        usePathSuggest,
        pathSuggestOptions
      ) =>
        renderRuleSetting(
          this.app,
          this.component,
          set,
          name,
          desc,
          getRules,
          onSave,
          showCaseSensitive,
          addButtonText,
          inputPlaceholder,
          editButtonText,
          usePathSuggest,
          pathSuggestOptions
        ),
    };
  }

  /**
   * Binds a declarative setting row to its tab group for zero-flash visibility sync and auto tab switching
   * when Obsidian's global settings search navigates to and scrolls the target setting into view.
   * 将声明式设置行绑定到所属分组，以实现无闪烁显隐同步与全局搜索跳转时自动切换对应选项卡。
   */
  private bindDeclarativeRow(tabId: TabId, setting: Setting, group?: SettingGroup): (() => void) | void {
    const settingEl = setting?.settingEl;
    if (!settingEl) return;

    // Synchronize the owning group's inactive class immediately during render to prevent flash.
    // 在渲染瞬间立即同步所属分组的隐藏类名，避免非激活选项卡闪烁。
    const listEl = (group as unknown as { listEl?: HTMLElement } | undefined)?.listEl;
    const groupEl =
      listEl?.closest<HTMLElement>(".fns-declarative-tab-group") ??
      settingEl.closest<HTMLElement>(".fns-declarative-tab-group");
    if (groupEl) {
      groupEl.dataset.tabId = tabId;
      const shouldHide = !this.searchQuery && this.activeTab !== tabId;
      groupEl.toggleClass("fns-tab-inactive", shouldHide);
    }

    // Wrap scrollIntoView on this plugin-owned row so Obsidian global search jumps reveal the owning tab first.
    // 包裹插件自身设置行的 scrollIntoView，当 Obsidian 全局搜索跳转定位该项时优先切换并显示其所属选项卡。
    const rawScrollIntoView: unknown = Reflect.get(settingEl, "scrollIntoView");
    if (typeof rawScrollIntoView !== "function") return;
    const originalScrollIntoView = rawScrollIntoView as (
      this: HTMLElement,
      arg?: boolean | ScrollIntoViewOptions,
    ) => void;
    settingEl.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions): void => {
      this.revealTabForSearchJump(tabId);
      originalScrollIntoView.call(settingEl, arg);
    };

    return () => {
      try {
        Reflect.set(settingEl, "scrollIntoView", rawScrollIntoView);
      } catch {
        // Ignore restoration errors on detached nodes.
        // 忽略已分离节点的还原异常。
      }
    };
  }

  /**
   * Switches to the target tab and clears any local in-tab search filter when global search jumps to an item.
   * 当全局搜索跳转到某设置项时，自动切换到其所属选项卡并清除页内搜索过滤。
   */
  private revealTabForSearchJump(tabId: TabId): void {
    const needsSwitch = this.activeTab !== tabId || Boolean(this.searchQuery);
    if (!needsSwitch) return;

    this.activeTab = tabId;
    if (this.searchQuery) {
      this.searchQuery = "";
      this.searchComponent?.setValue("");
    }
    this.syncDeclarativeView();
  }

  /**
   * Watches for Obsidian search-navigation highlight classes inside inactive tab groups as a fallback
   * in case navigation scrolls the parent container without calling `scrollIntoView()` on the row.
   * 监听非激活选项卡内的高亮类名变更，作为全局搜索跳转未调用行级 `scrollIntoView()` 时的兜底切 Tab 机制。
   */
  private observeSearchJumpHighlights(containerEl: HTMLElement): () => void {
    if (typeof MutationObserver === "undefined") {
      return () => { };
    }

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== "attributes" || mutation.attributeName !== "class") continue;
        const target = mutation.target as HTMLElement | null;
        if (!target || typeof target.className !== "string") continue;
        if (!HIGHLIGHT_CLASS_RE.test(target.className)) continue;

        const groupEl = target.closest?.<HTMLElement>(".fns-declarative-tab-group.fns-tab-inactive");
        if (!groupEl) continue;

        const tabId = this.extractTabIdFromGroup(groupEl);
        if (tabId) {
          this.revealTabForSearchJump(tabId);
          window.requestAnimationFrame(() => {
            target.scrollIntoView?.({ behavior: "smooth", block: "center" });
          });
          break;
        }
      }
    });

    observer.observe(containerEl, {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    });

    return () => observer.disconnect();
  }

  /**
   * Resolves a TabId from a declarative tab group element's dataset or CSS class.
   * 从声明式选项卡分组元素的 dataset 或 CSS 类名中解析 TabId。
   */
  private extractTabIdFromGroup(groupEl: HTMLElement): TabId | null {
    const fromDataset = groupEl.dataset?.tabId as TabId | undefined;
    if (fromDataset && TAB_ORDER.includes(fromDataset)) {
      return fromDataset;
    }
    for (const tabId of TAB_ORDER) {
      if (groupEl.classList.contains(`fns-declarative-tab-${tabId}`)) {
        return tabId;
      }
    }
    return null;
  }

  /**
   * Synchronizes declarative tab visibility, header selection, and in-tab search filtering across the 7 tab groups.
   * 在声明式模式下同步 7 个分组的显示隐藏状态、头部导航选中态以及页内搜索过滤结果。
   */
  private syncDeclarativeView(): void {
    const rootEl = this.containerEl;
    if (!rootEl) return;

    const headerEl = rootEl.querySelector<HTMLElement>(".fns-setting-tab-header");
    if (headerEl) {
      this.updateHeaderSelection(headerEl);
    }

    const groups = Array.from(rootEl.querySelectorAll<HTMLElement>(".fns-declarative-tab-group"));
    if (groups.length === 0) return;

    rootEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove());

    const query = this.searchQuery.trim().toLowerCase();
    if (!query) {
      for (const groupEl of groups) {
        const tabId = this.extractTabIdFromGroup(groupEl);
        groupEl.toggleClass("fns-tab-inactive", tabId !== this.activeTab);
        groupEl.querySelectorAll(".fns-search-hidden").forEach((el) => el.removeClass("fns-search-hidden"));
      }
      return;
    }

    let hasAnyVisible = false;
    for (const groupEl of groups) {
      // Temporarily show the group while filtering its direct setting items.
      // 搜索过滤期间临时展开分组以检查其内部设置项。
      const listEl = groupEl.querySelector<HTMLElement>(".setting-items") ?? groupEl;
      const items = Array.from(listEl.children) as HTMLElement[];
      let groupHasMatch = false;

      for (const item of items) {
        if (!item.classList.contains("setting-item")) continue;
        // Skip non-searchable decorative banners (e.g., shortcut intro banner / HTTP warning).
        // 跳过仅作装饰提示的非搜索项。
        if (item.querySelector(".fast-note-sync-settings-tag-desc") && !item.querySelector(".fast-note-sync-settings")) {
          item.addClass("fns-search-hidden");
          continue;
        }

        const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || "";
        const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || "";
        const customText = item.classList.contains("fns-setting-custom-block") ? item.textContent?.toLowerCase() || "" : "";

        if (name.includes(query) || desc.includes(query) || customText.includes(query)) {
          item.removeClass("fns-search-hidden");
          groupHasMatch = true;
          hasAnyVisible = true;
        } else {
          item.addClass("fns-search-hidden");
        }
      }

      groupEl.toggleClass("fns-tab-inactive", !groupHasMatch);
    }

    if (!hasAnyVisible) {
      rootEl.createDiv("fns-setting-no-results").setText("No results found.");
    }
  }

  /**
   * Attaches touch listeners for mobile horizontal swipe tab navigation and returns a cleanup callback.
   * 为移动端挂载横向滑动切 Tab 触摸监听，并返回清理函数。
   */
  private attachSwipeListeners(targetEl: HTMLElement, isDeclarative: boolean): () => void {
    let touchStartX = 0;
    let touchStartY = 0;

    const onTouchStart = (e: TouchEvent) => {
      touchStartX = e.changedTouches[0].screenX;
      touchStartY = e.changedTouches[0].screenY;
    };

    const onTouchEnd = (e: TouchEvent) => {
      const touchEndX = e.changedTouches[0].screenX;
      const touchEndY = e.changedTouches[0].screenY;
      this.handleSwipe(touchStartX, touchStartY, touchEndX, touchEndY, isDeclarative);
    };

    targetEl.addEventListener("touchstart", onTouchStart, { passive: true });
    targetEl.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      targetEl.removeEventListener("touchstart", onTouchStart);
      targetEl.removeEventListener("touchend", onTouchEnd);
    };
  }

  /**
   * Renders or updates the settings panel shell for legacy Obsidian (< 1.13.0) fallback.
   * 渲染或更新设置面板外壳（作为旧版 Obsidian < 1.13.0 的兼容回退）。
   */
  display(): void {
    this.declarativeMounted = false;
    this.component.load();
    const { containerEl: set } = this;

    // Record current scroll position.
    // 记录当前的滚动位置。
    const savedScrollTop = set.scrollTop;

    // 1. Initialize shell layout once or when cleared.
    // 1. 初始化基础布局结构（仅在首次或容器被清空时）。
    const headerEl = set.querySelector(".fns-setting-tab-header") as HTMLElement;
    const hasSearch = set.querySelector(".fns-setting-search-container");
    this.contentEl = set.querySelector(".fns-setting-tab-content");

    if (!headerEl || !hasSearch || !this.contentEl) {
      set.empty();
      this.unmountRoots();
      this.renderSearch(set, false);
      this.renderHeader(set, false);
      this.contentEl = set.createDiv("fns-setting-tab-content");
      // Reset view mode to force re-render.
      // 重置模式以强制重新渲染内容。
      this.lastViewMode = "";
    } else {
      // Sync header active state when shell already exists (avoids stale active tab styling).
      // 如果结构已存在，则同步更新 Header 的选中状态（避免 Tab 无法切换的视觉错觉）。
      this.updateHeaderSelection(headerEl);
    }

    const contentEl = this.contentEl;

    // 2. Attach mobile swipe gesture listeners when contentEl is freshly created.
    // 2. 移动端滑动监听（如果 contentEl 是新建的，需要重新挂载）。
    if (Platform.isMobile && !contentEl.hasAttribute("data-swipe-init")) {
      contentEl.setAttribute("data-swipe-init", "true");
      this.attachSwipeListeners(contentEl, false);
    }

    // 3. Render content based on search query or active tab.
    // 3. 根据搜索状态或标签页渲染内容。
    const currentMode = this.searchQuery ? "SEARCH" : this.activeTab;

    // Always clear and re-render on display to avoid empty panels when reopening settings.
    // 关键修正：每次 display 时都清空并重新渲染，避免重新打开窗口时内容为空。
    contentEl.empty();
    this.unmountRoots();

    const ctx = this.getRenderContext();

    if (this.searchQuery) {
      this.renderAllSettings(ctx, contentEl);
    } else {
      switch (this.activeTab) {
        case "GENERAL":
          renderGeneralSettings(ctx, contentEl);
          break;
        case "DEBUG":
          renderDebugSettings(ctx, contentEl);
          break;
        case "REMOTE":
          renderRemoteSettings(ctx, contentEl);
          break;
        case "SYNC":
          renderSyncSettings(ctx, contentEl);
          break;
        case "CLOUD":
          renderCloudSettings(ctx, contentEl);
          break;
        case "DISPLAY":
          renderDisplaySettings(ctx, contentEl);
          break;
        case "SHORTCUT":
          renderShortcutSettings(ctx, contentEl);
          break;
      }
    }
    this.lastViewMode = currentMode;

    // 4. Apply search filter when searching.
    // 4. 执行搜索过滤（如果是搜索模式）。
    if (this.searchQuery) {
      this.applySearchFilter(contentEl);
    }

    // Restore scroll position.
    // 还原滚动位置。
    set.scrollTop = savedScrollTop;
    window.requestAnimationFrame(() => {
      set.scrollTop = savedScrollTop;
    });
  }

  /**
   * Synchronizes the active tab indicator inside the header bar.
   * 同步更新头部导航栏中当前激活选项卡的高亮状态。
   * @param headerEl Tab header container element / 选项卡头部容器元素
   */
  private updateHeaderSelection(headerEl: HTMLElement) {
    const tabs = headerEl.querySelectorAll(".fns-setting-tab-item")
    tabs.forEach((tabEl) => {
      const el = tabEl as HTMLElement
      const isCurrentTab = el.dataset.tabId === this.activeTab
      const selected = isCurrentTab && !this.searchQuery
      el.setAttribute("aria-selected", String(selected))
      // 搜索模式下保留当前 Tab 的键盘焦点入口 / Keep current tab keyboard-focusable while searching
      el.tabIndex = selected || (this.searchQuery && isCurrentTab) ? 0 : -1
      if (selected) {
        el.addClass("is-active")
        // 确保选中的 Tab 可见
        if (el.offsetWidth) el.scrollIntoView({ inline: "nearest", block: "nearest" })
      } else {
        el.removeClass("is-active")
      }
    })
    const picker = headerEl.querySelector<HTMLSelectElement>(".fns-setting-tab-picker")
    if (picker) picker.value = this.searchQuery ? "" : this.activeTab
  }

  private getTabs(): { id: TabId; label: string; icon: string }[] {
    return [
      { id: "GENERAL", label: $("setting.tab.general"), icon: "settings" },
      { id: "DISPLAY", label: $("setting.tab.display"), icon: "palette" },
      { id: "REMOTE", label: $("setting.tab.remote"), icon: "server" },
      { id: "SYNC", label: $("setting.tab.sync"), icon: "refresh-cw" },
      { id: "SHORTCUT", label: $("setting.tab.shortcut"), icon: "keyboard" },
      { id: "CLOUD", label: $("setting.tab.cloud"), icon: "cloud" },
      { id: "DEBUG", label: $("setting.tab.debug"), icon: "bug" },
    ]
  }

  /**
   * Safely unmounts and clears all tracked React roots and legacy row cleanups.
   * 安全地卸载并清空所有已追踪的 React 根节点与旧版行级清理回调。
   */
  private unmountRoots() {
    const cleanups = this.legacyCleanups;
    this.legacyCleanups = [];
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors for already-detached elements.
        // 忽略已分离元素的清理异常。
      }
    }

    this.roots.forEach((root) => {
      try {
        root.unmount();
      } catch {
        // Ignore unmount errors for already-detached roots.
        // 忽略已分离根节点的卸载异常。
      }
    });
    this.roots = [];
  }

  /**
   * Switches tabs in response to horizontal swipe gestures on mobile.
   * 在移动端响应横向滑动手势以切换选项卡。
   */
  private handleSwipe(startX: number, startY: number, endX: number, endY: number, isDeclarative: boolean = false) {
    const deltaX = endX - startX;
    const deltaY = endY - startY;
    const threshold = 50;

    if (Math.abs(deltaX) > threshold && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const currentIndex = TAB_ORDER.indexOf(this.activeTab);

      if (deltaX > 0) {
        // Swipe right -> Previous tab.
        // 向右滑动 -> 切换到上一个选项卡。
        if (currentIndex > 0) {
          this.activeTab = TAB_ORDER[currentIndex - 1];
          if (isDeclarative) {
            this.syncDeclarativeView();
          } else {
            this.refresh();
          }
        }
      } else {
        // Swipe left -> Next tab.
        // 向左滑动 -> 切换到下一个选项卡。
        if (currentIndex < TAB_ORDER.length - 1) {
          this.activeTab = TAB_ORDER[currentIndex + 1];
          if (isDeclarative) {
            this.syncDeclarativeView();
          } else {
            this.refresh();
          }
        }
      }
    }
  }

  /**
   * Renders the search input bar above the settings tabs.
   * 在设置选项卡上方渲染搜索输入框。
   * @param containerEl Parent container element / 父容器元素
   * @param isDeclarative Whether filtering declarative groups in place / 是否就地过滤声明式分组
   */
  private renderSearch(containerEl: HTMLElement, isDeclarative: boolean = false) {
    const searchContainer = containerEl.createDiv("fns-setting-search-container");
    const search = new SearchComponent(searchContainer).setPlaceholder($("setting.search.placeholder")).setValue(this.searchQuery);

    this.searchComponent = search;

    // Debounce search refreshes for responsiveness (reduced from default 500ms to 150ms).
    // 优化：使用防抖减少重绘，并提高响应速度（从 500ms 默认降低到 150ms）。
    const debouncedApply = debounce(() => {
      if (isDeclarative) {
        this.syncDeclarativeView();
      } else {
        this.refresh();
      }
    }, 150);

    search.onChange((value) => {
      this.searchQuery = value;
      debouncedApply();
    });
  }

  /**
   * Renders all setting tabs into one container for cross-tab search filtering (legacy fallback).
   * 将所有设置选项卡渲染到同一容器中，以支持跨选项卡搜索过滤（旧版回退）。
   * @param ctx Shared setting tab render context / 共享的设置面板渲染上下文
   * @param contentEl Content container element / 内容容器元素
   */
  private renderAllSettings(ctx: SettingTabRenderContext, contentEl: HTMLElement) {
    renderGeneralSettings(ctx, contentEl);
    renderDisplaySettings(ctx, contentEl);
    renderRemoteSettings(ctx, contentEl);
    renderSyncSettings(ctx, contentEl);
    renderShortcutSettings(ctx, contentEl);
    renderCloudSettings(ctx, contentEl);
    renderDebugSettings(ctx, contentEl);
  }

  /**
   * Filters rendered setting items and headings according to the current search query (legacy fallback).
   * 根据当前搜索关键词过滤已渲染的设置项与标题栏（旧版回退）。
   * @param containerEl Content container element holding rendered settings / 包含已渲染设置项的内容容器元素
   */
  private applySearchFilter(containerEl: HTMLElement) {
    const query = this.searchQuery.toLowerCase();
    const children = Array.from(containerEl.children) as HTMLElement[];
    let hasVisibleItem = false;

    // Phase 1: filter non-heading items.
    // 1. 第一阶段：处理所有非标题项的显示隐藏。
    children.forEach((item) => {
      // Headings are processed in phase 2.
      // 标题栏在第二阶段处理。
      if (item.classList.contains("setting-item-heading")) return;

      // Check name & description for standard setting items.
      // 对于普通的 setting-item，检查名称和描述。
      const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || "";
      const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || "";
      // Check full text for custom block containers (e.g. React-rendered blocks).
      // 对于自定义容器（如 React 渲染的容器），检查其整体文本内容。
      const otherText =
        !item.classList.contains("setting-item") || item.classList.contains("fns-setting-custom-block")
          ? item.textContent?.toLowerCase() || ""
          : "";

      if (name.includes(query) || desc.includes(query) || otherText.includes(query)) {
        item.removeClass("fns-search-hidden");
        hasVisibleItem = true;
      } else {
        item.addClass("fns-search-hidden");
      }
    });

    // Phase 2: show headings only if at least one child item matches.
    // 2. 第二阶段：根据后续项的显示状态来决定标题栏是否显示。
    children.forEach((item, index) => {
      if (!item.classList.contains("setting-item-heading")) return;

      let shouldShow = false;
      // Scan forward until next heading or container end.
      // 向后搜索，直到遇到下一个标题栏或容器末尾。
      for (let i = index + 1; i < children.length; i++) {
        const next = children[i];
        if (next.classList.contains("setting-item-heading")) break;
        if (!next.classList.contains("fns-search-hidden")) {
          shouldShow = true;
          break;
        }
      }
      if (shouldShow) {
        item.removeClass("fns-search-hidden");
      } else {
        item.addClass("fns-search-hidden");
      }
    });

    // Phase 3: toggle empty state "No results" message.
    // 3. 处理 "No results" 消息。
    containerEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove());

    if (!hasVisibleItem) {
      containerEl.createDiv("fns-setting-no-results").setText("No results found.");
    }
  }

  /**
   * Renders the scrollable navigation header containing all setting tabs.
   * 渲染包含所有设置选项卡的可滚动头部导航栏。
   * @param containerEl Parent container element / 父容器元素
   * @param isDeclarative Whether switching declarative tab groups in place / 是否就地切换声明式分组
   */
  private renderHeader(containerEl: HTMLElement, isDeclarative: boolean = false) {
    const headerEl = containerEl.createDiv("fns-setting-tab-header");
    const selectTab = (id: TabId) => {
      this.searchQuery = "";
      this.searchComponent?.setValue("");
      this.activeTab = id;
      if (isDeclarative) this.syncDeclarativeView();
      else this.refresh();
    };
    const picker = headerEl.createEl("select", {
      cls: "dropdown fns-setting-tab-picker",
      attr: { "aria-label": $("ui.menu.settings") },
    });
    // The placeholder lets users return to the current tab during search.
    // 搜索时显示占位项，便于重新选择当前页退出搜索。
    picker.createEl("option", {
      text: $("setting.search.placeholder"), attr: { value: "", disabled: "disabled" },
    });
    picker.onchange = () => {
      const tab = this.getTabs().find(({ id }) => id === picker.value);
      if (tab) selectTab(tab.id);
    };

    const tabListEl = headerEl.createDiv({
      cls: "fns-setting-tab-list",
      attr: { role: "tablist", "aria-label": $("ui.menu.settings") },
    })

    const tabs = this.getTabs()
    let activeTabEl: HTMLElement | null = null

    tabs.forEach((tab) => {
      const tabEl = tabListEl.createEl("button", {
        cls: "fns-setting-tab-item",
        attr: { type: "button", role: "tab" },
      })
      picker.createEl("option", { text: tab.label, attr: { value: tab.id } })
      const iconEl = tabEl.createSpan({ cls: "fns-setting-tab-icon", attr: { "aria-hidden": "true" } })
      setIcon(iconEl, tab.icon)
      tabEl.createSpan({ cls: "fns-setting-tab-label", text: tab.label })
      const selected = this.activeTab === tab.id && !this.searchQuery
      tabEl.setAttribute("aria-selected", String(selected))
      tabEl.tabIndex = this.activeTab === tab.id ? 0 : -1
      tabEl.dataset.tabId = tab.id // 设置标识用于后续更新状态
      if (selected) {
        tabEl.addClass("is-active")
        activeTabEl = tabEl
      }
      tabEl.onclick = () => selectTab(tab.id)
    })

    // 方向键 / Home / End 在标签间切换，符合 tablist 键盘惯例
    // Arrow keys / Home / End move between tabs following tablist keyboard conventions
    tabListEl.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
      const ids = this.getTabs().map((tab) => tab.id)
      let index = Math.max(0, ids.indexOf(this.activeTab))
      if (event.key === "ArrowLeft") index = (index - 1 + ids.length) % ids.length
      else if (event.key === "ArrowRight") index = (index + 1) % ids.length
      else if (event.key === "Home") index = 0
      else index = ids.length - 1
      event.preventDefault()
      const next = ids[index]
      selectTab(next)
      tabListEl.querySelector<HTMLElement>(`.fns-setting-tab-item[data-tab-id="${next}"]`)?.focus()
    })

    tabListEl.scrollLeft = this.headerScrollLeft
    tabListEl.onscroll = () => {
      this.headerScrollLeft = tabListEl.scrollLeft
    }

    picker.value = this.searchQuery ? "" : this.activeTab;
    if (activeTabEl) {
      headerEl.win.requestAnimationFrame(() => {
        if (activeTabEl?.offsetWidth) activeTabEl.scrollIntoView({ inline: "nearest", block: "nearest" });
      });
    }
  }
}
