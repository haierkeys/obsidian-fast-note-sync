// src/lib/ui/status_bar_manager.ts

import { setIcon } from 'obsidian';
import type FastSync from '../../main';
import { $, getLocale } from '../../i18n/lang';

type ProgressPhase = 'hash' | 'upload' | 'download' | 'idle';
type StatusState = 'hidden' | 'syncing' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'message';

/**
 * Manages the status bar progress indicator.
 * 专门管理状态栏进度指示器。
 */
export class StatusBarManager {
  private plugin: FastSync;

  // DOM elements / DOM 元素
  private statusBarItem: HTMLElement | null = null;
  private statusBarPhaseLabel: HTMLElement | null = null;
  private statusBarProgressBar: HTMLElement | null = null;
  private statusBarPct: HTMLElement | null = null;
  private statusBarCheck: HTMLElement | null = null;
  // 失败项红点 / Failed-item red dot badge (现在改用只显示未解决的冲突笔记数量)
  private statusBarFailedBadge: HTMLElement | null = null;

  // Progress protection / 进度值保护，确保不回退
  private lastPct = 0;
  private renderedPct = -1;
  // Explicit UI state / 显式 UI 状态，避免不同更新路径互相覆盖导致闪动
  private state: StatusState = 'hidden';
  private currentPhase: ProgressPhase = 'idle';
  private currentDetail = '';
  private currentText = '';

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

    // Create phase label / 创建阶段标签
    this.statusBarPhaseLabel = this.statusBarItem.createSpan("fns-phase-label fns-hidden");

    // Create circular progress ring / 创建圆环进度指示器
    this.statusBarProgressBar = this.statusBarItem.createDiv("fast-note-sync-progress-bar fns-hidden");
    this.statusBarProgressBar.createSpan({
      cls: "fns-progress-ring",
      attr: { "aria-hidden": "true" },
    });
    // Windows 7 style moving white sheen clipped to the filled arc / 仅覆盖已填充弧段的 Windows 7 风格白色前进高光
    const sheenClip = this.statusBarProgressBar.createSpan({
      cls: "fns-progress-ring-sheen-clip",
      attr: { "aria-hidden": "true" },
    });
    sheenClip.createSpan({ cls: "fns-progress-ring-sheen" });
    // Pulsing center dot / 中心闪动圆点
    this.statusBarProgressBar.createSpan({
      cls: "fns-progress-ring-dot",
      attr: { "aria-hidden": "true" },
    });

    // Create check icon / 创建完成图标（圆圈对勾）
    this.statusBarCheck = this.statusBarItem.createSpan("fast-note-sync-progress-check fns-status-bar-check fns-hidden");
    setIcon(this.statusBarCheck, "circle-check");

    // Create percentage or text node / 创建百分比或文本节点
    this.statusBarPct = this.statusBarItem.createDiv("fast-note-sync-progress-text fns-progress-pct");

    // Create failed-item red dot badge, hidden until there are unresolved conflicts.
    // 创建失败项/冲突项红点，冲突数为 0 时隐藏。
    this.statusBarFailedBadge = this.statusBarItem.createSpan("fns-status-bar-failed-badge fns-hidden");

    // Clicking / activating the status bar opens the conflict list when conflicts exist.
    // 点击或键盘激活状态栏时，若存在冲突则直接弹出冲突文件列表窗口。
    const activate = () => {
      const count = this.conflictCount();
      if (count > 0) {
        void (async () => {
          const { ConflictListModal } = await import("../../views/conflict-list-modal");
          new ConflictListModal(this.plugin.app, this.plugin).open();
        })();
      }
    };
    this.statusBarItem.addEventListener("click", activate);
    this.statusBarItem.addEventListener("keydown", (event) => {
      if (this.conflictCount() <= 0) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      activate();
    });

    // Render badge count on init // 初始化时进行一次红点计数更新
    this.updateConflictBadge();
  }

  /**
   * Remove status bar item on unload.
   * 卸载时移除状态栏。
   */
  unload(): void {
    if (this.statusBarItem) {
      this.statusBarItem.remove();
    }
    this.statusBarItem = null;
    this.statusBarPhaseLabel = null;
    this.statusBarProgressBar = null;
    this.statusBarPct = null;
    this.statusBarCheck = null;
    this.statusBarFailedBadge = null;
    this.state = 'hidden';
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentPhase = 'idle';
    this.currentDetail = '';
    this.currentText = '';
  }

  private localizeProgressDetail(detail: string): string {
    if (!detail) return "";
    const locale = (getLocale() || "en").toLowerCase().replace(/_/g, "-");
    if (locale === "zh" || locale === "zh-cn" || locale === "zh-sg") {
      return detail;
    }
    return detail
      .replace(/哈希计算:/g, `${$("ui.status.syncing")}:`)
      .replace(/文件夹/g, $("ui.log.category_folder"))
      .replace(/笔记/g, $("ui.log.category_note"))
      .replace(/文件/g, $("ui.log.category_attachment"))
      .replace(/配置/g, $("ui.log.category_config"))
      .replace(/发送中/g, $("ui.log.type_send"))
      .replace(/页码/g, "#");
  }

  private setText(el: HTMLElement | null, value: string): void {
    if (!el || el.textContent === value) return;
    el.setText(value);
  }

  private setPctText(value: string): void {
    this.setText(this.statusBarPct, value);
    this.statusBarPct?.toggleClass("fns-hidden", value === "");
  }

  private showItem(): void {
    if (!this.statusBarItem) return;
    this.statusBarItem.removeClass("fns-hidden");
    this.statusBarItem.addClass("fns-status-bar-progress");
  }

  private setPhase(phase: ProgressPhase, visible: boolean): void {
    const label = this.statusBarPhaseLabel;
    if (!label) return;
    label.toggleClass("fns-hidden", !visible);
    if (!visible || phase === 'idle') return;
    if (this.currentPhase !== phase || label.dataset.phase !== phase) {
      this.currentPhase = phase;
      label.dataset.phase = phase;
      label.empty();
      setIcon(label, { hash: "search", upload: "cloud-upload", download: "cloud-download" }[phase]);
    }
  }

  private setRingVisible(visible: boolean): void {
    if (!this.statusBarProgressBar) return;
    this.statusBarProgressBar.toggleClass("fns-hidden", !visible);
  }

  private setCheckVisible(visible: boolean): void {
    if (!this.statusBarCheck) return;
    this.statusBarCheck.toggleClass("fns-hidden", !visible);
  }

  /** Expose current visual state so the dashboard progress bar can match terminal colors. */
  getState(): StatusState {
    return this.state;
  }

  private stageLabel(phase: ProgressPhase): string {
    if (phase === 'hash') {
      return $(this.plugin.currentSyncType === 'incremental'
        ? "ui.status.stage_quick_search"
        : "ui.status.stage_full_search");
    }
    return $("ui.status.stage_syncing");
  }

  private progressText(pct: number): string {
    const activePhase = this.currentPhase === 'idle' && this.plugin.isSyncing
      ? this.plugin.progressTracker.getPhase()
      : this.currentPhase;
    return `${pct}% ${this.stageLabel(activePhase)}`;
  }

  private applyRingPct(pct: number): void {
    if (this.renderedPct === pct) return;
    this.renderedPct = pct;
    this.statusBarProgressBar?.setCssProps({ "--fns-ring-value": String(pct) });
  }

  private resetSessionIfNeeded(): void {
    if (this.state === 'syncing') return;
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentDetail = '';
    this.currentPhase = 'idle';
    this.currentText = '';
    this.state = 'syncing';
    this.applyRingPct(0);
  }

  private clampProgress(pct: number): number {
    const safe = Number.isFinite(pct) ? pct : 0;
    const clamped = Math.max(0, Math.min(100, Math.round(safe)));
    if (clamped < this.lastPct) return this.lastPct;
    this.lastPct = clamped;
    return clamped;
  }

  private conflictCount(): number {
    return this.plugin.syncState.conflictedPaths?.size || 0;
  }

  /**
   * 统一计算状态栏的 aria-label，避免冲突更新时覆盖同步进度/终态文本
   * Compute the status bar aria-label in one place so conflict updates never wipe progress/terminal text
   */
  private refreshItemAria(): void {
    if (!this.statusBarItem) return;
    const conflict = this.conflictCount() > 0
      ? $("ui.conflict.tooltip", { count: this.conflictCount() })
      : "";
    let base = "";
    if (this.state === "syncing") {
      const pct = this.renderedPct >= 0 ? this.renderedPct : this.lastPct;
      base = this.progressText(pct);
      if (this.currentDetail) base += ` · ${this.currentDetail}`;
    } else if (this.state !== "hidden" && this.currentText) {
      base = this.currentText;
    }
    const label = [base, conflict].filter(Boolean).join(" · ");
    if (label) {
      if (this.statusBarItem.getAttribute("aria-label") !== label) {
        this.statusBarItem.setAttribute("aria-label", label);
      }
    } else if (this.statusBarItem.hasAttribute("aria-label")) {
      this.statusBarItem.removeAttribute("aria-label");
    }
  }

  private setProgressAria(): void {
    this.refreshItemAria();
  }

  private applyProgressVisual(pct: number, completed: boolean): void {
    if (!this.statusBarItem) return;
    this.showItem();
    this.statusBarItem.toggleClass("is-syncing", !completed);
    this.statusBarItem.dataset.state = completed ? "completed" : "syncing";
    if (completed) this.setPhase('idle', false);
    this.setRingVisible(!completed);
    this.setCheckVisible(completed);
    this.applyRingPct(pct);
    this.setPctText(completed ? "" : this.progressText(pct));
  }

  private classifyTerminalText(text: string): Exclude<StatusState, 'hidden' | 'syncing'> {
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();
    const failed = $("ui.status.failed");
    if (trimmed === failed || trimmed.startsWith(failed) || lower === "sync failed" || lower.startsWith("sync failed")) {
      return 'failed';
    }
    const cancelled = $("ui.status.cancelled");
    if (trimmed === cancelled || lower === "sync cancelled" || lower.startsWith("sync cancelled")) {
      return 'cancelled';
    }
    const timeout = $("ui.status.timeout_partial");
    if (
      trimmed === timeout ||
      lower.startsWith("sync timed out") ||
      trimmed.includes("超时") ||
      trimmed.includes("逾時") ||
      trimmed.includes("タイムアウト") ||
      trimmed.includes("시간 초과")
    ) {
      return 'timeout';
    }
    // Completed-with-failures counts as a failed terminal state for panel color/status.
    if (/项失败/.test(trimmed) || /\bitems? failed\b/i.test(trimmed)) {
      return 'failed';
    }
    const completed = $("ui.status.completed");
    if (trimmed === completed || trimmed.startsWith(completed) || lower.startsWith("sync completed")) {
      return 'completed';
    }
    // Legacy fallback for custom/translated strings, excluding negative phrasing such as 未完成 / not complete
    // 兼容自定义或第三方译文，同时排除“未完成 / not complete”等否定表述
    if (
      (trimmed.includes("完成") || trimmed.includes("完了") || trimmed.includes("완료") || lower.includes("complete")) &&
      !/(未完成|not\s+complete|incomplete)/i.test(trimmed)
    ) {
      return 'completed';
    }
    return 'message';
  }

  private applyTerminalText(text: string): void {
    if (!this.statusBarItem) return;
    const tone = this.classifyTerminalText(text);
    // Avoid redundant DOM writes when state and text have not changed (prevents flicker)
    // 状态与文本未变化时不重复写 DOM，避免闪烁
    if (this.state === tone && this.currentText === text && !this.statusBarItem.hasClass("fns-hidden")) {
      return;
    }
    this.state = tone;
    this.currentText = text;
    this.currentDetail = '';
    this.showItem();
    this.statusBarItem.removeClass("is-syncing");
    this.statusBarItem.dataset.state = tone;
    this.setRingVisible(false);
    this.setPhase('idle', false);
    this.setCheckVisible(tone === 'completed');
    // Completed state shows the check-circle icon only, without a text label.
    // 完成状态只显示圆圈对勾图标，不显示文字标签。
    this.setPctText(tone === 'completed' ? "" : text);
    this.refreshItemAria();
  }

  /**
   * Update the conflict number badge based on unresolved conflictedPaths.
   * 更新状态栏上的未解决冲突数量角标，排重且未解决前绝对不会消失。
   */
  updateConflictBadge(): void {
    if (!this.statusBarFailedBadge) return;
    const count = this.conflictCount();
    if (count > 0) {
      this.statusBarFailedBadge.removeClass("fns-hidden");
      this.statusBarFailedBadge.setText(count > 99 ? "99+" : String(count));

      // Use native HTML title attribute on the badge span itself so it triggers a lightweight hover popup and never covers other icons
      // 在角标 span 自身上使用标准 title 属性，提供轻量级的原生提示，彻底防范 Obsidian 黑色气泡过大覆盖其它邻近按钮
      const tooltip = $("ui.conflict.tooltip", { count });
      this.statusBarFailedBadge.setAttribute("title", tooltip);

      if (this.statusBarItem) {
        this.statusBarItem.removeClass("fns-hidden");
        this.statusBarItem.addClass("mod-clickable");
        this.statusBarItem.setAttribute("role", "button");
        this.statusBarItem.setAttribute("tabindex", "0");
        this.statusBarItem.setAttribute("title", tooltip);
        this.refreshItemAria();
      }
    } else {
      this.statusBarFailedBadge.addClass("fns-hidden");
      this.statusBarFailedBadge.setText("");
      this.statusBarFailedBadge.removeAttribute("title");
      if (this.statusBarItem) {
        this.statusBarItem.removeClass("mod-clickable");
        this.statusBarItem.removeAttribute("role");
        this.statusBarItem.removeAttribute("tabindex");
        this.statusBarItem.removeAttribute("title");
        if (!this.statusBarItem.hasClass("fns-status-bar-progress")) {
          this.statusBarItem.addClass("fns-hidden");
        }
        this.refreshItemAria();
      }
    }
  }

  /**
   * Dynamic rich render called by SyncProgressTracker.
   * 由进度追踪器触发的富渲染。
   */
  render(pct: number, detail: string, phase: ProgressPhase): void {
    if (!this.statusBarItem) return;
    // Ignore duplicate forced-complete notifications after a terminal status has been rendered
    // 终态已显示后忽略重复的强制完成通知，防止完成文本被“100%”覆盖
    if (
      this.state !== 'syncing' &&
      this.state !== 'hidden' &&
      this.state !== 'message' &&
      phase === 'idle' &&
      pct >= 100
    ) {
      return;
    }
    this.resetSessionIfNeeded();
    const value = this.clampProgress(pct);
    this.currentDetail = this.localizeProgressDetail(detail);
    this.currentText = '';
    const completed = value >= 100;
    this.setPhase(phase, !completed);
    this.applyProgressVisual(value, completed);
    this.setProgressAria();
    this.state = completed ? 'completed' : 'syncing';
  }

  /**
   * Classical update signature for backward compatibility.
   * 经典更新签名，用于向后兼容及零星单点调用。
   */
  update(text: string, current?: number, total?: number): void {
    if (!this.statusBarItem) return;

    if (!text && current === undefined && total === undefined) {
      this.hide();
      return;
    }

    if (current !== undefined && total !== undefined && total > 0) {
      this.resetSessionIfNeeded();
      const raw = Math.min(100, Math.round((current / total) * 100));
      const percentage = this.clampProgress(raw);
      const completed = percentage >= 100;
      // Numeric progress updates only touch progress visuals; phase label stays owned by render()
      // 数值进度更新只改进度视觉，阶段标签由 render() 统一维护，避免两条路径交替切换导致闪动
      this.applyProgressVisual(percentage, completed);
      this.setProgressAria();
      this.state = completed ? 'completed' : 'syncing';
      return;
    }

    if (text) {
      this.applyTerminalText(text);
      return;
    }

    this.hide();
  }

  /**
   * Hide the status bar completely.
   * 彻底隐藏状态栏。
   */
  hide(): void {
    this.lastPct = 0;
    this.renderedPct = -1;
    this.currentPhase = 'idle';
    this.currentDetail = '';
    this.currentText = '';
    this.state = 'hidden';
    if (!this.statusBarItem) return;

    this.setRingVisible(false);
    this.setCheckVisible(false);
    this.setPhase('idle', false);
    this.applyRingPct(0);
    this.setPctText("");
    this.statusBarItem.removeClass("is-syncing");
    this.statusBarItem.dataset.state = "hidden";

    const conflictCount = this.conflictCount();
    if (conflictCount > 0) {
      // Keep status bar container visible for the conflict badge, but clear texts and progress metrics
      // 若仍有冲突，仅清除前置文本（如“同步完成”）和进度指示，保证状态栏容器始终可见，使红点角标常驻
      this.statusBarItem.removeClass("fns-status-bar-progress");
      this.updateConflictBadge();
    } else {
      this.statusBarItem.addClass("fns-hidden");
      this.statusBarItem.removeClass("fns-status-bar-progress");
    }
    this.refreshItemAria();
  }

  /**
   * Transition to completed state.
   * 显示已完成状态。
   */
  showCompleted(): void {
    this.applyTerminalText($("ui.status.completed"));
  }

  /**
   * Transition to failed state.
   * 显示同步失败状态。
   */
  showFailed(): void {
    this.applyTerminalText($("ui.status.failed"));
  }
}
