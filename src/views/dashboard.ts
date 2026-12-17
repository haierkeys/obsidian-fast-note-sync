import { ItemView, WorkspaceLeaf, setIcon, Platform } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { mountStatusControls, type SyncDisplay } from "../lib/ui/floating";
import { cancelSync, startupSync } from "../lib/sync/operator";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type { AppWithInternal } from "../lib/utils/types";
import { formatFileSize, isPathExcluded, showSyncNotice } from "../lib/utils/helpers";
import { formatConnectionTestMessage } from "../lib/ui/connection_test";
import { floatingActionLabel, runFloatingAction } from "../lib/ui/floating_actions";
import { WSClientsModal } from "./ws-clients-modal";
import { ConflictListModal } from "./conflict-list-modal";
import { ShareManageModal } from "./share-manage-modal";
import { RecycleBinModal } from "./recycle-bin-modal";
import { mountSyncLog } from "./sync-log-view";

export const DASHBOARD = "fns-dashboard";

function display(plugin: FastSync): SyncDisplay {
  if (plugin.isSyncing) {
    const phase = plugin.progressTracker.getPhase();
    const stage = phase === "hash"
      ? $(plugin.currentSyncType === "incremental" ? "ui.status.stage_quick_search" : "ui.status.stage_full_search")
      : $("ui.status.stage_syncing");
    const pct = Math.floor(plugin.progressTracker.getOverallPct());
    return { icon: "refresh-cw", tone: "active", label: `${pct}% ${stage}` };
  }
  if (!plugin.websocket.isRegister) return { icon: "pause", tone: "idle", label: $("ui.menu.enable_sync") };
  if (!plugin.websocket.isAuth) return { icon: "wifi-off", tone: "error", label: $("setting.remote.disconnected") };
  if (plugin.syncState.conflictedPaths.size) return { icon: "alert-triangle", tone: "warning", label: $("ui.menu.conflicts") };
  const barState = plugin.statusBarManager?.getState();
  if (barState === "failed" || barState === "timeout") return { icon: "circle-alert", tone: "error", label: $("ui.status.failed") };
  if (SyncLogManager.getInstance().getUnreadFailedCount()) return { icon: "circle-alert", tone: "error", label: $("ui.tools.failed") };
  return { icon: "circle-check", tone: "success", label: $("setting.remote.connected") };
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

// 其他在线设备：来自服务端令牌接口的真实在线连接（非同步日志里可能过期的设备名）
// Other online devices: real online connections from the server token endpoint
// (not potentially stale device names collected from sync logs)
const onlineSnapshots = new WeakMap<FastSync, () => string[] | null>();

function onlineDevicesSnapshot(plugin: FastSync) {
  const cached = onlineSnapshots.get(plugin);
  if (cached) return cached;
  let current: string[] | null = null;
  let scope = "";
  let next = 0;
  let requestId = 0;
  const read = () => {
    const key = plugin.websocket.isAuth ? JSON.stringify([plugin.runApi, plugin.settings.apiToken]) : "";
    if (scope !== key) {
      scope = key;
      current = null;
      next = 0;
      requestId++;
    }
    if (key && Date.now() >= next) {
      next = Date.now() + 15000;
      const id = ++requestId;
      const expectedScope = key;
      void plugin.api.getPluginTokens().then(result => {
        if (id !== requestId || scope !== expectedScope) return;
        const names = new Set<string>();
        for (const token of result?.list ?? []) {
          const online = token.onlineClients ?? (token.isWsOnline ? token.activeClients ?? [] : []);
          for (const name of online) {
            const trimmed = (name || "").trim();
            if (trimmed) names.add(trimmed);
          }
        }
        current = Array.from(names);
      }).catch(() => {
        if (id === requestId && scope === expectedScope) current = [];
      });
    }
    return current;
  };
  onlineSnapshots.set(plugin, read);
  plugin.register(() => { requestId++; onlineSnapshots.delete(plugin); });
  return read;
}

interface LocalVaultStats {
  noteCount: number;
  noteSize: number;
  fileCount: number;
  fileSize: number;
  totalSize: number;
  syncNoteCount: number;
  syncNoteSize: number;
  syncFileCount: number;
  syncFileSize: number;
  syncTotalSize: number;
}

const localStatsCache = new WeakMap<FastSync, { at: number; stats: LocalVaultStats }>();

function localVaultStats(plugin: FastSync): LocalVaultStats {
  const now = Date.now();
  const cached = localStatsCache.get(plugin);
  if (cached && now - cached.at < 2000) return cached.stats;
  const stats: LocalVaultStats = {
    noteCount: 0, noteSize: 0, fileCount: 0, fileSize: 0, totalSize: 0,
    syncNoteCount: 0, syncNoteSize: 0, syncFileCount: 0, syncFileSize: 0, syncTotalSize: 0,
  };
  try {
    for (const file of plugin.app.vault.getFiles()) {
      const size = file.stat?.size || 0;
      const isNote = file.extension === "md";
      if (isNote) {
        stats.noteCount++;
        stats.noteSize += size;
      } else {
        stats.fileCount++;
        stats.fileSize += size;
      }
      if (!isPathExcluded(file.path, plugin)) {
        if (isNote) {
          stats.syncNoteCount++;
          stats.syncNoteSize += size;
        } else {
          stats.syncFileCount++;
          stats.syncFileSize += size;
        }
      }
    }
  } catch {
    // Fall through with whatever was counted
  }
  stats.totalSize = stats.noteSize + stats.fileSize;
  stats.syncTotalSize = stats.syncNoteSize + stats.syncFileSize;
  localStatsCache.set(plugin, { at: now, stats });
  return stats;
}

const CUMULATIVE_TYPES = ["note", "attachment", "config"] as const;
type CumulativeType = (typeof CUMULATIVE_TYPES)[number];
const CUMULATIVE_ICONS: Record<CumulativeType, string> = {
  note: "notebook-text",
  attachment: "paperclip",
  config: "file-cog",
};
const CUMULATIVE_LABEL_KEYS: Record<CumulativeType, "ui.log.category_note" | "ui.log.category_attachment" | "ui.log.category_config"> = {
  note: "ui.log.category_note",
  attachment: "ui.log.category_attachment",
  config: "ui.log.category_config",
};

interface CumulativeDirection {
  all: number;
  note: number;
  attachment: number;
  config: number;
}

interface CumulativeStats {
  total: CumulativeDirection;
  upload: CumulativeDirection;
  download: CumulativeDirection;
}

const cumulativeCache = new WeakMap<FastSync, { key: string; stats: CumulativeStats }>();

function emptyDirection(): CumulativeDirection {
  return { all: 0, note: 0, attachment: 0, config: 0 };
}

function cumulativeStats(plugin: FastSync): CumulativeStats {
  const logs = SyncLogManager.getInstance().getLogs();
  const newest = logs[0];
  const oldest = logs[logs.length - 1];
  const key = [logs.length, newest?.id ?? "", newest?.timestamp ?? 0, oldest?.id ?? ""].join("|");
  const cached = cumulativeCache.get(plugin);
  if (cached && cached.key === key) return cached.stats;
  const stats: CumulativeStats = { total: emptyDirection(), upload: emptyDirection(), download: emptyDirection() };
  const add = (type: CumulativeType, counts?: { upload?: number; modify?: number }) => {
    const upload = Math.max(0, Math.trunc(Number(counts?.upload) || 0));
    const download = Math.max(0, Math.trunc(Number(counts?.modify) || 0));
    stats.upload[type] += upload;
    stats.upload.all += upload;
    stats.download[type] += download;
    stats.download.all += download;
    stats.total[type] += upload + download;
    stats.total.all += upload + download;
  };
  for (const log of logs) {
    if (log.action !== "SyncSummary" || log.status !== "success" || !log.message) continue;
    try {
      const payload = JSON.parse(log.message) as {
        note?: { upload?: number; modify?: number };
        file?: { upload?: number; modify?: number };
        config?: { upload?: number; modify?: number };
      };
      add("note", payload.note);
      add("attachment", payload.file);
      add("config", payload.config);
    } catch {
      // Ignore malformed summary rows
    }
  }
  cumulativeCache.set(plugin, { key, stats });
  return stats;
}

type RemoteVaultStats = Awaited<ReturnType<FastSync["api"]["getVaultList"]>>[number];
const vaultStatsSnapshots = new WeakMap<FastSync, () => RemoteVaultStats | null>();

function remoteVaultStats(plugin: FastSync) {
  const cached = vaultStatsSnapshots.get(plugin);
  if (cached) return cached;
  let current: RemoteVaultStats | null = null;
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
      void plugin.api.getVaultList(controller.signal).then(list => {
        if (controller.signal.aborted) return;
        current = list.find(item => item.vault === plugin.settings.vault) || null;
      }).catch(() => {
        if (!controller.signal.aborted) current = null;
      }).finally(() => {
        if (pending === controller) {
          next = Date.now() + 15000;
          pending = undefined;
        }
      });
    }
    return current;
  };
  vaultStatsSnapshots.set(plugin, read);
  plugin.register(() => { pending?.abort(); vaultStatsSnapshots.delete(plugin); });
  return read;
}

function renderPanel(el: HTMLElement, plugin: FastSync, close?: () => void) {
  if (!close) {
    const heading = el.createEl("h2");
    setIcon(heading.createSpan(), "activity");
    heading.createSpan({ text: $("ui.tools.panel") });
  }
  const bar = el.createDiv("fns-popup-actions");
  const button = (name: string, icon: string, run: (event?: MouseEvent) => void, target = bar, opts?: {
    shortLabel?: string; chevron?: boolean; primary?: boolean; showPopupText?: boolean;
  }) => {
    const b = target.createEl("button", { cls: "fns-ball-action", attr: { type: "button", "aria-label": name, title: name } });
    if (opts?.primary) b.addClass("is-primary");
    const iconEl = b.createSpan({ cls: "fns-ball-action-icon" });
    setIcon(iconEl, icon);
    if (opts?.chevron) {
      const chevron = iconEl.createSpan({ cls: "fns-ball-action-chevron" });
      setIcon(chevron, "chevron-down");
    }
    const showText = !close || target !== bar || opts?.showPopupText;
    if (showText) b.createSpan({ cls: "fns-ball-action-text", text: close && target === bar && opts?.shortLabel ? opts.shortLabel : name });
    b.onclick = event => run(event);
    return b;
  };
  const sync = button($("ui.menu.default_sync"), "refresh-cw", () => { void startupSync(plugin); }, bar, {
    shortLabel: $("ui.tools.quickShort"), showPopupText: true, primary: true,
  });
  sync.title = $("ui.menu.default_sync_desc");
  const modes = button($("ui.tools.syncModes"), "cloud-sync", event => {
    plugin.menuManager.showSyncModeMenu(modes, event);
  }, bar, { chevron: true });
  modes.title = $("ui.tools.syncModes");
  const stop = button($("ui.tools.stop"), "square", () => cancelSync(plugin));
  const pause = button($("ui.menu.disable_sync"), "pause", () => {
    cancelSync(plugin);
    plugin.websocket.pause();
  });
  const resume = button($("ui.menu.enable_sync"), "play", () => { void plugin.websocket.resume(); });

  // 测试服务连接：结果通过通知返回，按钮保持成功/失败状态
  // Test server connection: report result via notice and keep success/failure state on the button
  let testState: "idle" | "testing" | "success" | "error" = "idle";
  const test = button($("ui.tools.testConnection"), "search-check", () => { void runConnectionTest(); });
  const setTestVisual = () => {
    test.disabled = testState === "testing";
    test.dataset.tone = testState;
    test.toggleClass("is-testing", testState === "testing");
    const iconEl = test.firstElementChild as HTMLElement | null;
    if (iconEl) {
      setIcon(iconEl, testState === "testing" ? "loader-2"
        : testState === "success" ? "circle-check"
        : testState === "error" ? "circle-alert" : "search-check");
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
    button($("setting.tab.sync"), "list-filter", open(() => settings(true)));
  } else {
    button($("ui.menu.conflicts"), "git-merge", open(() => new ConflictListModal(plugin.app, plugin).open()));
  }
  button($("ui.menu.settings"), "settings", open(() => settings(false)));
  button($("ui.log.title"), "scroll-text", open(() => { void plugin.activateLogView(); }));
  if (close) {
    button($("ui.tools.viewFailures"), "circle-alert", open(() => { void plugin.activateLogView(true); }));
  }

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
  const statsSnapshot = remoteVaultStats(plugin);
  const onlineSnapshot = onlineDevicesSnapshot(plugin);

  type CumulativeDirectionKey = "total" | "upload" | "download";
  type PillRef = { pill: HTMLButtonElement; count: HTMLSpanElement };
  const jumpToLog = (category: "all" | CumulativeType, behavior: "all" | "upload" | "download") => {
    const filters = { category, behavior };
    if (close) {
      close();
      void plugin.activateLogView(false, filters);
      return;
    }
    // 完整面板内嵌日志列：直接应用筛选并把日志列滚动到可视区域，不再额外展开侧边栏
    // Full dashboard embeds the log column: apply filters there and scroll it into view
    // instead of opening a duplicate sidebar log view
    plugin.app.workspace.trigger("fns:log-view-set-filters", filters);
    const logColumn = el.closest(".fns-dashboard-shell")?.querySelector<HTMLElement>(".fns-dashboard-log");
    logColumn?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  const cumulativeEl = el.createDiv("fns-sync-cumulative");
  const makeCumulativePill = (
    parent: HTMLElement,
    opts: {
      tone: CumulativeDirectionKey;
      icon: string;
      label?: string;
      title: string;
      category: "all" | CumulativeType;
      behavior: "all" | "upload" | "download";
      typePill?: boolean;
    }
  ): PillRef => {
    const pill = parent.createEl("button", {
      cls: `fns-sync-pill is-${opts.tone}`,
      attr: { type: "button", title: opts.title, "aria-label": opts.title },
    });
    if (opts.typePill) pill.addClass("is-type");
    if (opts.category !== "all") pill.addClass(`fns-category-color-${opts.category}`);
    const iconEl = pill.createSpan({ cls: "fns-sync-pill-icon" });
    setIcon(iconEl, opts.icon);
    if (opts.label) pill.createSpan({ cls: "fns-sync-pill-label", text: opts.label });
    const count = pill.createSpan({ cls: "fns-sync-pill-count", text: "0" });
    pill.onclick = () => jumpToLog(opts.category, opts.behavior);
    return { pill, count };
  };
  const makeCumulativeRow = (
    tone: CumulativeDirectionKey,
    icon: string,
    titleKey: "ui.tools.cumulative" | "ui.tools.cumulativeUpload" | "ui.tools.cumulativeDownload",
    behavior: "all" | "upload" | "download",
  ) => {
    const rowEl = cumulativeEl.createDiv("fns-cumulative-row");
    const title = $(titleKey);
    const main = makeCumulativePill(rowEl, {
      tone, icon, label: $("ui.tools.cumulative"), title,
      category: "all", behavior,
    });
    const types = {} as Record<CumulativeType, PillRef>;
    for (const type of CUMULATIVE_TYPES) {
      types[type] = makeCumulativePill(rowEl, {
        tone,
        icon: CUMULATIVE_ICONS[type],
        title: `${$(CUMULATIVE_LABEL_KEYS[type])} · ${title}`,
        category: type,
        behavior,
        typePill: true,
      });
    }
    return { main, types };
  };
  const cumulativeRows = {
    total: makeCumulativeRow("total", "cloud-sync", "ui.tools.cumulative", "all"),
    upload: makeCumulativeRow("upload", "cloud-upload", "ui.tools.cumulativeUpload", "upload"),
    download: makeCumulativeRow("download", "cloud-download", "ui.tools.cumulativeDownload", "download"),
  };

  const statsBoard = el.createDiv("fns-vault-stats");
  const statCard = (kind: "remote" | "local", title: string, icon: string) => {
    const card = statsBoard.createDiv({ cls: `fns-vault-card fns-vault-card-${kind}`, attr: { "aria-label": title } });
    const head = card.createDiv("fns-vault-card-head");
    setIcon(head.createSpan({ cls: "fns-vault-card-icon" }), icon);
    head.createSpan({ cls: "fns-vault-card-title", text: title });
    const rows = card.createDiv("fns-vault-card-rows");
    const statRow = (rowIcon: string, label: string) => {
      const rowEl = rows.createDiv("fns-vault-metric");
      const labelEl = rowEl.createDiv("fns-vault-metric-label");
      setIcon(labelEl.createSpan({ cls: "fns-vault-metric-icon" }), rowIcon);
      labelEl.createSpan({ text: label });
      return rowEl.createDiv("fns-vault-metric-value");
    };
    return {
      notes: statRow("file-text", $("ui.tools.statNotes")),
      attachments: statRow("paperclip", $("ui.tools.statAttachments")),
      space: statRow("hard-drive", $("ui.tools.statSpace")),
    };
  };
  const remoteStats = statCard("remote", $("ui.tools.remoteStats"), "cloud");
  const localStats = statCard("local", $("ui.tools.localStats"), Platform.isMobile ? "smartphone" : "monitor");
  const makePairValue = (node: HTMLElement) => {
    node.addClass("is-pair");
    const main = node.createSpan({ cls: "fns-vault-metric-main" });
    const sub = node.createSpan({ cls: "fns-vault-metric-sub" });
    return (syncable: string, actual: string) => {
      if (main.textContent !== syncable) main.textContent = syncable;
      const subText = $("ui.tools.syncableActualSub", { actual });
      if (sub.textContent !== subText) sub.textContent = subText;
    };
  };
  const localNotePair = makePairValue(localStats.notes);
  const localFilePair = makePairValue(localStats.attachments);
  const localSpacePair = makePairValue(localStats.space);
  const statsHint = statsBoard.createDiv({ cls: "fns-vault-stats-hint", attr: { role: "note" } });
  setIcon(statsHint.createSpan({ cls: "fns-vault-stats-hint-icon" }), "info");
  const statsHintText = statsHint.createSpan({ cls: "fns-vault-stats-hint-text" });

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
    sync.disabled = modes.disabled = busy;
    stop.hidden = !busy;
    pause.hidden = !plugin.websocket.isRegister;
    resume.hidden = !pause.hidden;
    text(state, status.label);
    state.dataset.tone = status.tone;
    const barState = plugin.statusBarManager?.getState();
    const terminalState = !busy && barState === "completed" ? "completed"
      : !busy && (barState === "failed" || barState === "cancelled" || barState === "timeout") ? "failed"
      : "idle";
    const pct = busy ? Math.floor(plugin.progressTracker.getOverallPct())
      : terminalState === "idle" ? 0 : 100;
    overview.dataset.state = busy ? "syncing" : terminalState;
    if (progress.value !== pct || !progress.hasAttribute("value")) progress.value = pct;
    text(percent, pct + "%");
    text(device.value, plugin.getClientName() || "—");
    const result = snapshot();
    text(remote.caption, result?.noteOnly ? $("ui.tools.noteFallback") : $("ui.tools.remote"));
    text(remote.value, result?.time || (plugin.websocket.isAuth ? $("ui.tools.na") : $("setting.remote.disconnected")));
    const selfName = (plugin.getClientName() || "").trim().toLowerCase();
    const online = onlineSnapshot();
    const devices: string[] = [];
    const seenDevices = new Set<string>();
    for (const rawName of online ?? []) {
      const name = (rawName || "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (key === selfName || seenDevices.has(key)) continue;
      seenDevices.add(key);
      devices.push(name);
    }
    text(source.value, devices.length ? devices.join(", ") : $("ui.tools.none"));
    const formatCount = (value: number) => Math.max(0, Number(value) || 0).toLocaleString();
    const remoteVault = statsSnapshot();
    text(remoteStats.notes, remoteVault ? formatCount(remoteVault.noteCount) : "—");
    text(remoteStats.attachments, remoteVault ? formatCount(remoteVault.fileCount) : "—");
    text(remoteStats.space, remoteVault ? formatFileSize(remoteVault.size) : "—");
    const local = localVaultStats(plugin);
    localNotePair(formatCount(local.syncNoteCount), formatCount(local.noteCount));
    localFilePair(formatCount(local.syncFileCount), formatCount(local.fileCount));
    localSpacePair(formatFileSize(local.syncTotalSize), formatFileSize(local.totalSize));
    // 远端包含已排除/已删除的历史文件时，在组件下方提示差异来源
    // When remote keeps excluded/deleted leftovers, explain the gap below the component
    const gapNotes = remoteVault ? Math.max(0, remoteVault.noteCount - local.syncNoteCount) : 0;
    const gapFiles = remoteVault ? Math.max(0, remoteVault.fileCount - local.syncFileCount) : 0;
    const gapSize = remoteVault ? Math.max(0, remoteVault.size - local.syncTotalSize) : 0;
    const gapHint = remoteVault && (gapNotes > 0 || gapFiles > 0 || gapSize > 0)
      ? $("ui.tools.remoteGapHint", {
          notes: formatCount(gapNotes),
          files: formatCount(gapFiles),
          size: formatFileSize(gapSize),
        })
      : "";
    text(statsHintText, gapHint);
    statsHint.hidden = !gapHint;
    const cumulative = cumulativeStats(plugin);
    for (const direction of ["total", "upload", "download"] as const) {
      const rowRef = cumulativeRows[direction];
      text(rowRef.main.count, formatCount(cumulative[direction].all));
      for (const type of CUMULATIVE_TYPES) {
        text(rowRef.types[type].count, formatCount(cumulative[direction][type]));
      }
    }
    overview.toggleClass("fns-hidden", !!close && !plugin.settings.floatingShowMetrics);
    cumulativeEl.toggleClass("fns-hidden", !!close && !plugin.settings.floatingShowCumulative);
    statsBoard.toggleClass("fns-hidden", !!close && !plugin.settings.floatingShowStats);
    summary.toggleClass("fns-hidden", !!close && !plugin.settings.floatingShowSummary);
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
      if (plugin.settings.floatingCustomActionEnabled) {
        void runFloatingAction(plugin, plugin.settings.floatingAction);
      } else {
        void plugin.openDashboard();
      }
    },
    clickOpensPopup: () => !plugin.settings.floatingCustomActionEnabled,
    renderPopup: (el, close) => renderPanel(el, plugin, close)
  });
  const refresh = () => {
    const label = plugin.settings.floatingCustomActionEnabled
      ? floatingActionLabel(plugin.settings.floatingAction)
      : $("ui.tools.popup");
    controls.update(display(plugin), plugin.settings.floatingStatus, label);
  };
  plugin.register(() => controls.dispose());
  plugin.registerInterval(plugin.app.workspace.containerEl.win.setInterval(refresh, 600));
  refresh();
}
