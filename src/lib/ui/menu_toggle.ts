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
  private suppressTrigger: HTMLElement | null = null;
  private suppressTimer: number | null = null;
  private captureAttached = false;

  private readonly onWindowPointerDown = (event: Event): void => {
    if (!this.activeMenu || !this.activeTrigger) return;
    const target = event.target;
    if (target instanceof Node && this.activeTrigger.contains(target)) {
      this.suppressTrigger = this.activeTrigger;
      if (this.suppressTimer !== null) {
        window.clearTimeout(this.suppressTimer);
      }
      this.suppressTimer = window.setTimeout(() => {
        this.suppressTrigger = null;
        this.suppressTimer = null;
      }, 450);
      const menuToHide = this.activeMenu;
      this.clearActive();
      menuToHide.hide();
    }
  };

  private attachCapture(): void {
    if (this.captureAttached) return;
    this.captureAttached = true;
    window.addEventListener("pointerdown", this.onWindowPointerDown, true);
    window.addEventListener("mousedown", this.onWindowPointerDown, true);
  }

  private detachCapture(): void {
    if (!this.captureAttached) return;
    this.captureAttached = false;
    window.removeEventListener("pointerdown", this.onWindowPointerDown, true);
    window.removeEventListener("mousedown", this.onWindowPointerDown, true);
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
      if (this.suppressTimer !== null) {
        window.clearTimeout(this.suppressTimer);
        this.suppressTimer = null;
      }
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
      this.attachCapture();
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
    if (this.suppressTimer !== null) {
      window.clearTimeout(this.suppressTimer);
      this.suppressTimer = null;
    }
  }
}
