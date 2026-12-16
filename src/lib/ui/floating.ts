import { addIcon, setIcon, type App } from "obsidian";
import { $ } from "../../i18n/lang";

export type SyncDisplay = { icon: string; label: string; tone: "idle" | "active" | "success" | "warning" | "error" };
const POSITION_KEY = "fast-note-sync-floating-position";
const EDGE_GAP = 8;
const LONG_PRESS_MS = 450;
const TERMINAL_LOGO_DELAY_MS = 1000;
let fnsLogoRegistered = false;
const FNS_LOGO_MARKUP = '<g transform="translate(0,-2.0834) scale(4.1667)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13a10 10 0 0 1 14 0"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></g>';

export function mountStatusControls(app: App, options: {
  activate: () => void;
  clickOpensPopup: () => boolean;
  renderPopup: (element: HTMLElement, close: () => void) => () => void;
}) {
  const document = app.workspace.containerEl.doc;
  const win = app.workspace.containerEl.win;
  if (!fnsLogoRegistered) {
    addIcon("fns-logo", FNS_LOGO_MARKUP);
    fnsLogoRegistered = true;
  }
  const ball = document.body.createEl("button", { cls: "clickable-icon fns-floating-status", attr: { type: "button" } });
  ball.hidden = true;
  const ballIcon = ball.createSpan({ cls: "fns-floating-icon", attr: { "aria-hidden": "true" } });
  const ballLabel = ball.createSpan({ cls: "fns-floating-label", attr: { "aria-hidden": "true" } });
  const live = document.body.createDiv({ cls: "fns-visually-hidden", attr: { "aria-live": "polite", "aria-atomic": "true" } });
  const popup = document.body.createDiv({ cls: "fns-floating-popup", attr: {
    id: "fns-floating-popup", role: "group", "aria-label": $("ui.tools.popup"),
  } });
  popup.hidden = true;
  const nativePopover = typeof popup.showPopover === "function" && typeof popup.hidePopover === "function";
  if (nativePopover) popup.setAttribute("popover", "manual");
  ball.setAttribute("aria-controls", popup.id);
  ball.setAttribute("aria-expanded", "false");
  const refreshPopup = options.renderPopup(popup, closePopup);

  const stored = (app.loadLocalStorage(POSITION_KEY) ?? {}) as { side?: string; y?: number };
  let y = typeof stored.y === "number" && Number.isFinite(stored.y) ? stored.y : undefined;
  let side = stored.side === "left" || stored.side === "right" ? stored.side : undefined;
  let pointer: { id: number; startX: number; startY: number; centerX: number; top: number;
    state: "pending" | "held" | "dragging" } | undefined;
  let holdTimer: number | undefined;
  let suppressClick = false;
  let logoTimer: number | undefined;
  let logoRevealTimer: number | undefined;
  let logoTimerKey = "";

  // 为屏幕阅读器播报落边结果 / Announce the snapped side to screen readers
  function announceMoved() {
    live.setText($(side === "left" ? "ui.tools.ballMovedLeft" : "ui.tools.ballMovedRight"));
  }

  function viewportBounds() {
    const viewport = win.visualViewport;
    const left = (viewport?.offsetLeft ?? 0) + EDGE_GAP;
    const top = (viewport?.offsetTop ?? 0) + EDGE_GAP;
    const right = left + Math.max(0, (viewport?.width ?? win.innerWidth) - EDGE_GAP * 2);
    const bottom = top + Math.max(0, (viewport?.height ?? win.innerHeight) - EDGE_GAP * 2);
    return { left, top, right, bottom, middle: (left + right) / 2 };
  }

  function positionPopup() {
    if (popup.hidden) return;
    const { left, top, right, bottom } = viewportBounds();
    popup.setCssProps({ "--fns-popup-max-width": right - left + "px", "--fns-popup-max-height": bottom - top + "px" });
    const anchor = ball.getBoundingClientRect();
    const bounds = popup.getBoundingClientRect();
    const before = anchor.left - bounds.width - EDGE_GAP;
    const after = anchor.right + EDGE_GAP;
    const preferred = side === "left" ? after : before;
    const horizontal = preferred >= left && preferred + bounds.width <= right;
    const targetY = horizontal ? anchor.top : anchor.bottom + EDGE_GAP + bounds.height <= bottom
      ? anchor.bottom + EDGE_GAP : anchor.top - bounds.height - EDGE_GAP;
    popup.setCssProps({
      "--fns-popup-x": Math.max(left, Math.min(right - bounds.width, horizontal ? preferred : anchor.left)) + "px",
      "--fns-popup-y": Math.max(top, Math.min(bottom - bounds.height, targetY)) + "px",
    });
  }

  function openPopup(focus = false) {
    if (popup.hidden) {
      refreshPopup();
      popup.hidden = false;
      if (nativePopover) popup.showPopover();
      ball.setAttribute("aria-expanded", "true");
      ball.addClass("has-active-menu");
    }
    positionPopup();
    if (focus) popup.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }

  function closePopup() {
    if (popup.hidden) return;
    if (nativePopover) popup.hidePopover();
    popup.hidden = true;
    ball.setAttribute("aria-expanded", "false");
    ball.removeClass("has-active-menu");
  }

  function place() {
    if (ball.hidden) return;
    const { left, top, right, bottom } = viewportBounds();
    const bounds = ball.getBoundingClientRect();
    side ??= "right";
    const edge = side === "left" ? left : right;
    const maxY = Math.max(top, bottom - bounds.height);
    const nextY = Math.min(maxY, Math.max(top, y === undefined ? maxY - 68 : top + y - EDGE_GAP));
    ball.setCssProps({ "--fns-ball-edge": edge + "px", "--fns-ball-y": nextY + "px" });
    ball.toggleClass("fns-label-on-left", side === "right");
    positionPopup();
  }

  function save() {
    y = ball.getBoundingClientRect().top - viewportBounds().top + EDGE_GAP;
    app.saveLocalStorage(POSITION_KEY, { y, side });
  }
  const stopHold = () => { win.clearTimeout(holdTimer); holdTimer = undefined; };
  const outside = (event: PointerEvent) => {
    const path = event.composedPath();
    if (!path.includes(ball) && !path.includes(popup)) closePopup();
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || popup.hidden) return;
    const inside = popup.contains(document.activeElement);
    closePopup();
    if (inside) ball.focus({ preventScroll: true });
    event.preventDefault();
    event.stopPropagation();
  };
  win.addEventListener("resize", place);
  win.visualViewport?.addEventListener("resize", place);
  win.visualViewport?.addEventListener("scroll", place);
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", escape, true);
  ball.addEventListener("contextmenu", event => {
    event.preventDefault();
    if (event.button === 2) openPopup(true);
  });
  ball.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    suppressClick = false;
    const bounds = ball.getBoundingClientRect();
    pointer = { id: event.pointerId, startX: event.clientX, startY: event.clientY,
      centerX: bounds.left + bounds.width / 2, top: bounds.top, state: "pending" };
    ball.setPointerCapture(event.pointerId);
    holdTimer = win.setTimeout(() => {
      if (pointer?.state !== "pending") return;
      pointer.state = "held";
      suppressClick = true;
      openPopup();
    }, LONG_PRESS_MS);
  });
  ball.addEventListener("pointermove", event => {
    if (!pointer || pointer.id !== event.pointerId) return;
    const dx = event.clientX - pointer.startX;
    const dy = event.clientY - pointer.startY;
    if (pointer.state !== "dragging") {
      // 超过阈值即从 pending / held 进入拖拽，不再直接取消手势
      // Past the threshold move from pending/held into dragging instead of cancelling the gesture
      if (Math.hypot(dx, dy) < 5) return;
      stopHold();
      if (pointer.state === "held") closePopup();
      pointer.state = "dragging";
      suppressClick = true;
      ball.addClass("is-dragging");
    }
    const viewport = viewportBounds();
    side = pointer.centerX + dx < viewport.middle ? "left" : "right";
    y = pointer.top + dy - viewport.top + EDGE_GAP;
    place();
  });
  const finish = (event: PointerEvent) => {
    if (!pointer || pointer.id !== event.pointerId) return;
    stopHold();
    const wasDragging = pointer.state === "dragging";
    if (wasDragging) {
      save();
      announceMoved();
    }
    if (event.type === "pointercancel") closePopup();
    pointer = undefined;
    ball.removeClass("is-dragging");
  };
  ball.addEventListener("pointerup", finish);
  ball.addEventListener("pointercancel", finish);
  ball.addEventListener("lostpointercapture", finish);
  ball.addEventListener("click", event => {
    if (event.detail && suppressClick) return;
    if (options.clickOpensPopup()) {
      if (popup.hidden) openPopup(event.detail === 0);
      else closePopup();
    } else {
      closePopup();
      void options.activate();
    }
  });
  ball.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10") ||
        (event.key === "Tab" && !event.shiftKey && !popup.hidden)) {
      event.preventDefault();
      openPopup(true);
      return;
    }
    const { key } = event;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) return;
    event.preventDefault();
    closePopup();
    if (key === "ArrowLeft" || key === "ArrowRight") side = key === "ArrowLeft" ? "left" : "right";
    else y = ball.getBoundingClientRect().top - viewportBounds().top + EDGE_GAP + (key === "ArrowUp" ? -15 : 15);
    place();
    save();
    announceMoved();
  });

  const isTerminalTone = (tone: SyncDisplay["tone"]) => tone === "success" || tone === "warning" || tone === "error";
  const clearLogoTransitions = () => {
    if (logoTimer !== undefined) { win.clearTimeout(logoTimer); logoTimer = undefined; }
    if (logoRevealTimer !== undefined) { win.clearTimeout(logoRevealTimer); logoRevealTimer = undefined; }
    ballIcon.removeClass("is-logo-reveal");
  };
  const revealLogo = () => {
    logoTimer = undefined;
    setIcon(ballIcon, "fns-logo");
    ballIcon.removeClass("is-logo-reveal");
    ballIcon.addClass("is-logo-reveal");
    logoRevealTimer = win.setTimeout(() => {
      logoRevealTimer = undefined;
      ballIcon.removeClass("is-logo-reveal");
    }, 420);
  };
  const applyStatusIcon = (display: SyncDisplay) => {
    const key = display.tone + "|" + display.icon;
    if (key === logoTimerKey) return;
    clearLogoTransitions();
    logoTimerKey = key;
    setIcon(ballIcon, display.icon);
    if (isTerminalTone(display.tone)) {
      logoTimer = win.setTimeout(revealLogo, TERMINAL_LOGO_DELAY_MS);
    }
  };

  let rendered = "";
  return {
    update(display: SyncDisplay, floating: boolean, floatingLabel: string) {
      if (ball.hidden === floating) {
        ball.hidden = !floating;
        if (floating) place();
        else { stopHold(); closePopup(); }
      }
      if (!popup.hidden) { refreshPopup(); positionPopup(); }
      const signature = display.icon + display.label + display.tone + floatingLabel;
      if (signature !== rendered) {
        rendered = signature;
        applyStatusIcon(display);
        ballLabel.setText(display.label);
        ballIcon.toggleClass("fns-ball-spinner", display.tone === "active");
        ball.dataset.tone = display.tone;
        ball.toggleClass("is-idle", display.tone === "success" || display.tone === "idle");
        ball.title = display.label + " · " + floatingLabel;
        ball.setAttribute("aria-label", ball.title + ". " + $("ui.tools.ballHint"));
      }
    },
    dispose() {
      stopHold();
      clearLogoTransitions();
      closePopup();
      pointer = undefined;
      suppressClick = false;
      ball.removeClass("is-dragging");
      win.removeEventListener("resize", place);
      win.visualViewport?.removeEventListener("resize", place);
      win.visualViewport?.removeEventListener("scroll", place);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      ball.remove();
      popup.remove();
      live.remove();
    },
  };
}
