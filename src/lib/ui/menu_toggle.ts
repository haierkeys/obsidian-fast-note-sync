import type { Menu } from "obsidian";

/**
 * 为 Obsidian 原生 Menu 提供可靠的「再次点击触发按钮即收起」切换控制器。
 * Obsidian 的 Menu 在 document 上监听 pointerdown/mousedown 自动关闭，若不提前拦截，
 * 随后触发的 click 会误判菜单已关闭而立刻重开。本控制器在 window 捕获阶段先拦截同一
 * 触发元素上的按下事件，关闭菜单并标记吞掉本次 click，实现桌面/移动端一致的切换交互。
 */
export class MenuToggleController {
  private activeMenu: Menu | null = null;
  private activeTrigger: HTMLElement | null = null;
  private activeWin: Window | null = null;
  private suppressTrigger: HTMLElement | null = null;
  private suppressTimer: number | null = null;
  private suppressWin: Window | null = null;
  private captureAttached = false;

  private readonly onWindowPointerDown = (event: Event): void => {
    if (!this.activeMenu || !this.activeTrigger) return;
    const win = this.activeTrigger.win;
    const target = event.target;
    const NodeCtor = (win as Window & { Node?: typeof Node }).Node ?? Node;
    if ((target instanceof NodeCtor || target instanceof Node) && this.activeTrigger.contains(target)) {
      this.suppressTrigger = this.activeTrigger;
      this.clearSuppressTimer();
      this.suppressWin = win;
      this.suppressTimer = win.setTimeout(() => {
        this.suppressTrigger = null;
        this.suppressTimer = null;
        this.suppressWin = null;
      }, 450);
      const menuToHide = this.activeMenu;
      this.clearActive();
      menuToHide.hide();
    }
  };

  private clearSuppressTimer(): void {
    if (this.suppressTimer !== null) {
      (this.suppressWin ?? window).clearTimeout(this.suppressTimer);
      this.suppressTimer = null;
      this.suppressWin = null;
    }
  }

  private attachCapture(win: Window): void {
    if (this.captureAttached && this.activeWin === win) return;
    this.detachCapture();
    this.activeWin = win;
    this.captureAttached = true;
    win.addEventListener("pointerdown", this.onWindowPointerDown, true);
    win.addEventListener("mousedown", this.onWindowPointerDown, true);
  }

  private detachCapture(): void {
    if (!this.captureAttached) return;
    this.captureAttached = false;
    const win = this.activeWin ?? window;
    this.activeWin = null;
    win.removeEventListener("pointerdown", this.onWindowPointerDown, true);
    win.removeEventListener("mousedown", this.onWindowPointerDown, true);
  }

  private clearActive(): void {
    this.activeMenu = null;
    this.activeTrigger = null;
    this.detachCapture();
  }

  /**
   * 在触发按钮点击入口调用：返回 true 表示本次点击用于关闭已展开菜单，调用方应直接 return。
   */
  public consumeToggleClose(trigger?: HTMLElement | null): boolean {
    if (
      this.suppressTrigger &&
      (!trigger ||
        this.suppressTrigger === trigger ||
        this.suppressTrigger.contains(trigger) ||
        trigger.contains(this.suppressTrigger))
    ) {
      this.suppressTrigger = null;
      this.clearSuppressTimer();
      return true;
    }

    if (this.activeMenu) {
      const sameTrigger =
        !trigger ||
        !this.activeTrigger ||
        this.activeTrigger === trigger ||
        this.activeTrigger.contains(trigger) ||
        trigger.contains(this.activeTrigger);
      const menuToHide = this.activeMenu;
      this.clearActive();
      menuToHide.hide();
      if (sameTrigger) return true;
    }

    return false;
  }

  /**
   * 绑定新打开的 Menu 与触发按钮（须在 menu.showAt* 之前调用）。
   */
  public track(menu: Menu, trigger?: HTMLElement | null, onHide?: () => void): void {
    this.close();
    this.activeMenu = menu;
    this.activeTrigger = trigger ?? null;
    if (this.activeTrigger) {
      this.attachCapture(this.activeTrigger.win);
    }
    menu.onHide(() => {
      if (this.activeMenu === menu) {
        this.clearActive();
      }
      onHide?.();
    });
  }

  public isOpen(): boolean {
    return this.activeMenu !== null;
  }

  public isActive(menu: Menu): boolean {
    return this.activeMenu === menu;
  }

  public close(): void {
    if (this.activeMenu) {
      const menuToHide = this.activeMenu;
      this.clearActive();
      menuToHide.hide();
    } else {
      this.clearActive();
    }
  }

  public dispose(): void {
    this.close();
    this.suppressTrigger = null;
    this.clearSuppressTimer();
  }
}
