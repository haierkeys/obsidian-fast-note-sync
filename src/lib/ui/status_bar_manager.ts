/**
 * Status bar progress indicator and conflict badge manager.
 * 状态栏进度指示器与冲突角标管理器。
 */

import { setIcon } from 'obsidian';
import type FastSync from '../../main';
import { $ } from '../../i18n/lang';

export interface StatusIssueCounts {
  failed?: number;
  warned?: number;
}

/**
 * Manages the status bar progress indicator.
 * 专门管理状态栏进度指示器。
 */
export class StatusBarManager {
  private plugin: FastSync;

  // DOM elements
  // DOM 元素
  private statusBarItem: HTMLElement | null = null;
  private statusBarPhaseLabel: HTMLElement | null = null;
  private statusBarProgressBar: HTMLElement | null = null;
  private statusBarFill: HTMLElement | null = null;
  private statusBarPct: HTMLElement | null = null;
  private statusBarCheck: HTMLElement | null = null;
  private statusBarCounts: HTMLElement | null = null;
  private statusBarFailedCountBadge: HTMLElement | null = null;
  private statusBarFailedCount: HTMLElement | null = null;
  private statusBarWarnCountBadge: HTMLElement | null = null;
  private statusBarWarnCount: HTMLElement | null = null;
  // Failed-item red dot badge (now shows unresolved conflicted note count only)
  // 失败项红点（现在改用只显示未解决的冲突笔记数量）
  private statusBarFailedBadge: HTMLElement | null = null;

  // Progress protection to prevent regression
  // 进度值保护，确保不回退
  private lastPct = 0;
  private connected = false;
  private connectionIcon: HTMLElement | null = null;
  private resetTimer: number | null = null;

  /**
   * Creates a new StatusBarManager instance.
   * 创建新的 StatusBarManager 实例。
   * @param plugin Plugin instance / 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  /**
   * Initialize status bar and pre-create DOM elements.
   * 初始化状态栏，并预先创建所有子 DOM 元素，消除闪烁。
   */
  init(): void {
    if (this.statusBarItem) return;

    this.statusBarItem = this.plugin.addStatusBarItem();
    this.statusBarItem.addClass("fns-hidden");
    this.statusBarItem.addClass("fast-note-sync-status-bar-progress");

    // Create phase label (↑ / ↓)
    // 创建阶段标签
    this.statusBarPhaseLabel = this.statusBarItem.createSpan("fns-phase-label");

    // Create progress bar
    // 创建进度条轨道与填充
    this.statusBarProgressBar = this.statusBarItem.createDiv("fast-note-sync-progress-bar");
    this.statusBarFill = this.statusBarProgressBar.createDiv("fast-note-sync-progress-fill");

    // Create check icon
    // 创建完成勾号
    this.statusBarCheck = this.statusBarItem.createSpan("fast-note-sync-progress-check fns-status-bar-check fns-hidden");
    setIcon(this.statusBarCheck, "check");

    // Create compact failure/warning count badges
    // 创建紧凑的失败与告警数量指示器
    this.statusBarCounts = this.statusBarItem.createSpan("fns-status-bar-counts fns-hidden");
    this.statusBarFailedCountBadge = this.statusBarCounts.createSpan("fns-status-issue-count is-error fns-hidden");
    const failedIcon = this.statusBarFailedCountBadge.createSpan("fns-status-issue-icon");
    setIcon(failedIcon, "circle-alert");
    this.statusBarFailedCount = this.statusBarFailedCountBadge.createSpan("fns-status-issue-num");

    this.statusBarWarnCountBadge = this.statusBarCounts.createSpan("fns-status-issue-count is-warning fns-hidden");
    const warnIcon = this.statusBarWarnCountBadge.createSpan("fns-status-issue-icon");
    setIcon(warnIcon, "alert-triangle");
    this.statusBarWarnCount = this.statusBarWarnCountBadge.createSpan("fns-status-issue-num");

    // Create percentage or text node
    // 创建百分比或文本节点
    this.statusBarPct = this.statusBarItem.createDiv("fast-note-sync-progress-text fns-progress-pct");

    // Create failed-item red dot badge, hidden until there are unresolved conflicts.
    // 创建失败项/冲突项红点，冲突数为 0 时隐藏。
    this.statusBarFailedBadge = this.statusBarItem.createSpan("fns-status-bar-failed-badge fns-hidden");

    // Clicking the status bar triggers the Conflict List Modal to resolve conflicts quickly.
    // 点击状态栏图标直接一键弹出未解决的冲突文件列表窗口。
    this.statusBarItem.addEventListener("click", () => {
      const count = this.plugin.syncState.conflictedPaths.size;
      if (count > 0) {
        void (async () => {
          const { ConflictListModal } = await import("../../views/conflict-list-modal");
          new ConflictListModal(this.plugin.app, this.plugin).open();
        })();
      }
    });

    // Render badge count on init
    // 初始化时进行一次红点计数更新
    this.updateConflictBadge();
    this.connectionIcon = this.statusBarItem.createSpan("fns-connection-icon");
    this.connected = !!this.plugin.websocket?.isAuth;
    this.hide();
  }

  setConnected(connected: boolean): void {
    if (connected === this.connected) return;
    this.connected = connected;
    this.hide();
  }

  private cancelReset(): void {
    if (this.resetTimer !== null) window.clearTimeout(this.resetTimer);
    this.resetTimer = null;
  }

  private setIssueCounts(failed: number, warned: number): void {
    const f = Math.max(0, Math.floor(Number.isFinite(failed) ? failed : 0));
    const w = Math.max(0, Math.floor(Number.isFinite(warned) ? warned : 0));
    const visible = f > 0 || w > 0;
    this.statusBarCounts?.toggleClass("fns-hidden", !visible);
    this.statusBarFailedCountBadge?.toggleClass("fns-hidden", f <= 0);
    this.statusBarWarnCountBadge?.toggleClass("fns-hidden", w <= 0);
    this.statusBarFailedCount?.setText(f > 0 ? String(f) : "");
    this.statusBarWarnCount?.setText(w > 0 ? String(w) : "");
  }

  private extractIssueCounts(text: string, explicit?: StatusIssueCounts): { failed: number; warned: number } {
    if (explicit) {
      const failed = Math.max(0, Math.floor(Number.isFinite(explicit.failed) ? (explicit.failed ?? 0) : 0));
      const warned = Math.max(0, Math.floor(Number.isFinite(explicit.warned) ? (explicit.warned ?? 0) : 0));
      if (failed > 0 || warned > 0) return { failed, warned };
    }
    let failed = 0;
    let warned = 0;
    for (const seg of text.split(/\s*·\s*/).map(s => s.trim()).filter(Boolean)) {
      const count = seg.match(/\d+/)?.[0];
      if (!count) continue;
      if (seg === $("ui.status.completed_with_failures", { count }) || /\bitems? failed\b|项失败|項失敗/i.test(seg)) {
        failed = Number(count);
      } else if (/\bwarnings?\b|项告警|項告警|警告/i.test(seg)) {
        warned = Number(count);
      }
    }
    return { failed, warned };
  }

  private publish(icon: string, label: string, duration = 0, showPct = true): void {
    this.cancelReset();
    if (!this.connected) {
      this.hide();
      return;
    }
    this.connectionIcon?.addClass("fns-hidden");
    this.statusBarPct?.toggleClass("fns-hidden", !showPct);
    this.statusBarItem?.setAttribute("aria-label", label);
    this.plugin.menuManager?.paintMobileStatus(icon, label, this.lastPct);
    if (duration) this.resetTimer = window.setTimeout(() => this.hide(), duration);
  }

  /**
   * Remove status bar item on unload.
   * 卸载时移除状态栏。
   */
  unload(): void {
    this.cancelReset();
    this.connectionIcon = null;
    this.statusBarCounts = null;
    this.statusBarFailedCountBadge = null;
    this.statusBarFailedCount = null;
    this.statusBarWarnCountBadge = null;
    this.statusBarWarnCount = null;
    if (this.statusBarItem) {
      this.statusBarItem.remove();
      this.statusBarItem = null;
    }
  }

  /**
   * Update the conflict number badge based on unresolved conflictedPaths.
   * 更新状态栏上的未解决冲突数量角标，排重且未解决前绝对不会消失。
   */
  updateConflictBadge(): void {
    if (!this.statusBarFailedBadge) return;
    const count = this.plugin.syncState.conflictedPaths?.size || 0;
    if (count > 0) {
      this.statusBarFailedBadge.removeClass("fns-hidden");
      this.statusBarFailedBadge.setText(count > 99 ? "99+" : String(count));
      
      // Use native HTML title attribute on the badge span itself so it triggers a lightweight hover popup and never covers other icons
      // 在角标 span 自身上使用标准 title 属性，提供轻量级的原生提示，彻底防范 Obsidian 黑色气泡过大覆盖其它邻近按钮
      const tooltip = $("ui.conflict.tooltip", { count });
      this.statusBarFailedBadge.setAttribute("title", tooltip);

      if (this.statusBarItem) {
        this.statusBarItem.removeClass("fns-hidden");
      }
    } else {
      this.statusBarFailedBadge.addClass("fns-hidden");
      this.statusBarFailedBadge.setText("");
      this.statusBarFailedBadge.removeAttribute("title");
    }
  }

  /**
   * Dynamic rich render called by SyncProgressTracker.
   * 由进度追踪器触发的富渲染。
   * @param pct Progress percentage (0-100) / 进度百分比（0-100）
   * @param detail Hover tooltip detail text / 悬停提示详情文本
   * @param phase Current sync phase / 当前同步阶段
   */
  render(pct: number, detail: string, phase: 'hash' | 'upload' | 'download' | 'idle'): void {
    if (!this.statusBarItem || !this.connected) return;

    this.statusBarItem.removeClass("fns-hidden");
    this.statusBarItem.addClass("fns-status-bar-progress");

    // 1. Update Phase Label
    // 1. 更新阶段标签
    if (this.statusBarPhaseLabel) {
      if (phase === 'hash') {
        this.statusBarPhaseLabel.setText('🔍');
        this.statusBarPhaseLabel.removeClass("fns-hidden");
      } else if (phase === 'upload') {
        this.statusBarPhaseLabel.setText('↑');
        this.statusBarPhaseLabel.removeClass("fns-hidden");
      } else if (phase === 'download') {
        this.statusBarPhaseLabel.setText('↓');
        this.statusBarPhaseLabel.removeClass("fns-hidden");
      } else {
        this.statusBarPhaseLabel.setText('');
        this.statusBarPhaseLabel.addClass("fns-hidden");
      }
    }

    // 2. Update Progress Bar
    // 2. 更新进度条
    if (pct < this.lastPct) {
      pct = this.lastPct;
    } else {
      this.lastPct = pct;
    }

    if (this.statusBarFill) {
      this.statusBarFill.setCssProps({ width: `${pct}%` });
    }

    if (this.statusBarPct) {
      this.statusBarPct.setText(`${pct}%`);
    }

    if (pct === 100) {
      this.showCompleted();
    } else {
      this.setIssueCounts(0, 0);
      this.publish("ring", detail || $("ui.status.syncing") + " " + pct + "%");
      if (this.statusBarProgressBar) this.statusBarProgressBar.removeClass("fns-hidden");
      if (this.statusBarCheck) this.statusBarCheck.addClass("fns-hidden");
    }
  }

  /**
   * Classical update signature for backward compatibility.
   * 经典更新签名，用于向后兼容及零星单点调用。
   * @param text Status text or tooltip / 状态文本或提示信息
   * @param current Current progress count / 当前进度计数
   * @param total Total item count / 总项目数
   * @param counts Optional compact failure/warning counts / 可选的失败/告警数量
   */
  update(text: string, current?: number, total?: number, counts?: StatusIssueCounts): void {
    if (!this.statusBarItem) return;

    const hasExplicitCounts = !!counts && ((counts.failed ?? 0) > 0 || (counts.warned ?? 0) > 0);
    if (!text && !hasExplicitCounts && current === undefined && total === undefined) {
      this.hide();
      return;
    }

    this.statusBarItem.removeClass("fns-hidden");

    if (current !== undefined && total !== undefined && total > 0) {
      this.render(Math.min(100, Math.round((current / total) * 100)), text, "idle");
      return;
    }

    this.statusBarItem.addClass("fns-status-bar-progress");
    this.statusBarProgressBar?.addClass("fns-hidden");
    this.statusBarPhaseLabel?.addClass("fns-hidden");
    if (text === $("ui.status.completed") && !hasExplicitCounts) {
      this.statusBarPct?.setText(text);
      this.showCompleted();
      return;
    }
    this.lastPct = 0;
    this.statusBarCheck?.addClass("fns-hidden");
    const resolved = this.extractIssueCounts(text, counts);
    const hasCounts = resolved.failed > 0 || resolved.warned > 0;
    if (hasCounts) {
      this.setIssueCounts(resolved.failed, resolved.warned);
      this.statusBarPct?.setText("");
      const icon = resolved.failed > 0 ? "circle-alert" : "triangle-alert";
      this.statusBarItem.setAttribute("title", text || $("ui.log.view_log"));
      this.publish(icon, text, 10000, false);
      return;
    }
    this.setIssueCounts(0, 0);
    this.statusBarPct?.setText(text);
    const warning = text === $("ui.status.stalled_restarting") || text === $("ui.status.timeout_partial");
    const icon = warning ? "triangle-alert" : text === $("ui.status.cancelled") ? "circle-x" : "circle-alert";
    this.publish(icon, text, 10000);
  }

  /**
   * Hide the status bar completely.
   * 彻底隐藏状态栏。
   */
  hide(): void {
    this.cancelReset();
    this.lastPct = 0;
    if (!this.statusBarItem || !this.connectionIcon) return;
    this.statusBarProgressBar?.addClass("fns-hidden");
    this.statusBarCheck?.addClass("fns-hidden");
    this.statusBarPhaseLabel?.addClass("fns-hidden");
    this.setIssueCounts(0, 0);
    this.statusBarPct?.setText("");
    this.statusBarPct?.addClass("fns-hidden");
    this.statusBarItem.removeClass("fns-hidden");
    this.statusBarItem.removeClass("fns-status-bar-progress");
    this.updateConflictBadge();
    const icon = this.connected ? "wifi-sync" : "wifi-off";
    const label = $(this.connected ? "setting.remote.connected" : "setting.remote.disconnected");
    setIcon(this.connectionIcon, icon);
    this.connectionIcon.toggleClass("is-connected", this.connected);
    this.connectionIcon.removeClass("fns-hidden");
    this.statusBarItem.setAttribute("aria-label", label);
    this.plugin.menuManager?.paintMobileStatus(icon, label, 0);
  }

  /**
   * Transition to completed state.
   * 显示已完成状态。
   */
  showCompleted(): void {
    this.lastPct = 0;
    this.setIssueCounts(0, 0);
    this.publish("circle-check", $("ui.status.completed"), 5000);
    if (!this.connected) return;
    if (this.statusBarProgressBar) this.statusBarProgressBar.addClass("fns-hidden");
    if (this.statusBarCheck) this.statusBarCheck.removeClass("fns-hidden");
  }

  /**
   * Transition to failed state.
   * 显示同步失败状态。
   */
  showFailed(): void {
    this.update($("ui.status.failed"));
  }
}
