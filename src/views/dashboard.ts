import { eventIcon, oneWayLabel } from "../lib/ui/sync_labels";
import { ItemView, WorkspaceLeaf, setIcon, Platform } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { mountStatusControls, type SyncDisplay } from "../lib/ui/floating";
import { cancelSync, startupFullSync, startupIncrementalSync, startupSync } from "../lib/sync/operator";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type { AppWithInternal } from "../lib/utils/types";
import { WSClientsModal } from "./ws-clients-modal";
import { ConflictListModal } from "./conflict-list-modal";
import { ShareManageModal } from "./share-manage-modal";
import { RecycleBinModal } from "./recycle-bin-modal";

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
    const b = target.createEl("button", { cls: "fns-ball-action", attr: { "aria-label": name, title: name } });
    setIcon(b.createSpan(), icon);
    if (!close || target !== bar) b.createSpan({ text: name });
    b.onclick = run;
    return b;
  };
  const sync = button($("ui.menu.default_sync"), "refresh-cw", () => { void startupSync(plugin); });
  const incremental = button($("ui.menu.incremental_sync"), "list-filter", () => { void startupIncrementalSync(plugin); });
  sync.title = $("ui.menu.default_sync_desc");
  incremental.title = $("ui.menu.incremental_sync_desc");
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
  const state = row("vault", plugin.app.vault.getName());
  const conflicts = row("git-merge", $("ui.menu.conflicts"));
  const failures = row("circle-alert", $("ui.tools.failed"));
  if (close) button($("ui.tools.openPanel"), "panel-top", open(() => { void plugin.openDashboard(); }), el.createDiv("fns-popup-footer"));
  const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.setText(value); };
  return () => {
    const status = display(plugin);
    const busy = plugin.isSyncing || plugin.websocket.oneWayPending;
    sync.disabled = incremental.disabled = full.disabled = busy;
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
    text(source.value, result?.device || "—");
    text(detail, busy ? plugin.progressTracker.getDetailText() : "");
    const time = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
    text(last.value, time ? new Date(time).toLocaleString() : "—");
    text(conflicts, String(plugin.syncState.conflictedPaths.size));
    text(failures, String(SyncLogManager.getInstance().getUnreadFailedCount()));
  };
}

export class Dashboard extends ItemView {
  constructor(leaf: WorkspaceLeaf, private plugin: FastSync) { super(leaf); }
  getViewType() { return DASHBOARD; }
  getDisplayText() { return $("ui.tools.panel"); }
  getIcon() { return "activity"; }
  async onOpen() {
    this.contentEl.empty();
    const panel = this.contentEl.createDiv("fns-dashboard");
    const refresh = renderPanel(panel, this.plugin);
    const recent = panel.createEl("section", { cls: "fns-recent" });
    const header = recent.createDiv("fns-recent-header");
    header.createEl("h3", { text: $("ui.log.title") });
    const more = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": $("ui.log.title") } });
    setIcon(more, "arrow-up-right");
    more.onclick = () => { void this.plugin.activateLogView(); };
    const entries = recent.createDiv();
    this.register(SyncLogManager.getInstance().subscribe(logs => {
      entries.empty();
      let shown = 0;
      for (const log of logs) {
        if (log.vault && log.vault !== this.plugin.settings.vault) continue;
        const row = entries.createDiv("fns-tool-row");
        setIcon(row.createSpan(), eventIcon(log));
        const label = log.action === "SyncSummary" ? $("ui.status.completed") :
          $(`ui.log.action.${log.action}` as Parameters<typeof $>[0]);
        row.createSpan({ text: log.path || (log.status === "cancelled" ? $("ui.status.cancelled") : label) || log.action });
        row.createSpan({ text: new Date(log.timestamp).toLocaleTimeString() });
        if (++shown === 5) break;
      }
      if (!shown) entries.createDiv({ cls: "fns-muted-text", text: $("ui.log.empty") });
    }));
    refresh();
    this.registerInterval(this.contentEl.win.setInterval(refresh, 600));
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
