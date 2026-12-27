import { setIcon, type App } from "obsidian";
import { $ } from "../../i18n/lang";

export type SyncDisplay = { icon: string; label: string; tone: "idle" | "active" | "warning"; progress?: number };
const POSITION_KEY = "fast-note-sync-floating-position";
const EDGE_GAP = 8;
const LONG_PRESS_MS = 450;

export function mountStatusControls(app: App, options: {
  activate: () => void;
  clickOpensPopup: () => boolean;
  renderPopup: (element: HTMLElement, close: () => void) => () => void;
  onOpen?: () => void;
}) {
  const document = app.workspace.containerEl.doc;
  const win = app.workspace.containerEl.win;
  const ball = document.body.createEl("button", { cls: "clickable-icon fns-floating-status", attr: { type: "button" } });
  ball.hidden = true;
  const ballIcon = ball.createSpan({ cls: "fns-floating-icon", attr: { "aria-hidden": "true" } });
  // 同步进行中显示圆环进度，替代旋转的 rotate-cw 图标 / Show a progress ring while syncing instead of a spinning rotate-cw icon
  const ballRing = ball.createSpan({ cls: "fns-floating-ring", attr: { "aria-hidden": "true" } });
  ballRing.createSpan({ cls: "fns-floating-ring-sheen" });
  const ballLabel = ball.createSpan({ cls: "fns-floating-label", attr: { "aria-hidden": "true" } });
  const live = document.body.createDiv({ cls: "fns-visually-hidden", attr: { "aria-live": "polite", "aria-atomic": "true" } });
  const popup = document.body.createDiv({ cls: "fns-floating-popup", attr: {
    id: "fns-floating-popup", role: "group", "aria-label": $("ui.tools.popup"),
  } });
  popup.hidden = true;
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
  let disposed = false;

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
    const anchor = ball.getBoundingClientRect();
    popup.setCssProps({
      "--fns-popup-max-width": right - left + "px",
      "--fns-popup-max-height": bottom - top + "px",
    });
    // Layout dimensions are stable during the popup scale animation.
    const width = popup.offsetWidth;
    const preferred = side === "left" ? anchor.right + EDGE_GAP : anchor.left - width - EDGE_GAP;
    const horizontal = preferred >= left && preferred + width <= right;
    const height = popup.offsetHeight;
    const below = anchor.bottom + EDGE_GAP;
    const above = anchor.top - height - EDGE_GAP;
    // On narrow screens the ball floats above the panel without reserving space.
    const targetY = horizontal ? anchor.top : below + height <= bottom ? below
      : above >= top ? above : top + (bottom - top - height) / 2;
    popup.setCssProps({
      "--fns-popup-x": Math.max(left, Math.min(right - width, horizontal ? preferred : anchor.left)) + "px",
      "--fns-popup-y": Math.max(top, Math.min(bottom - height, targetY)) + "px",
    });
  }

  function openPopup(focus = false) {
    if (popup.hidden) {
      options.onOpen?.();
      refreshPopup();
      popup.hidden = false;
      popup.scrollTop = 0;
      ball.setAttribute("aria-expanded", "true");
      ball.addClass("has-active-menu");
    }
    positionPopup();
    if (focus) popup.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }

  function closePopup() {
    if (popup.hidden) return;
    const restoreFocus = popup.contains(document.activeElement);
    popup.hidden = true;
    if (restoreFocus && !ball.hidden) ball.focus({ preventScroll: true });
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
    if (path.some(node => node instanceof Element && node.classList.contains("menu"))) return;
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
    try {
      ball.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may reject capture.
    }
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

  let lastIcon = "";
  let rendered = "";
  return {
    update(display: SyncDisplay, floating: boolean, floatingLabel: string) {
      if (disposed) return;
      if (ball.hidden === floating) {
        ball.hidden = !floating;
        if (floating) place();
        else { stopHold(); closePopup(); }
      }
      if (!popup.hidden) { refreshPopup(); positionPopup(); }
      const signature = `${display.icon}\0${display.label}\0${display.tone}\0${floatingLabel}\0${display.progress ?? ""}`;
      if (signature !== rendered) {
        rendered = signature;
        if (display.icon !== lastIcon) {
          lastIcon = display.icon;
          setIcon(ballIcon, display.icon);
        }
        ballLabel.setText(display.label);
        ballIcon.toggleClass("fns-ball-spinner", display.tone === "active");
        const progress = Math.max(0, Math.min(100, Number(display.progress) || 0));
        ball.setCssProps({ "--fns-ball-progress": String(progress) });
        ball.dataset.tone = display.tone;
        ball.toggleClass("is-idle", display.tone === "idle");
        ball.title = display.label + " · " + floatingLabel;
        ball.setAttribute("aria-label", ball.title + ". " + $("ui.tools.ballHint"));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopHold();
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
