import { Modal, TFile, normalizePath, setIcon } from "obsidian";

import { $ } from "../i18n/lang";
import {
    PORTABLE_INVALID_FILENAME_CHARS,
    findPortableInvalidFileNameChars,
    getDirName,
    getPathBaseName,
    isPortableFileNameValid,
    sanitizePortableFileName,
    showSyncNotice,
} from "../lib/utils/helpers";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type FastSync from "../main";

type RenameCategory = "note" | "attachment";
export type RenameMode = "fix" | "rename";

/**
 * 重命名弹窗：支持「修正并重命名」（清理跨平台非法字符）与普通「重命名」，
 * 本地存在文件时走 Obsidian fileManager.renameFile，仅远端存在时调用远端重命名 API。
 * Rename modal supporting "Fix & rename" (strips portable-forbidden characters) and a
 * plain "Rename" mode. Local files go through Obsidian fileManager.renameFile; remote-only
 * files use the remote rename API.
 */
export class FixRenameModal extends Modal {
    private submitting = false;
    private focusTimer: number | null = null;
    private focusWin: Window | null = null;

    constructor(
        private plugin: FastSync,
        private filePath: string,
        private category: RenameCategory,
        private mode: RenameMode = "fix"
    ) {
        super(plugin.app);
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        const isFixMode = this.mode === "fix";
        titleEl.setText($(isFixMode ? "ui.log.rename_modal_title" : "ui.log.rename_modal_title_normal"));
        this.modalEl.addClass("fns-fix-rename-modal");

        const baseName = getPathBaseName(this.filePath) || this.filePath;
        const cleanedName = isFixMode
            ? (sanitizePortableFileName(baseName) || $("ui.log.rename_fallback_name"))
            : baseName;
        const stripped = isFixMode && cleanedName !== baseName;

        const pathEl = contentEl.createDiv({ cls: "fns-fix-rename-path" });
        pathEl.createDiv({ cls: "fns-fix-rename-path-label", text: $("ui.log.rename_original_path") });
        pathEl.createDiv({ cls: "fns-fix-rename-path-value", text: this.filePath });

        if (isFixMode) {
            const noticeEl = contentEl.createDiv({ cls: "fns-fix-rename-notice" });
            const noticeIcon = noticeEl.createSpan({ cls: "fns-fix-rename-notice-icon", attr: { "aria-hidden": "true" } });
            setIcon(noticeIcon, "info");
            const noticeText = noticeEl.createDiv({ cls: "fns-fix-rename-notice-text" });
            if (stripped) {
                noticeText.createDiv({ cls: "fns-fix-rename-stripped", text: $("ui.log.rename_illegal_stripped") });
            }
            noticeText.createDiv({
                text: $("ui.log.rename_forbidden_chars", {
                    chars: PORTABLE_INVALID_FILENAME_CHARS.split("").join(" "),
                }),
            });
        }

        const fieldEl = contentEl.createDiv({ cls: "fns-fix-rename-field" });
        const inputId = `fns-fix-rename-input-${Date.now()}`;
        fieldEl.createEl("label", {
            cls: "fns-fix-rename-label",
            text: $("ui.log.rename_new_name"),
            attr: { for: inputId },
        });
        const input = fieldEl.createEl("input", {
            cls: "fns-fix-rename-input",
            attr: {
                id: inputId,
                type: "text",
                value: cleanedName,
                autocomplete: "off",
                spellcheck: "false",
            },
        });

        const errorEl = contentEl.createDiv({
            cls: "fns-fix-rename-error",
            attr: { role: "alert" },
        });

        const setError = (message: string) => {
            errorEl.setText(message);
            input.toggleClass("is-invalid", message.length > 0);
        };

        const actionsEl = contentEl.createDiv({ cls: "fns-fix-rename-actions" });
        const cancelBtn = actionsEl.createEl("button", {
            text: $("ui.button.cancel"),
            attr: { type: "button" },
        });
        const confirmBtn = actionsEl.createEl("button", {
            cls: "mod-cta",
            text: $("ui.log.rename_confirm"),
            attr: { type: "button" },
        });

        const submit = async () => {
            if (this.submitting) return;
            const name = input.value.trim();
            if (!name) {
                setError($("ui.log.rename_error_empty"));
                input.focus();
                return;
            }
            const invalidChars = findPortableInvalidFileNameChars(name);
            if (invalidChars.length > 0) {
                setError($("ui.log.rename_error_invalid", { chars: invalidChars.join(" ") }));
                input.focus();
                return;
            }
            if (/[. ]$/.test(name)) {
                setError($("ui.log.rename_error_trailing"));
                input.focus();
                return;
            }
            if (!isPortableFileNameValid(name)) {
                setError($("ui.log.rename_error_reserved"));
                input.focus();
                return;
            }
            const folder = getDirName(this.filePath);
            const newPath = normalizePath(folder ? `${folder}/${name}` : name);
            if (newPath === this.filePath) {
                setError($("ui.log.rename_error_same"));
                input.focus();
                return;
            }
            const localFile = this.app.vault.getFileByPath(this.filePath);
            const existing = this.app.vault.getAbstractFileByPath(newPath);
            // 仅大小写不同的重命名在大小写不敏感文件系统上可能命中同一个 TFile，不能误判为“目标已存在”
            // A case-only rename may resolve to the same TFile on case-insensitive file systems
            if (existing && existing !== localFile) {
                setError($("ui.log.rename_error_exists"));
                input.focus();
                return;
            }

            this.submitting = true;
            cancelBtn.disabled = true;
            confirmBtn.disabled = true;
            setError("");
            try {
                if (localFile instanceof TFile) {
                    await this.app.fileManager.renameFile(localFile, newPath);
                } else {
                    if (this.plugin.settings.readonlySyncEnabled) throw new Error($("ui.log.rename_error_readonly"));
                    const errorMessage = await this.plugin.api.renameRemote(this.category, this.filePath, newPath);
                    if (errorMessage) {
                        const message = $("ui.log.rename_failed", { message: errorMessage });
                        setError(message);
                        showSyncNotice(message, 2500);
                        return;
                    }
                }
                // 同步刷新日志中指向旧路径的记录（本地与远端重命名都需要）
                // Refresh log rows that still reference the old path (needed for both local and remote renames)
                SyncLogManager.getInstance().replaceLogPath(this.filePath, newPath);
                showSyncNotice($("ui.log.rename_success"), 2500);
                this.close();
            } catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                const message = $("ui.log.rename_failed", { message: reason });
                setError(message);
                showSyncNotice(message, 2500);
            } finally {
                this.submitting = false;
                cancelBtn.disabled = false;
                confirmBtn.disabled = false;
            }
        };

        input.addEventListener("input", () => {
            const value = input.value;
            const trimmed = value.trim();
            const invalidChars = findPortableInvalidFileNameChars(value);
            if (invalidChars.length > 0) {
                setError($("ui.log.rename_error_invalid", { chars: invalidChars.join(" ") }));
            } else if (trimmed && !/[. ]$/.test(trimmed) && !isPortableFileNameValid(trimmed)) {
                setError($("ui.log.rename_error_reserved"));
            } else {
                setError("");
            }
        });
        input.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" || event.isComposing) return;
            event.preventDefault();
            void submit();
        });
        cancelBtn.addEventListener("click", () => this.close());
        confirmBtn.addEventListener("click", () => { void submit(); });

        // 使用弹窗所在窗口的定时器并在 onClose 清理，避免关闭后仍对已卸载输入框聚焦
        // Use the modal's own window timer and clear it on close so a closed modal never focuses a detached input
        const win = this.contentEl.win;
        this.focusWin = win;
        this.focusTimer = win.setTimeout(() => {
            this.focusTimer = null;
            if (!input.isConnected) return;
            input.focus();
            input.select();
        }, 0);
    }

    onClose() {
        if (this.focusTimer !== null) {
            const win = this.focusWin ?? this.contentEl.win;
            win.clearTimeout(this.focusTimer);
            this.focusTimer = null;
        }
        this.focusWin = null;
        this.contentEl.empty();
    }
}
