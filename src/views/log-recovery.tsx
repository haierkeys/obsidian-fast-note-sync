import {verifyOpenIssues} from "../lib/sync/verify_log_issues";
import {Modal, setIcon} from "obsidian";
import {$} from "../i18n/lang";
import {startupSync, startupFullSync, startupDeepSync} from "../lib/sync/operator";
import {SyncLogManager, type SyncLog} from "../lib/sync/sync_log_manager";
import {testConnection} from "../lib/ui/connection_test";
import {failedRound, folderFailure, localDeleteFailure, recoveryChoices, type RecoveryPlugin, type Solution} from "../lib/ui/log_recovery";
import {showSyncNotice} from "../lib/utils/helpers";
import {ConfirmModal} from "./confirm-modal";
import {NoteHistoryModal} from "./note-history/history-modal";
import {LucideIcon} from "./note-history/lucide-icon";

const labels = {
    settings: ["settings", "ui.menu.settings", "ui.resolve.settings"],
    probe: ["wifi", "ui.probe.title", "ui.probe.desc"],
    conflict: ["git-merge", "ui.conflict.menu_item", "ui.resolve.conflict"],
    history: ["history", "ui.log.action_history", "ui.resolve.history"],
    recycle: ["archive-restore", "ui.recycle_bin.title", "ui.resolve.recycle"],
    inspect: ["file-search", "ui.resolve.inspect", "ui.resolve.metadata"],
    sync: ["refresh-cw", "ui.resolve.quick", "ui.menu.default_sync_desc"],
    full: ["list-checks", "ui.menu.full_sync", "ui.menu.full_sync_desc"],
    deep: ["layers", "ui.resolve.deep", "ui.resolve.readAll"],
    pullFile: ["cloud-download", "ui.resolve.pullFile", "ui.resolve.fromCloud"],
    pushFile: ["cloud-upload", "ui.resolve.pushFile", "ui.resolve.fromLocal"],
    pullVault: ["cloud-download", "ui.resolve.pullVault", "ui.resolve.overwriteLocal"],
    pushVault: ["cloud-upload", "ui.resolve.pushVault", "ui.resolve.overwriteCloud"],
    deleteLocal: ["trash-2", "ui.resolve.deleteLocal", "ui.resolve.deleteLocalHint"],
    retryDelete: ["trash-2", "ui.resolve.retryDelete", "ui.resolve.checkDelete"],
} as const;

async function inspectAttachment(plugin: RecoveryPlugin, path: string, current: () => boolean) {
    const modal = new Modal(plugin.app);
    modal.setTitle($("ui.resolve.inspect"));
    const root = modal.contentEl;
    root.addClass("fns-solutions");
    root.createEl("code", {text:path});
    const result = root.createDiv({text:$("ui.history.loading")});
    root.createDiv({text:$("ui.resolve.metadata")});
    const controller = new AbortController();
    modal.onClose = () => controller.abort();
    modal.open();
    const timer = window.setTimeout(() => controller.abort(), 10000);
    const describe = (item?: {size:number; mtime:number} | null) =>
        item && Number.isFinite(item.size) && Number.isFinite(item.mtime)
            ? item.size.toLocaleString() + " B · " + new Date(item.mtime).toLocaleString()
            : $("ui.resolve.unknown");
    try {
        // The info endpoint also returns tombstones. A partial search never proves absence.
        const files = await plugin.api.getFileList(1, 50, false, path, controller.signal);
        if (!current() || controller.signal.aborted) return result.setText($("ui.resolve.unknown"));
        const local = plugin.app.vault.getFileByPath(path);
        const remote = files.list?.find(item => item.path === path);
        result.empty();
        result.createDiv({text:$("ui.conflict.local_title") + " · " + describe(local?.path === path ? local.stat : null)});
        result.createDiv({text:$("ui.conflict.server_title") + " · " + describe(remote)});
        const valid = () => current() && !controller.signal.aborted;
        const same = await plugin.compareMirrorFile?.(path, valid).catch(() => undefined);
        if (valid() && same !== undefined) result.createEl("strong", {text:$(same ? "ui.resolve.equal" : "ui.resolve.different")});
    } catch {
        result.setText($("ui.resolve.unknown"));
    } finally {
        window.clearTimeout(timer);
    }
}

function openSolutions(plugin: RecoveryPlugin, log: SyncLog, title: string) {
    const manager = SyncLogManager.getInstance();
    const {vault, api, apiToken} = plugin.settings;
    const current = () => manager.canRecover(log) && plugin.settings.api === api &&
        plugin.settings.vault === vault && plugin.settings.apiToken === apiToken;
    const path = log.path;
    const modal = new Modal(plugin.app);
    modal.setTitle($("ui.resolve.choose"));
    const root = modal.contentEl;
    root.addClass("fns-solutions");
    root.createEl("strong", {text:title});
    if (path) root.createEl("code", {text:path});
    if (folderFailure(log)) {
        if (log.code === 449) root.createDiv({text:$("ui.recovery.folderDeleteHelp")});
        else if (log.code === 450) root.createDiv({text:$("ui.recovery.folderListHelp")});
        else if (log.code === undefined) root.createDiv({text:$("ui.recovery.folderAccessHelp")});
        root.createDiv({text:$("ui.recovery.inventoryScope")});
    } else if (failedRound(log)) root.createDiv({text:$("ui.resolve.checkService")});
    if (localDeleteFailure(log)) root.createDiv({text:$("ui.resolve.permissions")});

    async function execute(action: Solution) {
        if (!current() || !recoveryChoices(log, plugin).includes(action)) {
            modal.close();
            return showSyncNotice($("ui.resolve.changed"));
        }
        if (action === "inspect" && path) return inspectAttachment(plugin, path, current);
        modal.close();
        if (action === "probe") return testConnection(plugin);
        if (action === "settings") return plugin.activateSettings();
        if (action === "recycle") return plugin.activateRecycleBinView();
        if (action === "conflict" && path) return plugin.menuManager.openConflictResolverForPath(path);
        if (action === "history" && path) return new NoteHistoryModal(plugin.app, plugin, path).open();
        if (action === "deleteLocal" && path) {
            const valid = () => current() && recoveryChoices(log, plugin).includes("deleteLocal");
            const trash = await plugin.prepareVariantTrash?.(path, current);
            if (!trash || !valid()) return showSyncNotice($("ui.resolve.changed"));
            const label = $("ui.resolve.deleteLocal");
            new ConfirmModal(plugin.app, label, path + "\n\n" + $("ui.resolve.deleteLocalHint"), () => {
                if (!valid()) return showSyncNotice($("ui.resolve.changed"));
                void trash().then(() => {
                    if (current()) manager.resolveFailuresMatching((target, row) =>
                        target === path && row.id === log.id && row.action === log.action, vault);
                }).catch(() => showSyncNotice($("ui.status.failed")));
            }, label).open();
            return;
        }
        if (action === "retryDelete" && path) {
            return plugin.reviewLocalAttachmentDeletion?.(path, () => {
                if (current()) manager.resolveFailuresMatching((target, row) => target === path &&
                    row.id === log.id && localDeleteFailure(row), vault);
            });
        }
        if ((action === "pullFile" || action === "pushFile") && path) {
            return plugin.openMirrorReview?.(action === "pullFile" ? "pull" : "push", path);
        }
        if ((action === "pullVault" || action === "pushVault") && (!path || folderFailure(log))) {
            return plugin.openMirrorReview?.(action === "pullVault" ? "pull" : "push");
        }
        if (action !== "sync" && action !== "full" && action !== "deep") return;
        const [,name,reason] = labels[action];
        new ConfirmModal(plugin.app, $(name), vault + "\n\n" + $(reason), () => {
            if (!current() || !recoveryChoices(log, plugin).includes(action)) return showSyncNotice($("ui.resolve.changed"));
            if (plugin.isSyncing || plugin.syncState.activeSyncContext) return showSyncNotice($("ui.retry.sync_in_progress"));
            const run = {sync:startupSync, full:startupFullSync, deep:startupDeepSync}[action];
            if (action !== "sync" || !path) return void run(plugin);
            // A skipped transfer may already be in sync. Verify before starting another scan.
            void verifyOpenIssues(plugin, log).catch(() => false).then(resolved => {
                if (resolved) return showSyncNotice($("ui.log.resolved"));
                if (!current() || !recoveryChoices(log, plugin).includes(action)) return showSyncNotice($("ui.resolve.changed"));
                if (plugin.isSyncing || plugin.syncState.activeSyncContext) return showSyncNotice($("ui.retry.sync_in_progress"));
                void run(plugin);
            });
        }, $(name)).open();
    }

    for (const action of recoveryChoices(log, plugin)) {
        const [icon, name, reason] = labels[action];
        const btn = root.createEl("button", {type:"button", cls:"fns-solution"});
        if (action === "retryDelete" || action === "deleteLocal") btn.addClass("is-destructive");
        setIcon(btn.createSpan(), icon);
        const copy = btn.createSpan();
        copy.createEl("strong", {text:$(name)});
        copy.createEl("small", {text:$(reason)});
        btn.onclick = () => { void execute(action).catch(() => showSyncNotice($("ui.status.failed"))); };
    }
    modal.open();
}

export function RecoveryButton({log, plugin, title}: {log: SyncLog; plugin: RecoveryPlugin; title: string}) {
    const available = () => SyncLogManager.getInstance().canRecover(log) && recoveryChoices(log, plugin).length > 0;
    if (!available()) return null;
    const label = $("ui.resolve.action");
    return <button type="button" className="fns-log-retry-btn" aria-label={label + " · " + (log.path || title)}
        onClick={event => {
            event.stopPropagation();
            if (available()) openSolutions(plugin, log, title);
        }}>
        <LucideIcon icon="wrench" size={12} />{label}
    </button>;
}
