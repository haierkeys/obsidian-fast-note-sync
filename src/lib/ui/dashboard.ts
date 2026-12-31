import { Modal, Platform, setIcon } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { startupSync } from "../sync/operator";
import { ConflictListModal } from "../../views/conflict-list-modal";
import { mountStatusControls, type SyncDisplay } from "./floating";

// The attachment outbox is optional on clients without commit support.
function conflictCount(plugin: FastSync) {
  const { syncOutbox } = plugin as FastSync & { syncOutbox?: { attachmentConflicts(): readonly unknown[] } };
  return plugin.syncState.conflictedPaths.size + (syncOutbox?.attachmentConflicts?.().length ?? 0);
}

const LOCAL_KEY = "fast-note-sync-dashboard";
const sections = [
  ["metrics", "activity"], ["cumulative", "cloud-sync"], ["stats", "hard-drive"], ["summary", "list-checks"]
] as const;
type Section = typeof sections[number][0];
const sectionName = (section: Section) => $(`ui.tools.${section}` as const);

const shortcuts = ["panel", "sync"] as const;
type Shortcut = typeof shortcuts[number];
type Preferences = Record<Shortcut | Section | "floating", boolean> & { action: Shortcut | "log" | "popup" };

/** Display controls are device-specific. Never interpret malformed storage as a sync action.
 * 各端独立配置控件。存储格式异常时不执行同步。 */
export function readPreferences(value: unknown): Preferences {
  const v = (value && typeof value === "object" ? value : {}) as Partial<Preferences>;
  return {
    metrics: v.metrics !== false,
    cumulative: v.cumulative !== false,
    stats: v.stats !== false,
    summary: v.summary !== false,
    panel: v.panel === true,
    sync: v.sync === true,
    floating: v.floating === true,
    action: v.action === "panel" || v.action === "log" || v.action === "sync" ? v.action : "popup",
  };
}

export function canStartSync(plugin: FastSync): boolean {
  return plugin.websocket.isAuth && plugin.websocket.isRegister &&
    (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) &&
    !plugin.isSyncing && !plugin.syncState.activeSyncContext;
}

function getDisplay(plugin: FastSync, progress: number): SyncDisplay {
  if (plugin.isSyncing) {
    return { icon: "refresh-cw", label: $("ui.status.syncing") + " " + progress + "%", tone: "active", progress };
  }
  const conflicts = conflictCount(plugin);
  if (conflicts) return { icon: "git-merge", label: $("ui.menu.conflicts") + " · " + conflicts, tone: "warning" };
  return plugin.websocket.isAuth
    ? { icon: "wifi", label: $("setting.remote.connected"), tone: "idle" }
    : { icon: "wifi-off", label: $("setting.remote.disconnected"), tone: "idle" };
}

const labels = () => ({
  panel: $("ui.tools.openPanel"), sync: $("ui.menu.default_sync"), log: $("ui.log.title"),
  popup: $("ui.tools.popup"),
});
const icons = { panel: "layout-dashboard", sync: "refresh-cw", log: "scroll-text" };

class DashboardModal extends Modal {
  private update?: () => void;
  constructor(private readonly dashboard: SyncDashboard) { super(dashboard.plugin.app); }
  onOpen(): void {
    this.setTitle($("ui.tools.panel"));
    this.update = this.dashboard.render(this.contentEl, () => this.close(), false);
    this.update();
  }
  refresh() { this.update?.(); }
  get isVisible() { return !!this.update; }
  onClose(): void {
    this.update = undefined;
    this.contentEl.empty();
  }
}

export class SyncDashboard {
  preferences: Preferences;
  private controls?: ReturnType<typeof mountStatusControls>;
  private status?: HTMLElement;
  private statusSync?: HTMLButtonElement;
  private readonly modal: DashboardModal;
  private frame?: number;
  private disposed = false;
  private progress = 0;
  private detail = "";

  setProgress(pct: number, detail: string) {
    if (this.disposed) return;
    this.progress = pct;
    this.detail = detail;
    this.refresh();
  }


  constructor(readonly plugin: FastSync) {
    this.preferences = readPreferences(plugin.app.loadLocalStorage(LOCAL_KEY));
    this.modal = new DashboardModal(this);
    plugin.addCommand({ id: "sync-dashboard", name: $("ui.tools.openPanel"), callback: () => this.modal.open() });
    plugin.websocket.addStatusListener(this.refresh);
    this.mount();
  }

  configure(change: Partial<Preferences>) {
    if (this.disposed) return;
    this.preferences = readPreferences({ ...this.preferences, ...change });
    this.plugin.app.saveLocalStorage(LOCAL_KEY, this.preferences);
    this.mount();
  }

  renderSections(control: HTMLElement) {
    control.addClass("fns-floating-sections-control");
    const grid = control.createDiv({ cls: "fns-floating-sections-grid", attr: { role: "group", "aria-label": $("ui.tools.sections") } });
    for (const [id, icon] of sections) {
      const cell = grid.createDiv("fns-floating-section-cell");
      const label = sectionName(id);
      const toggle = cell.createEl("button", { cls: "fns-floating-section-toggle",
        attr: { type: "button", "aria-pressed": String(this.preferences[id]), title: label } });
      setIcon(toggle.createSpan({ attr: { "aria-hidden": "true" } }), icon);
      toggle.createSpan({ cls: "fns-floating-section-toggle-label", text: label });
      toggle.onclick = () => {
        this.configure({ [id]: !this.preferences[id] });
        toggle.setAttribute("aria-pressed", String(this.preferences[id]));
      };
      const preview = cell.createEl("button", { cls: "clickable-icon fns-floating-section-preview",
        attr: { type: "button", "aria-label": $("ui.tools.preview") + " · " + label } });
      setIcon(preview, "eye");
      preview.onclick = () => {
        const modal = new Modal(this.plugin.app);
        modal.setTitle(label);
        modal.contentEl.createDiv({ cls: "fns-dashboard-detail", text: this.sectionText(id) });
        modal.open();
      };
    }
  }

  private sectionText(id: Section) {
    const p = this.plugin;
    switch (id) {
      case "metrics": return [$("ui.tools.device"), p.app.vault.getName(), p.settings.vault]
        .filter((value, index, all) => value && all.indexOf(value) === index).join(" · ");
      case "cumulative": return $("ui.tools.progress") + " · " + p.getCompletedTasks() + " / " + p.getTotalTasks();
      case "stats": return $("ui.tools.files") + " " + (p.fileHashManager?.getStats().totalFiles ?? 0) +
        " · " + $("ui.log.category_config") + " " + (p.configHashManager?.getStats().totalConfigs ?? 0);
      case "summary": return getDisplay(p, this.progress).label;
    }
  }

  private mount() {
    if (this.disposed) return;
    const { plugin, preferences } = this;
    if (preferences.floating && !this.controls) {
      this.controls = mountStatusControls(plugin.app, {
        clickOpensPopup: () => this.preferences.action === "popup",
        activate: () => this.run(this.preferences.action),
        renderPopup: (el, close) => this.render(el, close, true),
      });
    } else if (!preferences.floating) {
      this.controls?.dispose();
      this.controls = undefined;
    }
    if (!Platform.isMobile && shortcuts.some(id => preferences[id])) {
      this.status ??= plugin.addStatusBarItem();
      this.status.addClass("fns-dashboard-shortcuts");
      this.status.removeClass("fns-hidden");
      this.status.empty();
      this.statusSync = undefined;
      for (const id of shortcuts) {
        if (!preferences[id]) continue;
        const button = this.status.createEl("button", {
          cls: "clickable-icon", attr: { type: "button", "aria-label": labels()[id] },
        });
        setIcon(button, icons[id]);
        button.onclick = () => this.run(id);
        if (id === "sync") this.statusSync = button;
      }
    } else if (this.status) {
      this.status.empty();
      this.status.addClass("fns-hidden");
      this.statusSync = undefined;
    }
    this.refresh();
  }

  private run(action: Preferences["action"]) {
    if (action === "log") void this.plugin.activateLogView();
    else if (action === "sync" && canStartSync(this.plugin)) startupSync(this.plugin);
    else this.modal.open();
    this.refresh();
  }

  // Keep focus and scroll intact while receiving progress events.
  // 更新进度只替换文本，保留焦点与滚动位置。
  render(el: HTMLElement, close: () => void, compact: boolean) {
    const { plugin } = this;
    const body = el.createDiv("fns-dashboard");
    const status = body.createDiv("fns-dashboard-status");
    const bar = body.createEl("progress", { attr: { max: "100", "aria-label": $("ui.tools.progress") } });
    const detail = body.createDiv("fns-dashboard-detail");
    const totals = body.createDiv("fns-dashboard-detail");
    const stats = body.createDiv("fns-dashboard-detail");
    const actions = body.createDiv("fns-dashboard-actions");
    const button = (label: string, icon: string, run: () => void) => {
      const btn = actions.createEl("button", { attr: { type: "button" } });
      setIcon(btn.createSpan({ attr: { "aria-hidden": "true" } }), icon);
      btn.createSpan({ text: label });
      btn.onclick = () => { close(); run(); };
      return btn;
    };
    const sync = button(labels().sync, icons.sync, () => this.run("sync"));
    sync.addClass("mod-cta");
    button(labels().log, icons.log, () => this.run("log"));
    if (compact) button(labels().panel, icons.panel, () => this.run("panel"));
    else button($("ui.tools.viewFailures"), "circle-alert", () => { void plugin.activateLogView(true); });
    const conflicts = button($("ui.menu.conflicts"), "git-merge", () => new ConflictListModal(plugin.app, plugin).open());
    button($("ui.menu.settings"), "settings", () => plugin.activateSettings());

    const guide = compact ? null : body.createEl("details");
    guide?.createEl("summary", { text: $("ui.tools.guide") });
    guide?.createEl("p", { text: $("ui.tools.guideHint") });
    const steps = guide?.createEl("ol");
    const remote = steps?.createEl("li");
    const scope = steps?.createEl("li");
    const mode = steps?.createEl("li");
    if (guide) {
      guide.open = !plugin.websocket.isAuth || !(plugin.settings.syncEnabled || plugin.settings.configSyncEnabled);
      const navigation = guide.createDiv("fns-dashboard-actions");
      for (const id of ["REMOTE", "SYNC", "DISPLAY"] as const) {
        const title = { REMOTE: $("setting.tab.remote"), SYNC: $("setting.tab.sync"), DISPLAY: $("setting.tab.display") }[id];
        const btn = navigation.createEl("button", { text: title, attr: { type: "button" } });
        btn.onclick = () => {
          close();
          plugin.settingTab.navigateToTab(id);
        };
      }
    }
    return () => {
      const display = getDisplay(plugin, this.progress);
      const { settings: s, websocket } = plugin;
      status.setText(display.label);
      status.hidden = compact && !this.preferences.summary;
      detail.hidden = compact && !this.preferences.metrics;
      totals.hidden = compact && !this.preferences.cumulative;
      stats.hidden = compact && !this.preferences.stats;
      if (!totals.hidden) totals.setText(this.sectionText("cumulative"));
      if (!stats.hidden) stats.setText(this.sectionText("stats"));
      bar.hidden = status.hidden || display.progress === undefined;
      bar.value = display.progress ?? 0;
      const localVault = plugin.app.vault.getName();
      const remoteVault = s.vault;
      const vaultNames = remoteVault && remoteVault !== localVault
        ? [localVault, remoteVault]
        : [localVault || remoteVault];
      detail.setText(plugin.isSyncing ? this.detail :
        [$("ui.tools.device"), ...vaultNames].filter(Boolean).join(" · "));
      sync.disabled = !canStartSync(plugin);
      conflicts.disabled = !conflictCount(plugin);
      if (guide) {
        const check = (value: boolean, title: string) => (value ? "✓ " : "○ ") + title;
        remote?.setText([check(!!s.api, $("setting.remote.api_url")), check(!!s.apiToken, $("setting.remote.api_token")),
          check(websocket.isAuth, $(websocket.isAuth ? "setting.remote.connected" : "setting.remote.disconnected"))].join(" · "));
        scope?.setText([check(s.syncEnabled, $("setting.sync.auto_note")), check(s.configSyncEnabled, $("setting.sync.auto_config"))].join(" · "));
        mode?.setText([check(s.readonlySyncEnabled, $("setting.sync.readonly_sync")), check(s.manualSyncEnabled, $("setting.sync.manual_sync"))].join(" · "));
      }
    };
  }

  refresh = () => {
    if (this.disposed || this.frame !== undefined || (!this.statusSync && !this.controls && !this.modal.isVisible)) return;
    this.frame = this.plugin.app.workspace.containerEl.win.requestAnimationFrame(() => {
      this.frame = undefined;
      if (this.statusSync) this.statusSync.disabled = !canStartSync(this.plugin);
      this.controls?.update(getDisplay(this.plugin, this.progress), true, labels()[this.preferences.action]);
      this.modal.refresh();
    });
  };

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.plugin.websocket.removeStatusListener(this.refresh);
    if (this.frame !== undefined) {
      this.plugin.app.workspace.containerEl.win.cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }
    this.modal.close();
    this.controls?.dispose();
    this.controls = undefined;
    this.status?.remove();
    this.status = undefined;
    this.statusSync = undefined;
  }
}
