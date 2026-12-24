import { App, PluginSettingTab, Platform, SearchComponent, Component } from "obsidian";
import type { Root } from "react-dom/client";

import { debounce } from "./lib/utils/helpers";
import { $ } from "./i18n/lang";
import type FastSync from "./main";
import type { TabId } from "./lib/settings/setting_schema";
import { renderDescWithBreaks, renderRuleSetting, type SettingTabRenderContext } from "./lib/settings/setting_helpers";
import { renderGeneralSettings } from "./lib/settings/tab_general";
import { renderDebugSettings } from "./lib/settings/tab_debug";
import { renderDisplaySettings } from "./lib/settings/tab_display";
import { renderRemoteSettings } from "./lib/settings/tab_remote";
import { renderShortcutSettings } from "./lib/settings/tab_shortcut";
import { renderSyncSettings } from "./lib/settings/tab_sync";
import { renderCloudSettings } from "./lib/settings/tab_cloud";

export type { PluginSettings, TabId } from "./lib/settings/setting_schema";
export { DEFAULT_SETTINGS } from "./lib/settings/setting_schema";
export { InputModal, VaultNameModal } from "./lib/settings/setting_modals";

/**
 * Plugin settings tab shell managing layout, tab switching, search filtering, and mobile swipe gestures.
 * 插件设置面板外壳，负责布局、选项卡切换、搜索过滤与移动端滑动手势。
 */
export class SettingTab extends PluginSettingTab {
  plugin: FastSync
  roots: Root[] = []

  // Active tab (defaults to General).
  // 设置当前活动选项卡，默认为通用。
  activeTab: TabId = "GENERAL"
  searchQuery: string = ""
  headerScrollLeft: number = 0

  // Cached DOM elements to avoid unnecessary re-renders.
  // 缓存结构，避免频繁重绘导致卡顿。
  private contentEl: HTMLElement | null = null
  private searchComponent: SearchComponent | null = null
  // Last rendered view mode (TabId or "SEARCH").
  // 用于记录上次渲染的模式（TabId 或 "SEARCH"）。
  private lastViewMode: string = ""

  private component: Component = new Component()

  /**
   * Creates the plugin settings tab instance.
   * 创建插件设置选项卡实例。
   * @param app Obsidian application instance / Obsidian 应用实例
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  constructor(app: App, plugin: FastSync) {
    super(app, plugin)
    this.plugin = plugin
  }

  /**
   * Returns empty setting definitions because rendering is managed manually.
   * 返回空设置定义列表，因为界面渲染由本类手动管理。
   * @returns Empty array of setting definitions / 空的设置定义数组
   */
  getSettingDefinitions() {
    return []
  }

  /**
   * Unmounts React roots and unloads child components when the tab closes.
   * 选项卡关闭时卸载所有 React 根节点并释放子组件。
   */
  hide(): void {
    this.roots.forEach((root) => root.unmount())
    this.roots = []
    this.component.unload()
  }

  /**
   * Re-renders the settings tab view.
   * 重新渲染设置面板视图。
   */
  refresh(): void {
    (this as unknown as { display(): void }).display();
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
      resetLastViewMode: () => {
        this.lastViewMode = ""
      },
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
    }
  }

  /**
   * Renders or updates the settings panel shell, active tab content, and search filtering.
   * 渲染或更新设置面板外壳、当前选项卡内容以及搜索过滤状态。
   */
  display(): void {
    this.component.load()
    const { containerEl: set } = this

    // Record current scroll position.
    // 记录当前的滚动位置。
    const savedScrollTop = set.scrollTop

    // 1. Initialize shell layout once or when cleared.
    // 1. 初始化基础布局结构（仅在首次或容器被清空时）。
    const headerEl = set.querySelector(".fns-setting-tab-header") as HTMLElement
    const hasSearch = set.querySelector(".fns-setting-search-container")
    this.contentEl = set.querySelector(".fns-setting-tab-content")

    if (!headerEl || !hasSearch || !this.contentEl) {
      set.empty()
      this.unmountRoots()
      this.renderSearch(set)
      this.renderHeader(set)
      this.contentEl = set.createDiv("fns-setting-tab-content")
      // Reset view mode to force re-render.
      // 重置模式以强制重新渲染内容。
      this.lastViewMode = ""
    } else {
      // Sync header active state when shell already exists (avoids stale active tab styling).
      // 如果结构已存在，则同步更新 Header 的选中状态（避免 Tab 无法切换的视觉错觉）。
      this.updateHeaderSelection(headerEl)
    }

    const contentEl = this.contentEl

    // 2. Attach mobile swipe gesture listeners when contentEl is freshly created.
    // 2. 移动端滑动监听（如果 contentEl 是新建的，需要重新挂载）。
    if (Platform.isMobile && !contentEl.hasAttribute("data-swipe-init")) {
      contentEl.setAttribute("data-swipe-init", "true")
      let touchStartX = 0
      let touchStartY = 0
      contentEl.addEventListener(
        "touchstart",
        (e) => {
          touchStartX = e.changedTouches[0].screenX
          touchStartY = e.changedTouches[0].screenY
        },
        { passive: true },
      )

      contentEl.addEventListener(
        "touchend",
        (e) => {
          const touchEndX = e.changedTouches[0].screenX
          const touchEndY = e.changedTouches[0].screenY
          this.handleSwipe(touchStartX, touchStartY, touchEndX, touchEndY)
        },
        { passive: true },
      )
    }

    // 3. Render content based on search query or active tab.
    // 3. 根据搜索状态或标签页渲染内容。
    const currentMode = this.searchQuery ? "SEARCH" : this.activeTab

    // Always clear and re-render on display to avoid empty panels when reopening settings.
    // 关键修正：每次 display 时都清空并重新渲染，避免重新打开窗口时内容为空。
    contentEl.empty()
    this.unmountRoots()

    const ctx = this.getRenderContext()

    if (this.searchQuery) {
      this.renderAllSettings(ctx, contentEl)
    } else {
      switch (this.activeTab) {
        case "GENERAL":
          renderGeneralSettings(ctx, contentEl)
          break
        case "DEBUG":
          renderDebugSettings(ctx, contentEl)
          break
        case "REMOTE":
          renderRemoteSettings(ctx, contentEl)
          break
        case "SYNC":
          renderSyncSettings(ctx, contentEl)
          break
        case "CLOUD":
          renderCloudSettings(ctx, contentEl)
          break
        case "DISPLAY":
          renderDisplaySettings(ctx, contentEl)
          break
        case "SHORTCUT":
          renderShortcutSettings(ctx, contentEl)
          break
      }
    }
    this.lastViewMode = currentMode

    // 4. Apply search filter when searching.
    // 4. 执行搜索过滤（如果是搜索模式）。
    if (this.searchQuery) {
      this.applySearchFilter(contentEl)
    }

    // Restore scroll position.
    // 还原滚动位置。
    set.scrollTop = savedScrollTop
    window.requestAnimationFrame(() => {
      set.scrollTop = savedScrollTop
    })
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
      if (el.dataset.tabId === this.activeTab && !this.searchQuery) {
        el.addClass("is-active")
        // Ensure active tab is scrolled into view.
        // 确保选中的 Tab 可见。
        el.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" })
      } else {
        el.removeClass("is-active")
      }
    })
  }

  /**
   * Safely unmounts and clears all tracked React roots.
   * 安全地卸载并清空所有已追踪的 React 根节点。
   */
  private unmountRoots() {
    this.roots.forEach((root) => {
      try {
        root.unmount()
      } catch {
        // Ignore unmount errors for already-detached roots.
        // 忽略已分离根节点的卸载异常。
      }
    })
    this.roots = []
  }

  /**
   * Switches tabs in response to horizontal swipe gestures on mobile.
   * 在移动端响应横向滑动手势以切换选项卡。
   * @param startX Touch start X coordinate / 触摸起点 X 坐标
   * @param startY Touch start Y coordinate / 触摸起点 Y 坐标
   * @param endX Touch end X coordinate / 触摸终点 X 坐标
   * @param endY Touch end Y coordinate / 触摸终点 Y 坐标
   */
  private handleSwipe(startX: number, startY: number, endX: number, endY: number) {
    const deltaX = endX - startX
    const deltaY = endY - startY
    const threshold = 50

    if (Math.abs(deltaX) > threshold && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const tabs: TabId[] = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"]
      const currentIndex = tabs.indexOf(this.activeTab)

      if (deltaX > 0) {
        // Swipe right -> Previous tab.
        // 向右滑动 -> 切换到上一个选项卡。
        if (currentIndex > 0) {
          this.activeTab = tabs[currentIndex - 1]
          this.refresh()
        }
      } else {
        // Swipe left -> Next tab.
        // 向左滑动 -> 切换到下一个选项卡。
        if (currentIndex < tabs.length - 1) {
          this.activeTab = tabs[currentIndex + 1]
          this.refresh()
        }
      }
    }
  }

  /**
   * Renders the search input bar above the settings tabs.
   * 在设置选项卡上方渲染搜索输入框。
   * @param containerEl Parent container element / 父容器元素
   */
  private renderSearch(containerEl: HTMLElement) {
    const searchContainer = containerEl.createDiv("fns-setting-search-container")
    const search = new SearchComponent(searchContainer).setPlaceholder($("setting.search.placeholder")).setValue(this.searchQuery)

    this.searchComponent = search

    // Debounce search refreshes for responsiveness (reduced from default 500ms to 150ms).
    // 优化：使用防抖减少重绘，并提高响应速度（从 500ms 默认降低到 150ms）。
    const debouncedApply = debounce(() => {
      this.refresh()
    }, 150)

    search.onChange((value) => {
      this.searchQuery = value
      debouncedApply()
    })
  }

  /**
   * Renders all setting tabs into one container for cross-tab search filtering.
   * 将所有设置选项卡渲染到同一容器中，以支持跨选项卡搜索过滤。
   * @param ctx Shared setting tab render context / 共享的设置面板渲染上下文
   * @param contentEl Content container element / 内容容器元素
   */
  private renderAllSettings(ctx: SettingTabRenderContext, contentEl: HTMLElement) {
    renderGeneralSettings(ctx, contentEl)
    renderDisplaySettings(ctx, contentEl)
    renderRemoteSettings(ctx, contentEl)
    renderSyncSettings(ctx, contentEl)
    renderShortcutSettings(ctx, contentEl)
    renderCloudSettings(ctx, contentEl)
    renderDebugSettings(ctx, contentEl)
  }

  /**
   * Filters rendered setting items and headings according to the current search query.
   * 根据当前搜索关键词过滤已渲染的设置项与标题栏。
   * @param containerEl Content container element holding rendered settings / 包含已渲染设置项的内容容器元素
   */
  private applySearchFilter(containerEl: HTMLElement) {
    const query = this.searchQuery.toLowerCase()
    const children = Array.from(containerEl.children) as HTMLElement[]
    let hasVisibleItem = false

    // Phase 1: filter non-heading items.
    // 1. 第一阶段：处理所有非标题项的显示隐藏。
    children.forEach((item) => {
      // Headings are processed in phase 2.
      // 标题栏在第二阶段处理。
      if (item.classList.contains("setting-item-heading")) return

      // Check name & description for standard setting items.
      // 对于普通的 setting-item，检查名称和描述。
      const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || ""
      const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || ""
      // Check full text for non-setting containers (e.g. React-rendered blocks).
      // 对于其他 div（如 React 渲染的容器），检查其整体文本内容。
      const otherText = item.classList.contains("setting-item") ? "" : item.textContent?.toLowerCase() || ""

      if (name.includes(query) || desc.includes(query) || otherText.includes(query)) {
        item.removeClass("fns-hidden")
        hasVisibleItem = true
      } else {
        item.addClass("fns-hidden")
      }
    })

    // Phase 2: show headings only if at least one child item matches.
    // 2. 第二阶段：根据后续项的显示状态来决定标题栏是否显示。
    children.forEach((item, index) => {
      if (!item.classList.contains("setting-item-heading")) return

      let shouldShow = false
      // Scan forward until next heading or container end.
      // 向后搜索，直到遇到下一个标题栏或容器末尾。
      for (let i = index + 1; i < children.length; i++) {
        const next = children[i]
        if (next.classList.contains("setting-item-heading")) break
        if (!next.classList.contains("fns-hidden")) {
          shouldShow = true
          break
        }
      }
      if (shouldShow) {
        item.removeClass("fns-hidden")
      } else {
        item.addClass("fns-hidden")
      }
    })

    // Phase 3: toggle empty state "No results" message.
    // 3. 处理 "No results" 消息。
    containerEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove())

    if (!hasVisibleItem) {
      containerEl.createDiv("fns-setting-no-results").setText("No results found.")
    }
  }

  /**
   * Renders the scrollable navigation header containing all setting tabs.
   * 渲染包含所有设置选项卡的可滚动头部导航栏。
   * @param containerEl Parent container element / 父容器元素
   */
  private renderHeader(containerEl: HTMLElement) {
    const headerEl = containerEl.createDiv("fns-setting-tab-header")

    const tabs: { id: TabId; label: string }[] = [
      { id: "GENERAL", label: $("setting.tab.general") },
      { id: "DISPLAY", label: $("setting.tab.display") },
      { id: "REMOTE", label: $("setting.tab.remote") },
      { id: "SYNC", label: $("setting.tab.sync") },
      { id: "SHORTCUT", label: $("setting.tab.shortcut") },
      { id: "CLOUD", label: $("setting.tab.cloud") },
      { id: "DEBUG", label: $("setting.tab.debug") },
    ]

    let activeTabEl: HTMLElement | null = null

    tabs.forEach((tab) => {
      const tabEl = headerEl.createDiv("fns-setting-tab-item")
      tabEl.setText(tab.label)
      // Track tab id for selection sync.
      // 设置标识用于后续更新状态。
      tabEl.dataset.tabId = tab.id
      if (this.activeTab === tab.id) {
        tabEl.addClass("is-active")
        activeTabEl = tabEl
      }
      tabEl.onclick = () => {
        // Clear search when switching tabs.
        // 切换标签时清空搜索。
        this.searchQuery = ""
        if (this.searchComponent) this.searchComponent.setValue("")
        this.activeTab = tab.id
        this.refresh()
      }
    })

    headerEl.scrollLeft = this.headerScrollLeft
    headerEl.onscroll = () => {
      this.headerScrollLeft = headerEl.scrollLeft
    }

    if (activeTabEl) {
      window.requestAnimationFrame(() => {
        if (!activeTabEl) return
        activeTabEl.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" })
      })
    }
  }
}
