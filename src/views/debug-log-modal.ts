import { App, Modal, Setting } from "obsidian";
import { DebugLogManager } from "../lib/utils/debug_log_manager";
import { $ } from "../i18n/lang";

export class DebugLogModal extends Modal {
    private unsubscribe: (() => void) | null = null;

    constructor(app: App, private readonly file?: { path: string; read: () => Promise<string> }) {
        super(app);
    }

    onOpen() {
        const { contentEl, titleEl, modalEl } = this;
        modalEl.addClass("fns-debug-log-modal");
        titleEl.setText($("ui.log.debug_title"));

        const container = contentEl.createDiv({ cls: "fns-debug-log-container" });

        const file = this.file;
        if (file) {
            titleEl.setText($("ui.log.file_setting"));
            const location = contentEl.createEl("small", { text: file.path });
            container.before(location);
            let contents = "";
            const refresh = () => {
                void file.read().then(text => {
                    contents = text;
                    container.setText(text || $("ui.log.empty"));
                    container.scrollTop = container.scrollHeight;
                }).catch(() => {
                    contents = "";
                    container.setText($("ui.log.file_read_error"));
                });
            };
            refresh();
            new Setting(contentEl)
                .addButton(btn => btn.setButtonText($("ui.common.refresh")).onClick(refresh))
                .addButton(btn => btn.setButtonText($("ui.log.copy_all")).onClick(() => {
                    if (contents) void navigator.clipboard.writeText(contents).catch(err => console.error("Copy failed", err));
                }));
            return;
        }

        const refreshLogs = () => {
            container.empty();
            const logs = DebugLogManager.getInstance().getLogs();
            if (logs.length === 0) {
                container.createDiv({ text: $("ui.log.empty"), cls: "fns-setting-no-results" });
                return;
            }
            logs.forEach(log => {
                const isError = log.includes("[ERROR]");
                const item = container.createDiv({ cls: `fns-debug-log-item${isError ? " is-error" : ""}` });
                item.setText(log);
            });
            // Scroll to bottom
            container.scrollTop = container.scrollHeight;
        };

        refreshLogs();
        this.unsubscribe = DebugLogManager.getInstance().subscribe(() => refreshLogs());

        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText($("ui.log.copy_all"))
                .onClick(() => {
                    const logs = DebugLogManager.getInstance().getRedactedLogs().join("\n");
                    void navigator.clipboard.writeText(logs).catch((err) => {
                        console.error("Failed to copy debug logs:", err);
                    });
                })
            )
            .addButton(btn => btn
                .setButtonText($("ui.log.clear"))
                .onClick(() => {
                    DebugLogManager.getInstance().clearLogs();
                    refreshLogs();
                })
            )
            .addButton(btn => btn
                .setButtonText($("ui.button.collapse"))
                .onClick(() => this.close())
            );
    }

    onClose() {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
        const { contentEl } = this;
        contentEl.empty();
    }
}
