import { Menu, MenuItem, setIcon, addIcon, requireApiVersion, Platform, WorkspaceLeaf, normalizePath, Notice, type ItemView } from 'obsidian';

import { startupSync, startupFullSync, resetSettingSyncTime, rebuildAllHashes, clearAllHashes, cancelSync } from '../sync/operator';
import { isExternalDocumentPath, readConflictSide, readVaultNoteText, showSyncNotice } from '../utils/helpers';
import { AppWithInternal, MenuItemWithDom, MenuWithHide, MenuItemWithInternal } from "../utils/types";
import { NoteHistoryModal } from '../../views/note-history/history-modal';
import { RecycleBinModal } from '../../views/recycle-bin-modal';
import { readConflictBackups } from '../sync/conflict_manager';
import { SyncLogManager } from '../sync/sync_log_manager';
import { StatusBarManager, type StatusIssueCounts } from './status_bar_manager';
import { ShareModal } from '../../views/share-modal';
import { AboutModal } from '../../views/about-modal';
import { $ } from "../../i18n/lang";
import FastSync from "../../main";


const isExternalPath = (path: string) =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);

const SYNC_RING_RADIUS = 35.5;
const SYNC_RING_STROKE = 13;
const SYNC_RING_DOT_RADIUS = 10.5;
const SYNC_RING_CIRCUMFERENCE = Number((2 * Math.PI * SYNC_RING_RADIUS).toFixed(2));
const SYNC_RING_STEP = 5;
const registeredSyncRingSteps = new Set<number>();

function quantizeSyncRingStep(pct: number): number {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  if (clamped === 0) return 0;
  if (clamped < SYNC_RING_STEP) return SYNC_RING_STEP;
  return Math.min(100, Math.round(clamped / SYNC_RING_STEP) * SYNC_RING_STEP);
}

function buildSyncRingSvg(step: number): string {
  const track = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}" opacity="0.3"/>`;
  let arc = "";
  if (step >= 100) {
    arc = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}"/>`;
  } else if (step > 0) {
    const filled = ((step / 100) * SYNC_RING_CIRCUMFERENCE).toFixed(2);
    arc = `<circle cx="50" cy="50" r="${SYNC_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="${SYNC_RING_STROKE}" stroke-dasharray="${filled} ${SYNC_RING_CIRCUMFERENCE}" transform="rotate(-90 50 50)"/>`;
  }
  const dot = `<circle cx="50" cy="50" r="${SYNC_RING_DOT_RADIUS}" fill="currentColor" opacity="0.85"/>`;
  return track + arc + dot;
}

function ensureSyncRingIcon(pct: number): string {
  const step = quantizeSyncRingStep(pct);
  const iconId = `fns-sync-ring-${step}`;
  if (!registeredSyncRingSteps.has(step) && typeof addIcon === "function") {
    addIcon(iconId, buildSyncRingSvg(step));
    registeredSyncRingSteps.add(step);
  }
  return iconId;
}

function usesNativeChromeHeader(): boolean {
  return typeof requireApiVersion === "function" && requireApiVersion("1.16.0") && typeof addIcon === "function";
}



/**
 * Manages ribbon icon, status bar entries, commands, and context menus for the plugin.
 * 管理插件的 Ribbon 图标、状态栏入口、命令及上下文菜单。
 */
export class MenuManager {
  private plugin: FastSync;
  private activeMenu: Menu | null = null;

  public ribbonIcon: HTMLElement;
  public ribbonIconStatus: boolean = false;
  public badgeEl: HTMLElement | null = null;
  public statusBarManager: StatusBarManager;
  public historyStatusBarItem: HTMLElement;
  public shareStatusBarItem: HTMLElement;
  public logStatusBarItem: HTMLElement;
  public recycleBinStatusBarItem: HTMLElement;
  public concurrencyStatusBarItem: HTMLElement;
  private mobileStatusDot: HTMLElement | null = null;
  private mobileHeaderIconStatus: boolean = false;
  private ribbonMutationTimer: number | null = null;


  /**
   * Creates a new MenuManager instance.
   * 创建新的 MenuManager 实例。
   * @param plugin Plugin instance / 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  /**
   * Initializes the ribbon icon and self-repair observer.
   * Must be called before onLayoutReady so Obsidian can correctly restore ribbon order.
   * 初始化 Ribbon 图标及自修复观察器。
   * 必须在 onLayoutReady 之前调用，确保 Obsidian 恢复 ribbon 排序时按钮已存在。
   */
  initRibbon() {
    const initialIcon = Platform.isMobile ? "wifi" : "wifi-off";
    this.ribbonIcon = this.plugin.addRibbonIcon(initialIcon, $("ui.menu.ribbon_title"), (event: MouseEvent) => {
      this.showRibbonMenu(event);
    });
    this.ribbonIcon.addClass("fns-ribbon-container");

    this.updateRibbonIcon(false);

    // Ultimate guard: directly observe DOM changes on the ribbonIcon element.
    // When Obsidian re-orders ribbon via drag, it may clear innerHTML and re-apply the initially registered icon,
    // causing our dynamic state and badge to be lost. Self-repair immediately if expected icon or badge is missing.
    // 终极护城河：直接监听 ribbonIcon 自身的 DOM 变化。
    // Obsidian 拖动重新排序时，可能会清理该元素的 innerHTML 并重新应用初始注册的 wifi-off 图标，
    // 导致我们的动态状态和红点（badge）丢失。
    // 如果发现预期的图标或红点丢失，立刻自我修复。
    const observer = new MutationObserver(() => {
      if (this.ribbonIcon) {
        if (this.ribbonMutationTimer) window.clearTimeout(this.ribbonMutationTimer);
      }
      this.ribbonMutationTimer = window.setTimeout(() => {
        const expectedIconId = Platform.isMobile ? "wifi" : (this.ribbonIconStatus ? "wifi" : "wifi-off");
        const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${expectedIconId}`);
        const hasBadge = this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon;

        // Only repair if expected icon or badge is missing (e.g. iconic appending another SVG is fine)
        // 只要预期图标和红点还在，就不干涉（比如 iconic 追加了另一个 SVG，不影响我们的存在）
        if (!hasCorrectIcon || !hasBadge) {
          this.updateRibbonIcon(this.ribbonIconStatus);
        }
        this.ribbonMutationTimer = null;
      }, 100);
    });
    observer.observe(this.ribbonIcon, { childList: true, subtree: true });
  }

  /**
   * Initializes status bar items, workspace listeners, and plugin commands.
   * 初始化状态栏入口、工作区事件监听及插件命令。
   */
  init() {
    // Initialize status bar progress
    // 初始化状态栏进度
    if (this.statusBarManager) {
      this.statusBarManager.init();
    }

    // Initialize concurrency control status bar indicator
    // 初始化并发控制状态栏指示器
    this.concurrencyStatusBarItem = this.plugin.addStatusBarItem();
    setIcon(this.concurrencyStatusBarItem, "gauge");
    this.concurrencyStatusBarItem.addClass("mod-clickable");
    this.concurrencyStatusBarItem.addEventListener("click", () => {
      // Reserved for jumping to the related settings section (placeholder for now)
      // 点击图标跳转到设置面板的相关位置? 暂时只是个提示
    });

    // Initialize Note History status bar entry
    // 初始化 笔记历史 状态栏入口
    this.historyStatusBarItem = this.plugin.addStatusBarItem();
    this.historyStatusBarItem.addClass("mod-clickable");
    setIcon(this.historyStatusBarItem, "history");
    this.historyStatusBarItem.setAttribute("title", $("ui.history.title"));
    this.historyStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md" && !isExternalPath(activeFile.path)) {
        new NoteHistoryModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"));
      }
    });

    // Initialize Share status bar entry
    // 初始化 分享 状态栏入口
    this.shareStatusBarItem = this.plugin.addStatusBarItem();
    this.shareStatusBarItem.addClass("mod-clickable");
    setIcon(this.shareStatusBarItem, "share-2");
    this.shareStatusBarItem.setAttribute("title", $("ui.share.title"));
    this.shareStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md" && !isExternalPath(activeFile.path)) {
        new ShareModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"));
      }
    });

    // Listen for active file changes to update share icon color
    // 监听活动文件切换，更新分享图标颜色
    this.plugin.registerEvent(this.plugin.app.workspace.on("layout-change", () => {
      this.updateShareIconColor();
      void this.refreshUpgradeBadge();
      if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === 'menu-bar') {
        this.updateMobileHeaderIcon(this.mobileHeaderIconStatus);
      }
    }));
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("active-leaf-change", () => {
        this.updateShareIconColor();
        // Re-inject menu-bar icon on leaf change
        // 切换笔记时重新注入 menu-bar 图标
        if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === 'menu-bar') {
          this.updateMobileHeaderIcon(this.mobileHeaderIconStatus);
        }
      })
    );

    // Note: handleFileMenu and handleEditorMenu are missing from the codebase.
    // EventManager handles file-menu for Note History and Share.
    // 注意：代码中不存在 handleFileMenu 和 handleEditorMenu。
    // 笔记历史和分享的 file-menu 由 EventManager 处理。

    // Initialize Sync Log status bar entry
    // 初始化 同步日志 状态栏入口
    this.logStatusBarItem = this.plugin.addStatusBarItem();
    this.logStatusBarItem.addClass("mod-clickable");
    setIcon(this.logStatusBarItem, "arrow-down-up");
    this.logStatusBarItem.setAttribute("title", $("ui.log.view_log"));
    this.logStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateLogView();
    });

    // Initialize Recycle Bin status bar entry
    // 初始化 回收站 状态栏入口
    this.recycleBinStatusBarItem = this.plugin.addStatusBarItem();
    this.recycleBinStatusBarItem.addClass("mod-clickable");
    setIcon(this.recycleBinStatusBarItem, "archive-x");
    this.recycleBinStatusBarItem.setAttribute("title", $("ui.recycle_bin.title"));
    this.recycleBinStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateRecycleBinView();
    });

    this.refreshConcurrencyIndicator();

    // Ensure menu-bar status icon is injected once workspace layout is ready
    // 工作区布局就绪后补齐一次 menu-bar 状态图标注入
    if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === 'menu-bar') {
      this.updateMobileHeaderIcon(this.mobileHeaderIconStatus);
    }

    this.plugin.addCommand({
      id: "start-full-sync",
      name: $("ui.menu.full_sync"),
      callback: () => { void startupFullSync(this.plugin); },
    });

    this.plugin.addCommand({
      id: "clean-local-sync-time",
      name: $("ui.menu.clear_cache"),
      callback: () => {
        void (async () => {
          await resetSettingSyncTime(this.plugin, true);
          await clearAllHashes(this.plugin);
          showSyncNotice($("setting.debug.clear_cache_success"));
        })();
      },
    });

    this.plugin.addCommand({
      id: "rebuild-file-hash-map",
      name: $("ui.menu.rebuild_hash"),
      callback: () => rebuildAllHashes(this.plugin),
    });

    // Register commands
    // 注册命令
    this.plugin.addCommand({
      id: "open-sync-log",
      name: $("ui.log.view_log"),
      callback: () => {
        void this.plugin.activateLogView()
      },
    })

    this.plugin.addCommand({
      id: "open-sync-menu",
      name: $("ui.menu.ribbon_title"),
      callback: () => {
        this.showRibbonMenu()
      },
    })

    this.plugin.addCommand({
      id: "open-settings",
      name: $("ui.menu.settings"),
      callback: () => {
        const app = this.plugin.app as AppWithInternal;
        if (app.setting) {
          app.setting.open();
          app.setting.openTabById(this.plugin.manifest.id);
        }
      },
    })
  }


  /**
   * Updates the ribbon icon state, tooltip, and mobile status indicator.
   * 更新 Ribbon 图标状态、提示文案及移动端状态指示器。
   * @param status Whether the remote service is connected / 远端服务是否已连接
   */
  updateRibbonIcon(status: boolean) {
    this.ribbonIconStatus = status;
    this.statusBarManager?.setConnected(status);

    // Mobile uses "wifi" fixedly, desktop switches based on status
    // 手机端固定使用 wifi 图标，桌面端根据状态切换
    const iconId = Platform.isMobile ? "wifi" : (status ? "wifi" : "wifi-off");

    // Update mobile floating status dot
    // 更新手机端悬浮状态点
    if (Platform.isMobile) {
      this.updateMobileStatusDot(status);
    }

    if (!this.ribbonIcon) return;

    // Performance optimization: avoid frequent re-renders (e.g. flickering on layout-change)
    // Skip repainting if the expected SVG icon and badge are still attached
    // 性能优化：避免频繁触发（如 layout-change 引起的重复刷新导致闪烁）
    // 如果存在预期的 SVG 图标，且我们自己的红点没被 Obsidian 重排时清理掉，说明状态依然是对的，无需重绘
    const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${iconId}`);
    if (hasCorrectIcon && this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon) {
      if (status) {
        this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.connected") + ")");
      } else {
        this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.disconnected") + ")");
      }
      return;
    }

    // Only remove our own SVG and badge to avoid breaking custom content from plugins like iconic
    // 只移除我们自己的 SVG 和 badge，避免破坏 iconic 等插件的自定义内容
    this.ribbonIcon.querySelectorAll("svg").forEach(el => el.remove());
    if (this.badgeEl) {
      this.badgeEl.remove();
      this.badgeEl = null;
    }

    setIcon(this.ribbonIcon, iconId);

    // Re-create badge
    // 重新创建红点
    this.badgeEl = this.ribbonIcon.createDiv("fns-ribbon-badge");

    if (status) {
      this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.connected") + ")");
    } else {
      this.ribbonIcon.setAttribute("aria-label", $("ui.menu.ribbon_title") + " (" + $("setting.remote.disconnected") + ")");
    }
    this.refreshUpgradeBadge();
  }

  /**
   * Update mobile floating connection status dot.
   * 更新手机端悬浮连接状态小点。
   * @param status Whether the remote service is connected / 远端服务是否已连接
   */
  updateMobileStatusDot(status: boolean) {
    const pos = this.plugin.settings.mobileStatusDotPosition || 'top-right';

    // Menu-bar mode: inject into view-actions, skip floating dot
    // menu-bar 模式：注入到 view-actions，不使用浮动点
    if (pos === 'menu-bar') {
      if (this.mobileStatusDot) {
        this.mobileStatusDot.remove();
        this.mobileStatusDot = null;
      }
      activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      this.updateMobileHeaderIcon(status);
      return;
    }

    // Clean up injected icons when switching to other modes
    // 切换回其他模式时清理注入的按钮
    this.cleanupMobileHeaderIcons();

    // Try to find existing dot in DOM to prevent duplicates
    // 尝试寻找 DOM 中已经存在的点，防止重复创建
    if (!this.mobileStatusDot) {
      this.mobileStatusDot = activeDocument.body.querySelector(".fns-mobile-status-dot");
    }

    if (pos === 'hidden') {
      if (this.mobileStatusDot) {
        this.mobileStatusDot.remove();
        this.mobileStatusDot = null;
      }
      // Ensure thorough cleanup of any remaining dots in DOM
      // 确保彻底清理 DOM 中可能残留的其它的点
      activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      return;
    }

    if (!this.mobileStatusDot) {
      this.mobileStatusDot = activeDocument.body.createDiv("fns-mobile-status-dot");
    }

    // Check for multiple dots and keep only one
    // 检查是否有多个点存在（可能由于插件重载或意外情况产生），只保留一个
    const allDots = activeDocument.body.querySelectorAll(".fns-mobile-status-dot");
    if (allDots.length > 1) {
      allDots.forEach(el => {
        if (el !== this.mobileStatusDot) el.remove();
      });
    }

    // Update position classes
    // Note: Need to remove all possible position classes, not just reset className
    // 更新位置类
    // 注意：这里需要移除所有可能的位置类，而不仅仅是重置 className
    // Reset
    // 重置
    this.mobileStatusDot.className = "fns-mobile-status-dot";
    const posClass = pos === 'top-right' ? 'pos-tr' :
      pos === 'top-left' ? 'pos-tl' :
        pos === 'bottom-right' ? 'pos-br' : 'pos-bl';
    this.mobileStatusDot.addClass(posClass);

    if (pos === "top-left" || pos === "top-right") {
      this.mobileStatusDot.addClass("fns-mobile-sync-icon");
      this.mobileStatusDot.setAttribute("role", "img");
      this.renderMobileStatus();
    } else {
      this.mobileStatusDot.empty();
      this.mobileStatusDot.removeAttribute("role");
      this.mobileStatusDot.removeAttribute("aria-label");
      this.mobileStatusDot.removeAttribute("data-sync-icon");
      this.mobileStatusDot.toggleClass("is-connected", status);
    }
  }

  private mobileVisual = {icon: "wifi-off", label: $("setting.remote.disconnected"), pct: 0};

  paintMobileStatus(icon: string, label: string, pct: number): void {
    if (!Platform.isMobile) return;
    this.mobileVisual = {icon, label, pct};
    this.renderMobileStatus();
  }

  private renderMobileStatus(): void {
    const {icon, label, pct} = this.mobileVisual;
    const el = this.mobileStatusDot;
    if (el?.hasClass("fns-mobile-sync-icon")) {
      if (el.dataset.syncIcon !== icon) {
        el.dataset.syncIcon = icon;
        el.empty();
        if (icon !== "ring") setIcon(el, icon);
      }
      if (icon === "ring") el.setCssProps({"--fns-progress": pct + "%"});
      el.setAttribute("aria-label", label);
    }
    if (this.plugin.settings?.mobileStatusDotPosition === "menu-bar" && typeof activeDocument !== "undefined") {
      activeDocument.querySelectorAll<HTMLElement>(".fns-status-action").forEach(btn => this.paintHeaderStatusAction(btn));
    }
  }

  private paintHeaderStatusAction(btn: HTMLElement): void {
    const {icon, label, pct} = this.mobileVisual;
    const useNativeSvgRing = icon === "ring" && usesNativeChromeHeader();
    const targetIcon = useNativeSvgRing ? ensureSyncRingIcon(pct) : icon;
    if (btn.dataset.syncIcon !== targetIcon) {
      btn.dataset.syncIcon = targetIcon;
      btn.empty();
      if (icon === "ring" && !useNativeSvgRing) {
        const ring = btn.createSpan("fns-header-progress-ring");
        ring.setCssProps({"--fns-progress": pct + "%"});
      } else {
        setIcon(btn, targetIcon);
      }
      const badge = btn.createDiv("fns-ribbon-badge");
      const showBadge = !!(this.plugin.settings?.showUpgradeBadge && this.plugin.versionManager?.hasNewVersion?.());
      badge.toggleClass("fns-hidden", !showBadge);
    } else if (icon === "ring" && !useNativeSvgRing) {
      btn.querySelector<HTMLElement>(".fns-header-progress-ring")?.setCssProps({"--fns-progress": pct + "%"});
    }
    btn.setAttribute("aria-label", $("ui.menu.ribbon_title") + " · " + label);
  }

  /**
   * Inject or update FNS status icon in view-actions (menu-bar mode).
   * 注入或更新 view-actions 中的 FNS 状态图标（menu-bar 模式）。
   * @param status Whether the remote service is connected / 远端服务是否已连接
   */
  updateMobileHeaderIcon(status: boolean) {
    this.mobileHeaderIconStatus = status;
    const iconId = status ? 'wifi' : 'wifi-off';

    this.plugin.app.workspace.iterateRootLeaves((leaf: WorkspaceLeaf) => {
      const view = leaf.view;
      if (!view?.containerEl) return;

      // containerEl is usually .workspace-leaf-content, query .view-actions downward
      // containerEl 通常是 .workspace-leaf-content，直接向下查询 .view-actions
      const viewActions = (view.containerEl.querySelector('.view-actions')
        ?? view.containerEl.closest?.('.workspace-leaf-content')?.querySelector('.view-actions')) as HTMLElement | null;
      if (!viewActions) return;

      const existingBtns = Array.from(viewActions.querySelectorAll<HTMLElement>('.fns-status-action'));
      if (existingBtns.length === 1 && existingBtns[0].getAttribute('data-fns-icon') === iconId) {
        return;
      }

      const itemView = view as unknown as Partial<ItemView>;
      let btn: HTMLElement | null = null;
      if (typeof itemView.addAction === 'function') {
        // Use official ItemView.addAction() so Obsidian 1.16+ native mobile chrome (_navActions)
        // registers the button and syncs icon changes when recreating on status toggle.
        // 通过官方 ItemView.addAction() 创建/替换按钮，确保 Obsidian 1.16+ 原生移动端顶栏
        // （_navActions）能注册按钮并在状态切换时同步更新图标。
        existingBtns.forEach(el => el.remove());
        btn = itemView.addAction(
          iconId,
          $("ui.menu.ribbon_title"),
          (e: MouseEvent) => this.showRibbonMenu(e, btn ?? undefined)
        );
        btn.addClass('fns-status-action', 'fns-ribbon-container');
      } else {
        // Fallback for non-ItemView leaves that still expose .view-actions
        // 非 ItemView 视图的降级兜底：直接向 .view-actions 注入按钮
        existingBtns.slice(1).forEach(el => el.remove());
        btn = existingBtns[0] ?? viewActions.createEl('button', {
          cls: 'clickable-icon view-action fns-status-action fns-ribbon-container',
          attr: { 'aria-label': $("ui.menu.ribbon_title") }
        });
        if (existingBtns.length === 0) {
          viewActions.prepend(btn);
        }
        btn.empty();
        setIcon(btn, iconId);
        const fallbackBtn = btn;
        btn.onclick = (e: MouseEvent) => this.showRibbonMenu(e, fallbackBtn);
      }

      btn.setAttribute('data-fns-icon', iconId);
      if (!btn.querySelector('.fns-ribbon-badge')) {
        btn.createDiv("fns-ribbon-badge");
      }
    });
    this.refreshUpgradeBadge();
  }

  /**
   * Remove all injected FNS status icons from view-actions.
   * 清理所有注入到 view-actions 中的 FNS 状态图标。
   */
  cleanupMobileHeaderIcons() {
    this.plugin.app.workspace.iterateRootLeaves((leaf: WorkspaceLeaf) => {
      const root = leaf.view?.containerEl?.closest?.('.workspace-leaf-content') ?? leaf.view?.containerEl;
      root?.querySelectorAll('.fns-status-action').forEach(el => el.remove());
    });
    activeDocument.querySelectorAll('.fns-status-action').forEach(el => el.remove());
  }

  /**
   * Cleanup UI elements.
   * 清理 UI 元素。
   */
  unload() {
    this.ribbonIcon?.remove();
    this.statusBarManager?.unload();
    this.historyStatusBarItem?.remove();
    this.shareStatusBarItem?.remove();
    this.logStatusBarItem?.remove();
    this.recycleBinStatusBarItem?.remove();

    if (this.mobileStatusDot) {
      this.mobileStatusDot.remove();
      this.mobileStatusDot = null;
    }
    // Ensure thorough cleanup of any remaining dots in DOM
    // 确保彻底清理 DOM 中可能残留的其它的点
    activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
    // Clean up icons injected into view-actions
    // 清理注入到 view-actions 中的图标
    this.cleanupMobileHeaderIcons();
  }

  /**
   * Refreshes the upgrade notification badge on ribbon and view-actions icons.
   * 刷新 Ribbon 图标及 view-actions 按钮上的更新红点标记。
   */
  refreshUpgradeBadge() {
    // 1. Validate and clean up redundant version badges
    // 1. 实时校验插件和服务器版本并自动清除不需要的红点标记
    this.plugin.versionManager.validateAndRefreshTags();

    const hasNew = this.plugin.versionManager.hasNewVersion();

    // Only show on external icons if setting is enabled
    // 只有在开启了显示红点设置时才在外部图标上显示
    const ribbonShow = (this.plugin.settings.showUpgradeBadge && hasNew) ? "block" : "none";

    if (this.badgeEl) {
      this.badgeEl.toggleClass("fns-hidden", ribbonShow === "none");
    }
    // Sync badge on view-actions status icon
    // 同步更新 view-actions 状态图标上的红点
    activeDocument.querySelectorAll('.fns-status-action .fns-ribbon-badge').forEach((el) => {
      (el as HTMLElement).toggleClass("fns-hidden", ribbonShow === "none");
    });
    // Notify SyncLogView and other subscribers to refresh their upgrade badge reactively
    // 通知同步日志视图等订阅者实时刷新升级红点
    (this.plugin.app?.workspace as unknown as { trigger?: (name: string) => void } | undefined)?.trigger?.("fns:upgrade-badge-change");
  }

  /**
   * Updates the status bar progress indicator.
   * 更新状态栏进度指示器。
   * @param text Status text to display / 要显示的状态文本
   * @param current Current completed item count / 当前已完成数量
   * @param total Total item count / 总数量
   * @param counts Optional compact failure/warning counts / 可选的失败/告警数量
   */
  updateStatusBar(text: string, current?: number, total?: number, counts?: StatusIssueCounts) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total, counts);
    }
  }

  /**
   * Set sync status and toggle spinner animation.
   * 设置同步状态 → 切换颜色动画。
   * @param syncing Whether a sync operation is active / 是否正在同步
   */
  setSyncStatus(syncing: boolean) {
    if (!this.plugin.settings.showSyncIndicator) return;
    // Handle both ribbon icon and view-actions buttons
    // 同步处理 ribbon 图标和 view-actions 按钮
    [this.ribbonIcon, ...Array.from(activeDocument.querySelectorAll('.fns-status-action'))].forEach(el => {
      if (!el) return;
      if (syncing) {
        if (!el.querySelector('.fns-sync-spinner')) {
          const spinner = el.createDiv('fns-sync-spinner');
          setIcon(spinner, 'refresh-cw');
        }
      } else {
        el.querySelector('.fns-sync-spinner')?.remove();
      }
    });
  }



  /**
   * Refresh the visibility of the concurrency control status bar indicator.
   * 刷新并发控制状态栏指示器的显示状态。
   */
  public refreshConcurrencyIndicator() {
    if (!this.concurrencyStatusBarItem) return;

    const isEnabled = this.plugin.settings.concurrencyControlEnabled;
    const isShow = this.plugin.settings.showConcurrencyIndicator;

    if (isEnabled && isShow) {
      this.concurrencyStatusBarItem.removeClass("fns-hidden");
      this.concurrencyStatusBarItem.addClass("fns-status-bar-item");
      const limit = this.plugin.settings.maxConcurrentUploads;
      this.concurrencyStatusBarItem.setAttribute("title", $("setting.sync.concurrency_limit_tip", { count: limit }));
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
    } else {
      this.concurrencyStatusBarItem.addClass("fns-hidden");
      this.concurrencyStatusBarItem.removeClass("fns-status-bar-item");
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
      this.concurrencyStatusBarItem.removeAttribute("title");
    }
  }

  /**
   * Detects whether Obsidian renders context menus natively
   * (desktop `nativeMenus` setting or mobile `has-native-chrome` native interface).
   * 检测当前 Obsidian 是否使用原生菜单（桌面端 `nativeMenus` 设置或移动端 `has-native-chrome` 原生界面）。
   * @returns Whether native menus are active / 当前是否启用原生菜单
   */
  isUsingNativeMenu(): boolean {
    if (Platform.isMobile) {
      if (typeof activeDocument !== "undefined" && activeDocument.body?.classList?.contains("has-native-chrome")) {
        return true;
      }
      let nativeChrome = false;
      this.plugin.app.workspace.iterateRootLeaves?.((leaf: WorkspaceLeaf) => {
        if (leaf.view?.containerEl?.ownerDocument?.body?.classList?.contains("has-native-chrome")) {
          nativeChrome = true;
        }
      });
      return nativeChrome;
    }

    const vault = this.plugin.app.vault as unknown as { getConfig?: (key: string) => unknown };
    const nativeMenus = vault?.getConfig?.("nativeMenus");
    if (typeof nativeMenus === "boolean") {
      return nativeMenus;
    }
    // Obsidian enables native menus by default on macOS and disables them by default on Windows/Linux.
    // Obsidian 在 macOS 上默认开启原生菜单，在 Windows/Linux 上默认关闭。
    return Boolean(Platform.isMacOS);
  }

  /**
   * Builds and displays the main plugin context menu from the ribbon or header icon.
   * 构建并弹出 Ribbon 或顶栏图标对应的插件主菜单。
   * @param event Triggering mouse event, if available / 触发菜单的鼠标事件（可选）
   * @param anchorEl Anchor button element used when the event lacks coordinates (e.g. mobile native chrome synthetic click) / 触发事件缺少坐标时的锚点按钮（例如移动端原生顶栏转发的合成点击）
   */
  showRibbonMenu(event?: MouseEvent, anchorEl?: HTMLElement) {
    if (this.activeMenu) {
      this.activeMenu.hide();
      this.activeMenu = null;
      return;
    }

    const menu = new Menu();
    this.activeMenu = menu;

    const menuWithHide = menu as unknown as MenuWithHide;
    const originalHide = () => {
      (Object.getPrototypeOf(menuWithHide) as { hide: () => void }).hide.call(menuWithHide);
    };
    menuWithHide.hide = () => {
      this.activeMenu = null;
      originalHide();
    };

    if (this.plugin.websocket.isRegister) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("pause")
          .setTitle($("ui.menu.disable_sync"))
          .onClick(async () => {
            cancelSync(this.plugin);
            void this.plugin.websocket.unRegister(true);
            showSyncNotice($("ui.menu.disable_sync_desc"));
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.disable_sync_desc"));
      });
    } else {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("play")
          .setTitle($("ui.menu.enable_sync"))
          .onClick(async () => {
            void this.plugin.websocket.register();
            showSyncNotice($("ui.menu.enable_sync_desc"));
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.enable_sync_desc"));
      });
    }
    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      const isCurrentlySyncing = this.plugin.isSyncing || this.plugin.syncState.activeSyncContext !== null;
      const isRunningIncremental = isCurrentlySyncing && this.plugin.currentSyncType === 'incremental';
      const isBlockedByFull      = isCurrentlySyncing && this.plugin.currentSyncType === 'full';

      item
        .setIcon("cloud")
        .setTitle($("ui.menu.default_sync"))
        .onClick(async () => {
          if (isRunningIncremental) {
            cancelSync(this.plugin);
          } else if (isBlockedByFull) {
            showSyncNotice($("ui.menu.cancel_full_first"));
          } else {
            void startupSync(this.plugin);
          }
        });

      const dom = (item as unknown as MenuItemWithDom).dom;
      dom.setAttribute("aria-label", $("ui.menu.default_sync_desc"));

      if (isRunningIncremental) {
        const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
        if (titleEl) {
          const spinner = titleEl.createSpan({ cls: "fns-menu-sync-spinner" });
          setIcon(spinner, "refresh-cw");
        }
      } else if (isBlockedByFull) {
        dom.addClass("fns-menu-item-disabled");
      }
    });
    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      const isCurrentlySyncing = this.plugin.isSyncing || this.plugin.syncState.activeSyncContext !== null;
      const isRunningFull         = isCurrentlySyncing && this.plugin.currentSyncType === 'full';
      const isBlockedByIncremental = isCurrentlySyncing && this.plugin.currentSyncType === 'incremental';

      item
        .setIcon("cloudy")
        .setTitle($("ui.menu.full_sync"))
        .onClick(async () => {
          if (isRunningFull) {
            cancelSync(this.plugin);
          } else if (isBlockedByIncremental) {
            showSyncNotice($("ui.menu.cancel_default_first"));
          } else {
            void startupFullSync(this.plugin);
          }
        });

      const dom = (item as unknown as MenuItemWithDom).dom;
      dom.setAttribute("aria-label", $("ui.menu.full_sync_desc"));

      if (isRunningFull) {
        const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
        if (titleEl) {
          const spinner = titleEl.createSpan({ cls: "fns-menu-sync-spinner" });
          setIcon(spinner, "refresh-cw");
        }
      } else if (isBlockedByIncremental) {
        dom.addClass("fns-menu-item-disabled");
      }
    });

    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle($("ui.log.title"))
        .setIcon("arrow-down-up")
        .onClick(() => {
          void this.plugin.activateLogView();
        });
    });


    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("lucide-archive-x")
        .setTitle($("ui.recycle_bin.title"))
        .onClick(async () => {
          new RecycleBinModal(this.plugin.app, this.plugin).open();
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.recycle_bin.title"));
    });

    // Sharing (X) menu item, always shown
    // 分享中（X）菜单项，任何时刻都显示
    const sharedCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      const isActive = this.plugin.shareIndicatorManager?.isFilterActive ?? false;
      item
        .setIcon("share-2")
        .setTitle($("ui.menu.sharing", { count: sharedCount }))
        .setChecked(isActive)
        .onClick(async () => {
          this.plugin.shareIndicatorManager?.toggleFilter();
          // Reveal native file explorer sidebar (filter only applies to native file explorer)
          // 激活原生文件浏览器侧边栏（筛选仅作用于原生文件浏览器）
          const leaves = this.plugin.app.workspace.getLeavesOfType("file-explorer");
          if (leaves.length > 0) {
            void this.plugin.app.workspace.revealLeaf(leaves[0]);
          }
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.sharing_desc"));

      // Async fetch share list and update title
      // 异步获取分享列表并更新标题
      if (this.plugin.websocket.isAuth) {
        void this.plugin.shareIndicatorManager?.syncWithServer().then(() => {
          const newCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
          if (this.activeMenu === menu) {
            item.setTitle($("ui.menu.sharing", { count: newCount }));
          }
        });
      }
    });

    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("monitor")
        .setTitle($("ui.system.websocketClients"))
        .onClick(async () => {
          const { WSClientsModal } = await import("../../views/ws-clients-modal");
          new WSClientsModal(this.plugin.app, this.plugin).open();
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.system.websocketClients"));

      // Asynchronously fetch online client count and update the menu item title
      // 异步获取在线客户端数量并更新菜单项
      if (this.plugin.websocket.isAuth) {
        void this.plugin.api.getWSClients().then(clients => {
          const count = clients?.length || 0;
          if (count > 0 && this.activeMenu === menu) {
            item.setTitle($("ui.system.websocketClients") + ` (${count})`);
          }
        });
      }
    });

    // Conflicted notes menu item
    // 冲突笔记选项
    const conflictedCount = this.plugin.syncState.conflictedPaths.size;
    if (this.plugin.websocket.isAuth && conflictedCount > 0) {
      menu.addSeparator();
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("alert-triangle")
          .setTitle($("ui.menu.conflicts") + ` (${conflictedCount})`)
          .onClick(async () => {
            const { ConflictListModal } = await import("../../views/conflict-list-modal");
            new ConflictListModal(this.plugin.app, this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.conflicts"));
      });
    }

    menu.addSeparator();
    menu.addItem((item: MenuItem) => {
      item
        .setIcon("settings")
        .setTitle($("ui.menu.settings"))
        .onClick(async () => {
          (this.plugin.app as AppWithInternal).setting?.open();
          (this.plugin.app as AppWithInternal).setting?.openTabById(this.plugin.manifest.id);
        });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.settings"));
    });

    const showVersion = this.plugin.settings.showVersionInfo;
    const pluginNew = this.plugin.versionManager.isPluginNew();
    const serverVersion = this.plugin.versionManager.getVersionData().server.current;
    const serverNew = this.plugin.versionManager.isServerNew();
    const useNativeMenu = this.isUsingNativeMenu();

    const showPlugin = showVersion || pluginNew;
    const showServer = serverVersion && (showVersion || serverNew);

    menu.addSeparator();

    if (showPlugin) {
      const onPluginVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'plugin').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.plugin") + ": v" + this.plugin.manifest.version + (pluginNew && useNativeMenu ? " ↑" : "");
        item.setTitle(title)
          .setIcon("info")
          .onClick(onPluginVersionClick);

        if (pluginNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("pluginVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          if (!useNativeMenu) {
            const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
            if (titleEl) {
              if (!titleEl.querySelector(".fns-menu-badge")) {
                const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon" });
                setIcon(iconSpan, "circle-arrow-up");

                // Add red dot after text
                // 文字后面右上红点
                titleEl.createSpan({ cls: "fns-menu-badge" });
              }
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.plugin_desc"));
        }
      });
    }

    if (showServer) {
      if (showPlugin) {
        menu.addSeparator();
      }
      const onServerVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'server').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.server") + ": v" + serverVersion + (serverNew && useNativeMenu ? " ↑" : "");
        item.setTitle(title)
          .setIcon("server")
          .onClick(onServerVersionClick);

        if (serverNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("serverVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          if (!useNativeMenu) {
            const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
            if (titleEl) {
              if (!titleEl.querySelector(".fns-menu-badge")) {
                const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon fns-update-icon-sm" });
                setIcon(iconSpan, "circle-arrow-up");

                // Add red dot after text
                // 文字后面右上红点
                titleEl.createSpan({ cls: "fns-menu-badge" });
              }
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.server_desc"));
        }
      });
    }

    // Native mobile chrome (_navActions) forwards taps as synthetic MouseEvents with (0, 0) coordinates;
    // fall back to the .view-actions top-right rect (matching the native "More options" menu position)
    // or the anchor button's rect so the menu does not jump to (0, 0).
    // 移动端原生顶栏（_navActions）会将点击转发为坐标为 (0, 0) 的合成 MouseEvent；
    // 此时参考 .view-actions 右上角坐标（与原生“更多选项”菜单弹出位置一致）或锚点按钮坐标，避免菜单偏移到 (0, 0)。
    const hasEventCoords = Boolean(event && (event.clientX !== 0 || event.clientY !== 0));
    const anchor = anchorEl ?? this.ribbonIcon;

    if (hasEventCoords && event) {
      menu.showAtMouseEvent(event);
    } else if (anchor) {
      menu.setParentElement(anchor);
      const viewActionsEl = anchor.closest?.<HTMLElement>('.view-actions');
      const viewActionsRect = viewActionsEl?.getBoundingClientRect();
      const hasViewActionsRect = Boolean(viewActionsRect && (viewActionsRect.width > 0 || viewActionsRect.height > 0));
      const rect = hasViewActionsRect && viewActionsRect ? viewActionsRect : anchor.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        const winWidth = anchor.ownerDocument?.defaultView?.innerWidth ?? 0;
        const preferLeft = hasViewActionsRect || (winWidth > 0 && rect.left + rect.width / 2 > winWidth / 2);
        menu.showAtPosition(
          preferLeft
            ? { x: rect.right, y: hasViewActionsRect ? rect.top : rect.bottom, overlap: true, left: true }
            : { x: rect.left, y: rect.bottom },
          anchor.ownerDocument
        );
      } else {
        menu.showAtPosition({ x: 0, y: 0 });
      }
    } else {
      menu.showAtPosition({ x: 0, y: 0 });
    }
  }

  /**
   * Update status bar share icon color based on active note's share status.
   * 根据当前活动笔记的分享状态更新状态栏分享图标颜色。
   */
  updateShareIconColor(): void {
    if (!this.shareStatusBarItem) return;
    const activeFile = this.plugin.app.workspace.getActiveFile();
    const isShared = activeFile
      && !isExternalPath(activeFile.path)
      && this.plugin.shareIndicatorManager?.hasPath(activeFile.path);

    const svg = this.shareStatusBarItem.querySelector("svg");
    if (svg) {
      svg.toggleClass("fns-success-text", !!isShared);
    }
  }

  /**
   * Removes a path from the conflicted paths set and refreshes the conflict badge.
   * 从冲突路径集合中移除指定路径并刷新冲突角标。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  removeConflictedPath(path: string): void {
    const normalizedPath = normalizePath(path);
    this.plugin.syncState.dropConflict(
      normalizedPath,
      (paths) => this.plugin.localStorageManager.setConflictedPaths(paths),
      () => this.plugin.statusBarManager.updateConflictBadge()
    );
  }

  /**
   * Opens the conflict resolution modal for the specified conflicted note path.
   * 打开指定冲突笔记路径的冲突解决弹窗。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  async openConflictResolverForPath(path: string) {
    if (isExternalPath(path)) {
      this.plugin.syncState.dropConflict(path,
        paths => this.plugin.localStorageManager.setConflictedPaths(paths),
        () => this.plugin.statusBarManager.updateConflictBadge());
      new Notice($("ui.conflict.external_skipped"));
      return;
    }
    const normalizedPath = normalizePath(path);
    if (!this.plugin.syncState.conflictedPaths.has(normalizedPath)) {
      new Notice($("ui.conflict.resolved_notice") || "冲突已解决");
      return;
    }
    const file = this.plugin.app.vault.getFileByPath(normalizedPath);
    if (!file) {
      // The conflicted note no longer exists (usually deleted on another device):
      // drop the stale record so the conflict list cannot keep an item that does nothing,
      // and open note history so the user can still restore a server version.
      // 冲突记录指向的笔记已不存在（通常是在其他设备上被删除）：
      // 清理这条失效记录，避免冲突列表里出现点了没反应的幽灵条目，
      // 同时打开笔记历史，方便从服务端历史版本恢复。
      this.plugin.syncState.dropConflict(
        normalizedPath,
        (paths) => this.plugin.localStorageManager.setConflictedPaths(paths),
        () => this.plugin.statusBarManager.updateConflictBadge()
      );
      new Notice($("ui.conflict.missing_local", { path: normalizedPath }) || $("ui.conflict.original_missing") || "原文件不存在，可能已被删除");
      new NoteHistoryModal(this.plugin.app, this.plugin, normalizedPath).open();
      return;
    }

    try {
      const backup = await readConflictBackups(this.plugin, normalizedPath);
      let { baseContent, remoteContent: serverContent } = backup;
      let remoteAvailable = backup.remoteExists && !backup.remoteUnreadable;

      const local = await readConflictSide(() => readVaultNoteText(this.plugin.app, file));

      interface SyncLogItem {
        path?: string;
        action?: string;
        message?: string;
      }
      const logs = SyncLogManager.getInstance().getLogs();
      const targetLog = (logs as SyncLogItem[]).find((l) => l.path && normalizePath(l.path) === normalizedPath && l.action === "NoteManualMergeConflict");
      let serverHash = "";
      if (targetLog && targetLog.message) {
        try {
          const conflictData = JSON.parse(targetLog.message) as Record<string, unknown>;
          serverHash = typeof conflictData.serverHash === "string" ? conflictData.serverHash : "";
          if (!backup.remoteExists && typeof conflictData.serverContent === "string") {
            serverContent = conflictData.serverContent;
            remoteAvailable = true;
          }
          if (!baseContent && typeof conflictData.baseContent === "string") {
            baseContent = conflictData.baseContent;
          }
        } catch {
          // Ignore JSON parse error
          // 忽略 JSON 解析错误
        }
      }

      const { ConflictResolveModal } = await import("../../views/conflict-resolve-modal");
      new ConflictResolveModal(this.plugin.app, this.plugin, file, local.content, serverContent, baseContent, serverHash, local.unreadable, !remoteAvailable).open();
    } catch (e) {
      console.error("Failed to open conflict resolver for path:", e);
      new Notice($("ui.conflict.open_failed", { path: normalizedPath }));
    }
  }
}


