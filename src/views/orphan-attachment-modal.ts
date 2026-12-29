import { App, Modal, TFile } from "obsidian";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import {
    formatOrphanAttachmentList,
    scanOrphanAttachments,
    type OrphanCandidate,
    type OrphanScanResult,
    type OrphanVaultFile,
} from "../lib/utils/orphan_attachments";
import { formatFileSize, showSyncNotice } from "../lib/utils/helpers";

/**
 * 复制孤立附件候选清单（纯路径、一行一个），不执行任何文件操作。
 * Copy candidate paths only; never touches vault files.
 */
export async function copyOrphanAttachmentList(candidates: readonly OrphanCandidate[]): Promise<boolean> {
    const text = formatOrphanAttachmentList(candidates);
    if (!text) return false;
    try {
        if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        return false;
    }
}

/**
 * 预览附件并在文件列表中定位。仅打开与定位，不修改文件。
 * Open the attachment preview and reveal it in the file explorer.
 */
export async function revealVaultAttachment(app: App, path: string): Promise<"ok" | "missing" | "failed"> {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return "missing";
    try {
        const leaf = app.workspace.getLeaf(false);
        await leaf.openFile(file);
    } catch {
        return "failed";
    }
    try {
        const leaves = app.workspace.getLeavesOfType("file-explorer");
        const target = leaves[0];
        if (target) {
            const view = target.view as unknown as { revealInFolder?: (file: TFile) => void };
            if (typeof view?.revealInFolder === "function") view.revealInFolder(file);
            void app.workspace.revealLeaf(target);
        }
    } catch {
        // 定位失败不影响已打开的预览 / Preview stays open if locating fails
    }
    return "ok";
}

export class OrphanAttachmentModal extends Modal {
    private closed = false;
    private scanToken = 0;
    private result: OrphanScanResult | null = null;

    constructor(app: App, private plugin: FastSync) {
        super(app);
    }

    onOpen(): void {
        this.modalEl.addClass("fns-orphan-modal");
        this.titleEl.setText($("ui.orphans.title"));
        void this.scan();
    }

    onClose(): void {
        this.closed = true;
        this.scanToken++;
        this.contentEl.empty();
    }

    private renderMessage(text: string): void {
        this.contentEl.empty();
        this.contentEl.createEl("p", { text });
    }

    private async scan(): Promise<void> {
        const token = ++this.scanToken;
        this.result = null;
        this.renderMessage($("ui.orphans.scanning"));
        try {
            const vault = this.plugin.app.vault;
            const files: OrphanVaultFile[] = vault.getFiles().map(file => ({
                path: file.path,
                size: file.stat?.size,
                mtime: file.stat?.mtime,
            }));
            const result = await scanOrphanAttachments(files, async path => {
                const target = vault.getAbstractFileByPath(path);
                if (!(target instanceof TFile)) return null;
                return await vault.cachedRead(target);
            }, {
                ignoredPrefixes: vault.configDir ? [vault.configDir] : [],
                // 大库扫描中关闭弹窗时停止后续文件读取 / Stop further reads when the modal closes mid-scan
                shouldCancel: () => this.closed || token !== this.scanToken,
            });
            if (this.closed || token !== this.scanToken) return;
            this.result = result;
            this.render();
        } catch {
            if (this.closed || token !== this.scanToken) return;
            this.renderMessage($("ui.orphans.unavailable"));
        }
    }

    private render(): void {
        const result = this.result;
        if (!result) return;
        const root = this.contentEl;
        root.empty();

        root.createEl("p", { text: $("ui.orphans.desc") });
        root.createEl("p", {
            text: $("ui.orphans.summary", {
                attachments: result.attachments,
                sources: result.sources,
                referenced: result.referenced,
                candidates: result.candidates.length,
            }),
        });
        this.renderWarnings(root, result);
        root.createEl("p", { text: $("ui.orphans.result_hint") });

        const actions = root.createDiv({ cls: "fns-orphan-actions" });
        const copyBtn = actions.createEl("button", {
            text: $("ui.orphans.copy"),
            attr: { type: "button" },
        });
        copyBtn.disabled = result.candidates.length === 0;
        copyBtn.onclick = () => {
            const count = this.result?.candidates.length ?? 0;
            void copyOrphanAttachmentList(this.result?.candidates ?? []).then(ok => {
                if (!ok) {
                    showSyncNotice($("ui.orphans.copy_failed"));
                    return;
                }
                showSyncNotice($("ui.orphans.copied_full", { count }));
            });
        };
        const rescanBtn = actions.createEl("button", {
            text: $("ui.orphans.rescan"),
            attr: { type: "button" },
        });
        rescanBtn.onclick = () => {
            void this.scan();
        };

        if (result.candidates.length === 0) {
            root.createEl("p", { text: $("ui.orphans.empty") });
            return;
        }

        const filter = root.createEl("input", {
            type: "search",
            cls: "fns-cleanup-search",
            attr: {
                placeholder: $("ui.orphans.filter"),
                "aria-label": $("ui.orphans.filter"),
            },
        });
        const list = root.createDiv({ cls: "fns-cleanup-list" });
        const rows: { row: HTMLElement; path: string }[] = [];
        for (const item of result.candidates) {
            const row = list.createEl("label");
            const info = row.createSpan();
            info.createDiv({ text: item.path });
            const meta = [formatFileSize(item.size), $("ui.orphans.candidate_note")];
            if (item.sameNameCount > 1) {
                meta.push($("ui.orphans.same_name", { count: item.sameNameCount }));
            }
            info.createEl("small", { text: meta.join(" · ") });
            const openBtn = row.createEl("button", {
                text: $("ui.orphans.open"),
                attr: { type: "button" },
            });
            openBtn.onclick = event => {
                event.preventDefault();
                event.stopPropagation();
                void this.locate(item.path);
            };
            rows.push({ row, path: item.path });
        }
        filter.oninput = () => {
            const query = filter.value.trim().toLowerCase();
            for (const entry of rows) {
                entry.row.hidden = query.length > 0 && !entry.path.toLowerCase().includes(query);
            }
        };
    }

    private renderWarnings(root: HTMLElement, result: OrphanScanResult): void {
        const { warnings } = result;
        const items: string[] = [];
        if (warnings.unreadable > 0) {
            items.push($("ui.orphans.warning_unreadable", { count: warnings.unreadable }));
        }
        if (warnings.invalidCanvas > 0) {
            items.push($("ui.orphans.warning_invalid_canvas", { count: warnings.invalidCanvas }));
        }
        if (warnings.oversized > 0) {
            items.push($("ui.orphans.warning_oversized", { count: warnings.oversized }));
        }
        if (warnings.ambiguousReferences > 0) {
            items.push($("ui.orphans.warning_ambiguous", { count: warnings.ambiguousReferences }));
        }
        if (warnings.duplicateNameCandidates > 0) {
            items.push($("ui.orphans.warning_same_name", { count: warnings.duplicateNameCandidates }));
        }
        if (items.length === 0) return;
        const box = root.createDiv({ cls: "fns-orphan-warnings" });
        box.createDiv({ text: $("ui.orphans.warning_title") });
        const list = box.createEl("ul");
        for (const item of items) list.createEl("li", { text: item });
    }

    private async locate(path: string): Promise<void> {
        const outcome = await revealVaultAttachment(this.app, path);
        if (outcome === "missing") showSyncNotice($("ui.orphans.file_missing"));
        else if (outcome === "failed") showSyncNotice($("ui.orphans.open_failed"));
    }
}
