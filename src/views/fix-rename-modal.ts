import { Modal, TFile, setIcon } from "obsidian";

import { $ } from "../i18n/lang";
import {
    PORTABLE_INVALID_FILENAME_CHARS,
    findPortableInvalidFileNameChars,
    getDirName,
    sanitizePortableFileName,
    showSyncNotice,
} from "../lib/utils/helpers";
import type FastSync from "../main";

type RenameCategory = "note" | "attachment";

/**
 * 修正并重命名弹窗：自动去除跨平台非法字符，并支持本地/远端重命名
 * Fix & rename modal: auto-strips portable forbidden characters and renames local or remote files
 */
export class FixRenameModal extends Modal {
    private submitting = false;

    constructor(
        private plugin: FastSync,
        private filePath: string,
        private category: RenameCategory
    ) {
        super(plugin.app);
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        titleEl.setText($("ui.log.rename_modal_title"));
        this.modalEl.addClass("fns-fix-rename-modal");

        const baseName = this.filePath.split("/").pop() || this.filePath;
        const cleanedName = sanitizePortableFileName(baseName) || $("ui.log.rename_fallback_name");
        const stripped = cleanedName !== baseName;

        const pathEl = contentEl.createDiv({ cls: "fns-fix-rename-path" });
        pathEl.createDiv({ cls: "fns-fix-rename-path-label", text: $("ui.log.rename_original_path") });
        pathEl.createDiv({ cls: "fns-fix-rename-path-value", text: this.filePath });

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
            const folder = getDirName(this.filePath);
            const newPath = folder ? `${folder}/${name}` : name;
            if (newPath === this.filePath) {
                setError($("ui.log.rename_error_same"));
                input.focus();
                return;
            }
            if (this.app.vault.getAbstractFileByPath(newPath)) {
                setError($("ui.log.rename_error_exists"));
                input.focus();
                return;
            }

            this.submitting = true;
            cancelBtn.disabled = true;
            confirmBtn.disabled = true;
            setError("");
            try {
                const localFile = this.app.vault.getFileByPath(this.filePath);
                if (localFile instanceof TFile) {
                    await this.app.fileManager.renameFile(localFile, newPath);
                } else {
                    const errorMessage = await this.plugin.api.renameRemote(this.category, this.filePath, newPath);
                    if (errorMessage) {
                        const message = $("ui.log.rename_failed", { message: errorMessage });
                        setError(message);
                        showSyncNotice(message);
                        return;
                    }
                }
                showSyncNotice($("ui.log.rename_success"));
                this.close();
            } catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                const message = $("ui.log.rename_failed", { message: reason });
                setError(message);
                showSyncNotice(message);
            } finally {
                this.submitting = false;
                cancelBtn.disabled = false;
                confirmBtn.disabled = false;
            }
        };

        input.addEventListener("input", () => {
            const invalidChars = findPortableInvalidFileNameChars(input.value);
            setError(invalidChars.length > 0
                ? $("ui.log.rename_error_invalid", { chars: invalidChars.join(" ") })
                : "");
        });
        input.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" || event.isComposing) return;
            event.preventDefault();
            void submit();
        });
        cancelBtn.addEventListener("click", () => this.close());
        confirmBtn.addEventListener("click", () => { void submit(); });

        window.setTimeout(() => {
            input.focus();
            input.select();
        }, 0);
    }

    onClose() {
        this.contentEl.empty();
    }
}
