import { oneWayLabel } from "../lib/ui/sync_labels";
import { ItemView, WorkspaceLeaf, setIcon, Platform } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { mountStatusControls, type SyncDisplay } from "../lib/ui/floating";
import { cancelSync, startupFullSync, startupInventorySync, startupSync } from "../lib/sync/operator";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type { AppWithInternal } from "../lib/utils/types";
import { showSyncNotice } from "../lib/utils/helpers";
import { formatConnectionTestMessage } from "../lib/ui/connection_test";
import { WSClientsModal } from "./ws-clients-modal";
import { ConflictListModal } from "./conflict-list-modal";
import { ShareManageModal } from "./share-manage-modal";
import { RecycleBinModal } from "./recycle-bin-modal";
import { mountSyncLog } from "./sync-log-view";

export const DASHBOARD = "fns-dashboard";

function display(plugin: FastSync): SyncDisplay {
  if (plugin.isSyncing) {
    const mode = plugin.syncState.direction;
    const label = mode ? oneWayLabel(mode, plugin.currentSyncType === "incremental") : $("ui.status.syncing");
    return { icon: "refresh-cw", tone: "active", label: label + " " + Math.floor(plugin.progressTracker.getOverallPct()) + "%" };
  }
  if (!plugin.websocket.isRegister) return { icon: "pause", tone: "idle", label: $("ui.menu.enable_sync") };
  if (!plugin.websocket.isAuth) return { icon: "wifi-off", tone: "error", label: $("setting.remote.disconnected") };
  if (plugin.syncState.conflictedPaths.size) return { icon: "alert-triangle", tone: "warning", label: $("ui.menu.conflicts") };
  if (SyncLogManager.getInstance().getUnreadFailedCount()) return { icon: "circle-alert", tone: "error", label: $("ui.tools.failed") };
  return { icon: "check", tone: "success", label: $("setting.remote.connected") };
}

type Activity = Awaited<ReturnType<FastSync["api"]["latestRemoteActivity"]>>;
const snapshots = new WeakMap<FastSync, () => Activity>();

function remoteSnapshot(plugin: FastSync) {
  const cached = snapshots.get(plugin);
  if (cached) return cached;
  let current: Activity = null;
  let scope = "";
  let next = 0;
  let wasSyncing = false;
  let pending: AbortController | undefined;
  const read = () => {
    const key = plugin.websocket.isAuth ? JSON.stringify([plugin.runApi, plugin.settings.vault, plugin.settings.apiToken]) : "";
    if (scope !== key) {
      pending?.abort();
      pending = undefined;
      current = null;
      scope = key;
      next = 0;
    }
    if (wasSyncing && !plugin.isSyncing) next = 0;
    wasSyncing = plugin.isSyncing;
    if (key && !pending && Date.now() >= next && !plugin.isSyncing) {
      const controller = new AbortController();
      pending = controller;
      void plugin.api.latestRemoteActivity(controller.signal).then(value => {
        if (!controller.signal.aborted) current = value;
      }).catch(() => {
        if (!controller.signal.aborted) current = null;
      }).finally(() => {
        if (pending === controller) {
          next = Date.now() + 60000;
          pending = undefined;
        }
      });
    }
    return current;
  };
  snapshots.set(plugin, read);
  plugin.register(() => { pending?.abort(); snapshots.delete(plugin); });
  return read;
}

function renderPanel(el: HTMLElement, plugin: FastSync, close?: () => void) {
  if (!close) {
    const heading = el.createEl("h2");
    setIcon(heading.createSpan(), "activity");
    heading.createSpan({ text: $("ui.tools.panel") });
  }
  const bar = el.createDiv("fns-popup-actions");
  const button = (name: string, icon: string, run: () => void, target = bar) => {
    const b = target.createEl("button", { cls: "fns-ball-action", attr: { type: "button", "aria-label": name, title: name } });
    setIcon(b.createSpan(), icon);
    if (!close || target !== bar) b.createSpan({ text: name });
    b.onclick = run;
    return b;
  };
  const sync = button($("ui.menu.default_sync"), "refresh-cw", () => { void startupSync(plugin); });
  const inventory = button($("ui.menu.inventory_sync"), "list-checks", () => { void startupInventorySync(plugin); });
  sync.title = $("ui.menu.default_sync_desc");
  inventory.title = $("ui.menu.inventory_sync_desc");
  const full = button($("ui.menu.full_sync"), "layers", () => { void startupFullSync(plugin); });
  full.title = $("ui.menu.full_sync_desc");
  if (!close) {
    sync.addClass("mod-cta");
    const pull = button($("ui.tools.pull"), "cloud-download", () => plugin.menuManager.showOneWayModes("pull", pull));
    const push = button($("ui.tools.push"), "cloud-upload", () => plugin.menuManager.showOneWayModes("push", push));
  }
  const stop = button($("ui.tools.stop"), "square", () => cancelSync(plugin));
  const pause = button($("ui.menu.disable_sync"), "pause", () => {
    cancelSync(plugin);
    plugin.websocket.pause();
  });
  const resume = button($("ui.menu.enable_sync"), "play", () => { void plugin.websocket.resume(); });

  // 测试服务连接：结果通过通知返回，按钮保持成功/失败状态
  // Test server connection: report result via notice and keep success/failure state on the button
  let testState: "idle" | "testing" | "success" | "error" = "idle";
  const test = button($("ui.tools.testConnection"), "server", () => { void runConnectionTest(); });
  const setTestVisual = () => {
    test.disabled = testState === "testing";
    test.dataset.tone = testState;
    test.toggleClass("is-testing", testState === "testing");
    const iconEl = test.firstElementChild as HTMLElement | null;
    if (iconEl) {
      setIcon(iconEl, testState === "testing" ? "loader-2"
        : testState === "success" ? "circle-check"
        : testState === "error" ? "circle-alert" : "server");
    }
  };
  const runConnectionTest = async () => {
    if (testState === "testing") return;
    testState = "testing";
    setTestVisual();
    let message = "";
    try {
      const result = await plugin.api.testServerConnection();
      testState = result.ok ? "success" : "error";
      message = formatConnectionTestMessage(result);
    } catch (error) {
      testState = "error";
      message = error instanceof Error ? error.message : String(error);
    }
    setTestVisual();
    if (message) showSyncNotice(message, 8000);
  };

  const open = (fn: () => void) => () => { close?.(); fn(); };
  const settings = (rules: boolean) => {
    const setting = (plugin.app as AppWithInternal).setting;
    if (rules) plugin.settingTab.activeTab = "SYNC";
    setting?.open();
    setting?.openTabById(plugin.manifest.id);
  };
  if (!close) {
    button($("ui.menu.conflicts"), "git-merge", () => new ConflictListModal(plugin.app, plugin).open());
    button($("ui.system.websocketClients"), "monitor", () => new WSClientsModal(plugin.app, plugin).open());
    button($("ui.share_manage.title"), "share-2", () => new ShareManageModal(plugin.app, plugin).open());
    button($("ui.recycle_bin.title"), "archive-restore", () => new RecycleBinModal(plugin.app, plugin).open());
  }
  button($("setting.tab.sync"), "list-filter", open(() => settings(true)));
  button($("ui.menu.settings"), "settings", open(() => settings(false)));
  button($("ui.log.title"), "scroll-text", open(() => { void plugin.activateLogView(); }));

  const overview = el.createDiv("fns-overview");
  const track = overview.createDiv("fns-track");
  const progress = track.createEl("progress", { attr: { max: "100", "aria-label": $("ui.tools.progress") } });
  const percent = track.createSpan();
  const detail = overview.createDiv("fns-dashboard-detail");
  const metrics = overview.createDiv("fns-metrics");
  const metric = (icon: string, title: string) => {
    const field = metrics.createDiv();
    const label = field.createDiv();
    setIcon(label.createSpan(), icon);
    const caption = label.createSpan({ text: title });
    const value = field.createDiv({ text: "—" });
    return { caption, value };
  };
  const device = metric(Platform.isMobile ? "smartphone" : "monitor", $("ui.tools.device"));
  const last = metric("history", $("ui.tools.last"));
  const remote = metric("cloud", $("ui.tools.remote"));
  const source = metric("monitor-smartphone", $("ui.tools.remoteDevice"));
  const snapshot = remoteSnapshot(plugin);
  const summary = el.createDiv("fns-popup-summary");
  const row = (icon: string, label: string) => {
    const line = summary.createDiv("fns-tool-row");
    setIcon(line.createSpan(), icon);
    line.createSpan({ text: label });
    return line.createSpan();
  };
  const actionRow = (icon: string, label: string, run: () => void) => {
    const line = summary.createEl("button", {
      cls: "fns-tool-row fns-tool-row-action",
      attr: { type: "button", "aria-label": label }
    });
    setIcon(line.createSpan(), icon);
    line.createSpan({ text: label });
    line.onclick = run;
    return line.createSpan();
  };
  const state = row("vault", plugin.app.vault.getName());
  const conflicts = actionRow("git-merge", $("ui.menu.conflicts"), open(() => new ConflictListModal(plugin.app, plugin).open()));
  const failures = actionRow("circle-alert", $("ui.tools.failed"), open(() => { void plugin.activateLogView(true); }));
  if (close) button($("ui.tools.openPanel"), "panel-top", open(() => { void plugin.openDashboard(); }), el.createDiv("fns-popup-footer"));
  const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.setText(value); };
  return () => {
    const status = display(plugin);
    const busy = plugin.isSyncing || plugin.websocket.oneWayPending;
    sync.disabled = inventory.disabled = full.disabled = busy;
    stop.hidden = !busy;
    pause.hidden = !plugin.websocket.isRegister;
    resume.hidden = !pause.hidden;
    text(state, status.label);
    state.dataset.tone = status.tone;
    const pct = busy ? Math.floor(plugin.progressTracker.getOverallPct()) : 0;
    if (progress.value !== pct || !progress.hasAttribute("value")) progress.value = pct;
    text(percent, pct + "%");
    text(device.value, plugin.getClientName() || "—");
    const result = snapshot();
    text(remote.caption, result?.noteOnly ? $("ui.tools.noteFallback") : $("ui.tools.remote"));
    text(remote.value, result?.time || (plugin.websocket.isAuth ? $("ui.tools.na") : $("setting.remote.disconnected")));
    const devices = result?.devices?.length
      ? result.devices
      : (result?.device ? [result.device] : []);
    text(source.value, devices.length ? devices.join(", ") : "—");
    text(detail, busy ? plugin.progressTracker.getDetailText() : "");
    const time = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
    text(last.value, time ? new Date(time).toLocaleString() : "—");
    text(conflicts, String(plugin.syncState.conflictedPaths.size));
    text(failures, String(SyncLogManager.getInstance().getUnreadFailedCount()));
  };
}

export class Dashboard extends ItemView {
  private logRoot: ReturnType<typeof mountSyncLog> | null = null;
  constructor(leaf: WorkspaceLeaf, private plugin: FastSync) { super(leaf); }
  getViewType() { return DASHBOARD; }
  getDisplayText() { return $("ui.tools.panel"); }
  getIcon() { return "activity"; }
  async onOpen() {
    this.contentEl.empty();
    this.logRoot?.unmount();
    this.logRoot = null;
    const shell = this.contentEl.createDiv("fns-dashboard-shell");
    const grid = shell.createDiv("fns-dashboard-grid");
    const mainColumn = grid.createDiv("fns-dashboard-main");
    const panel = mainColumn.createDiv("fns-dashboard");
    const refresh = renderPanel(panel, this.plugin);
    const logColumn = grid.createDiv("fns-dashboard-log");
    this.logRoot = mountSyncLog(logColumn, this.plugin);
    refresh();
    this.registerInterval(this.contentEl.win.setInterval(refresh, 600));
  }
  async onClose() {
    this.logRoot?.unmount();
    this.logRoot = null;
  }
}

export function installDashboard(plugin: FastSync) {
  plugin.addCommand({ id: "dashboard", name: $("ui.tools.openPanel"), callback: () => { void plugin.openDashboard(); } });
  const workspace = plugin.app.workspace;
  const legacyPanel = workspace.getLeavesOfType(DASHBOARD).some(leaf =>
    leaf.getRoot() === workspace.leftSplit || leaf.getRoot() === workspace.rightSplit);
  if (plugin.settings.dashboardOnStartup || legacyPanel) void plugin.openDashboard();
  const controls = mountStatusControls(plugin.app, {
    activate: () => {
      if (plugin.settings.floatingAction === "sync") void startupSync(plugin);
      else void plugin.openDashboard();
    },
    clickOpensPopup: () => plugin.settings.floatingAction === "popup",
    renderPopup: (el, close) => renderPanel(el, plugin, close)
  });
  const refresh = () => {
    const action = plugin.settings.floatingAction;
    controls.update(display(plugin), plugin.settings.floatingStatus,
      action === "sync" ? $("ui.menu.default_sync") : action === "panel" ? $("ui.tools.openPanel") : $("ui.tools.popup"));
  };
  plugin.register(() => controls.dispose());
  plugin.registerInterval(plugin.app.workspace.containerEl.win.setInterval(refresh, 600));
  refresh();
}
