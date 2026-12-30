import { Notice, type Modal } from "obsidian";
import { createProgressRing } from "../lib/ui/progress_ring";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import type { UpgradeProgressCallback } from "../lib/utils/upgrade_download";

export type UpgradeProgress = NonNullable<Parameters<UpgradeProgressCallback>[1]> & { id?: string };

export function describeProgress({ downloaded, total }: UpgradeProgress): string {
    const format = (bytes: number) => bytes < 1024 ? bytes + " B"
        : bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KiB" : (bytes / 1048576).toFixed(2) + " MiB";
    if (!total) return downloaded ? format(downloaded) : "";
    const percent = Math.min(100, Math.floor(downloaded / total * 100));
    return percent + "% · " + format(downloaded) + " / " + format(total);
}

// Only the presentation changes. The same task, abort signal and panel survive minimization.
// 最小化仅切换展示方式，保留原任务、取消信号和弹窗内容。
export class UpgradePresentation {
    private notice?: Notice;
    private cleanupNotice?: () => void;
    private content?: DocumentFragment;
    private renderNotice?: () => void;
    private cancel?: () => void;
    private progress?: UpgradeProgress;
    private status = "";
    private stopping = false;

    constructor(private modal: Modal, readonly kind: "plugin" | "server") {}

    get minimized(): boolean { return !!this.notice; }

    static restoreExisting(views: Set<UpgradePresentation>, kind: UpgradePresentation["kind"]): boolean {
        for (const view of views) {
            if (view.kind === kind && view.minimized) {
                view.restore();
                return true;
            }
        }
        return false;
    }

    update(status: string, progress: UpgradeProgress | undefined, cancel: () => void, stopping = false): void {
        this.status = status;
        this.progress = progress;
        this.cancel = cancel;
        this.stopping = stopping;
        this.renderNotice?.();
    }

    minimize(): void {
        if (this.notice) return;
        const fragment = createFragment();
        const root = fragment.createDiv("fns-upgrade-notice");
        const icon = root.createDiv("fast-note-sync-status-bar-progress is-syncing");
        const ring = createProgressRing(icon);
        const meter = icon.createEl("progress", { cls: "fns-upgrade-sr" });
        const body = root.createDiv("fns-upgrade-notice-body");
        const title = this.kind === "plugin" ? $("ui.version.plugin") : $("ui.version.server");
        body.createEl("strong", { text: title });
        const label = body.createDiv({ attr: { role: "status" } });
        const amount = body.createDiv("fns-upgrade-amount");
        const actions = body.createDiv("fns-upgrade-buttons");
        const restore = actions.createEl("button", { text: $("ui.version.restore") });
        const cancel = actions.createEl("button", { text: $("ui.button.cancel") });
        actions.addEventListener("click", e => {
            e.stopPropagation();
        });
        restore.addEventListener("click", e => {
            e.stopPropagation();
            this.restore();
        });
        cancel.addEventListener("click", e => {
            e.stopPropagation();
            if (this.stopping || !this.progress?.cancellable) return;
            cancel.disabled = true;
            this.cancel?.();
        });
        this.renderNotice = () => {
            const p = this.progress;
            const text = p ? describeProgress(p) : "";
            const status = this.stopping ? $("ui.version.cancelling") : this.status;
            if (label.textContent !== status) label.setText(status);
            amount.setText(text);
            meter.setAttribute("aria-label", title + " · " + status);
            if (text) meter.setAttribute("aria-valuetext", text);
            else meter.removeAttribute("aria-valuetext");
            ring.toggleClass("is-indeterminate", !p?.total);
            if (p?.total) {
                meter.max = p.total;
                meter.value = Math.min(p.downloaded, p.total);
            } else meter.removeAttribute("value");
            ring.setCssProps({ "--fns-ring-value": p?.total ? String(Math.min(100, p.downloaded / p.total * 100)) : "28" });
            cancel.hidden = !p?.cancellable;
            cancel.disabled = this.stopping;
        };
        this.renderNotice();
        this.notice = new Notice(fragment, 0);
        const containerEl = this.notice.containerEl;
        const onContainerClick = (e: MouseEvent) => {
            const path = typeof e.composedPath === "function" ? e.composedPath() : [];
            const target = e.target as Node | null;
            if (path.includes(actions) || (target && actions.contains(target))) return;
            e.stopPropagation();
            this.restore();
        };
        containerEl?.addEventListener("click", onContainerClick, true);
        this.cleanupNotice = () => containerEl?.removeEventListener("click", onContainerClick, true);
        this.content = createFragment();
        this.content.append(...Array.from(this.modal.contentEl.childNodes));
        this.modal.close();
    }

    restore(): void {
        if (!this.notice) return;
        this.clearNotice();
        this.modal.open();
    }

    resume(): boolean {
        if (!this.content) return false;
        this.modal.contentEl.appendChild(this.content);
        this.content = undefined;
        return true;
    }

    private clearNotice(): void {
        this.cleanupNotice?.();
        this.cleanupNotice = undefined;
        this.notice?.messageEl.empty();
        this.notice?.hide();
        this.notice = undefined;
        this.renderNotice = undefined;
    }

    finish(message: string): void {
        if (!this.minimized) return;
        this.dispose();
        if (message) showSyncNotice(message, 4000);
    }

    dispose(): void {
        if (this.minimized) {
            this.clearNotice();
            this.content = undefined;
            this.modal.onClose();
        } else this.modal.close();
    }
}
