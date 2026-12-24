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

  // 设置当前活动选项卡，默认为通用 / Active tab (defaults to General)
  activeTab: TabId = "GENERAL"
  searchQuery: string = ""
  headerScrollLeft: number = 0

  // 缓存结构，避免频繁重绘导致卡顿 / Cached DOM elements to avoid unnecessary re-renders
  private contentEl: HTMLElement | null = null
  private searchComponent: SearchComponent | null = null
  private lastViewMode: string = "" // 用于记录上次渲染的模式 (TabId 或 "SEARCH") / Last rendered view mode

  private component: Component = new Component()

  constructor(app: App, plugin: FastSync) {
    super(app, plugin)
    this.plugin = plugin
  }

  getSettingDefinitions() {
    return []
  }

  hide(): void {
    this.roots.forEach((root) => root.unmount())
    this.roots = []
    this.component.unload()
  }

  refresh(): void {
    (this as unknown as { display(): void }).display();
  }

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

  display(): void {
    this.component.load()
    const { containerEl: set } = this

    // 记录当前的滚动位置 / Record current scroll position
    const savedScrollTop = set.scrollTop

    // 1. 初始化基础布局结构 (仅在首次或容器被清空时) / Initialize shell layout once or when cleared
    const headerEl = set.querySelector(".fns-setting-tab-header") as HTMLElement
    const hasSearch = set.querySelector(".fns-setting-search-container")
    this.contentEl = set.querySelector(".fns-setting-tab-content")

    if (!headerEl || !hasSearch || !this.contentEl) {
      set.empty()
      this.unmountRoots()
      this.renderSearch(set)
      this.renderHeader(set)
      this.contentEl = set.createDiv("fns-setting-tab-content")
      this.lastViewMode = "" // 重置模式以强制重新渲染内容 / Reset view mode to force re-render
    } else {
      // 如果结构已存在，则同步更新 Header 的选中状态 (避免 Tab 无法切换的视觉错觉)
      // Sync header active state when shell already exists
      this.updateHeaderSelection(headerEl)
    }

    const contentEl = this.contentEl

    // 2. 移动端滑动监听 (如果 contentEl 是新建的，需要重新挂载)
    // Attach mobile swipe gesture listeners when contentEl is freshly created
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

    // 3. 根据搜索状态或标签页渲染内容 / Render content based on search query or active tab
    const currentMode = this.searchQuery ? "SEARCH" : this.activeTab

    // 关键修正：每次 display 时都清空并重新渲染，避免重新打开窗口时内容为空
    // Always clear and re-render on display to avoid empty panels when reopening settings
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

    // 4. 执行搜索过滤 (如果是搜索模式) / Apply search filter when searching
    if (this.searchQuery) {
      this.applySearchFilter(contentEl)
    }

    // 还原滚动位置 / Restore scroll position
    set.scrollTop = savedScrollTop
    window.requestAnimationFrame(() => {
      set.scrollTop = savedScrollTop
    })
  }

  private updateHeaderSelection(headerEl: HTMLElement) {
    const tabs = headerEl.querySelectorAll(".fns-setting-tab-item")
    tabs.forEach((tabEl) => {
      const el = tabEl as HTMLElement
      if (el.dataset.tabId === this.activeTab && !this.searchQuery) {
        el.addClass("is-active")
        // 确保选中的 Tab 可见 / Ensure active tab is scrolled into view
        el.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" })
      } else {
        el.removeClass("is-active")
      }
    })
  }

  private unmountRoots() {
    this.roots.forEach((root) => {
      try {
        root.unmount()
      } catch {
        /* ignore */
      }
    })
    this.roots = []
  }

  private handleSwipe(startX: number, startY: number, endX: number, endY: number) {
    const deltaX = endX - startX
    const deltaY = endY - startY
    const threshold = 50

    if (Math.abs(deltaX) > threshold && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const tabs: TabId[] = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "DEBUG"]
      const currentIndex = tabs.indexOf(this.activeTab)

      if (deltaX > 0) {
        // Swipe right -> Previous tab
        if (currentIndex > 0) {
          this.activeTab = tabs[currentIndex - 1]
          this.refresh()
        }
      } else {
        // Swipe left -> Next tab
        if (currentIndex < tabs.length - 1) {
          this.activeTab = tabs[currentIndex + 1]
          this.refresh()
        }
      }
    }
  }

  private renderSearch(containerEl: HTMLElement) {
    const searchContainer = containerEl.createDiv("fns-setting-search-container")
    const search = new SearchComponent(searchContainer).setPlaceholder($("setting.search.placeholder")).setValue(this.searchQuery)

    this.searchComponent = search

    // 优化：使用防抖减少重绘，并提高响应速度 (从 500ms 默认降低到 150ms)
    // Debounce search refreshes for responsiveness (150ms)
    const debouncedApply = debounce(() => {
      this.refresh()
    }, 150)

    search.onChange((value) => {
      this.searchQuery = value
      debouncedApply()
    })
  }

  private renderAllSettings(ctx: SettingTabRenderContext, contentEl: HTMLElement) {
    renderGeneralSettings(ctx, contentEl)
    renderDisplaySettings(ctx, contentEl)
    renderRemoteSettings(ctx, contentEl)
    renderSyncSettings(ctx, contentEl)
    renderShortcutSettings(ctx, contentEl)
    renderCloudSettings(ctx, contentEl)
    renderDebugSettings(ctx, contentEl)
  }

  private applySearchFilter(containerEl: HTMLElement) {
    const query = this.searchQuery.toLowerCase()
    const children = Array.from(containerEl.children) as HTMLElement[]
    let hasVisibleItem = false

    // 1. 第一阶段：处理所有非标题项的显示隐藏 / Phase 1: filter non-heading items
    children.forEach((item) => {
      // 标题栏在第二阶段处理 / Headings are processed in phase 2
      if (item.classList.contains("setting-item-heading")) return

      // 对于普通的 setting-item，检查名称和描述 / Check name & description for setting items
      const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || ""
      const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || ""
      // 对于其他 div (如 React 渲染的容器)，检查其整体文本内容 / Check full text for non-setting containers
      const otherText = item.classList.contains("setting-item") ? "" : item.textContent?.toLowerCase() || ""

      if (name.includes(query) || desc.includes(query) || otherText.includes(query)) {
        item.removeClass("fns-hidden")
        hasVisibleItem = true
      } else {
        item.addClass("fns-hidden")
      }
    })

    // 2. 第二阶段：根据后续项的显示状态来决定标题栏是否显示 / Phase 2: show headings only if children match
    children.forEach((item, index) => {
      if (!item.classList.contains("setting-item-heading")) return

      let shouldShow = false
      // 向后搜索，直到遇到下一个标题栏或容器末尾 / Scan forward until next heading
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

    // 3. 处理 "No results" 消息 / Phase 3: toggle empty state message
    containerEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove())

    if (!hasVisibleItem) {
      containerEl.createDiv("fns-setting-no-results").setText("No results found.")
    }
  }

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
      tabEl.dataset.tabId = tab.id // 设置标识用于后续更新状态 / Track tab id for selection sync
      if (this.activeTab === tab.id) {
        tabEl.addClass("is-active")
        activeTabEl = tabEl
      }
      tabEl.onclick = () => {
        this.searchQuery = "" // 切换标签时清空搜索 / Clear search when switching tabs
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
