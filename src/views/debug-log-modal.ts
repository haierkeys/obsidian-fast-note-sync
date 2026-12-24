import { App, Modal, Setting } from "obsidian";
import { DebugLogManager } from "../lib/utils/debug_log_manager";
import { $ } from "../i18n/lang";

/**
 * Modal that displays, copies and clears debug logs.
 * 展示、复制和清空调试日志的弹窗。
 */
export class DebugLogModal extends Modal {
    /**
     * Create the debug log modal.
     * 创建调试日志弹窗。
     * @param app Obsidian app instance / Obsidian 应用实例
     */
    constructor(app: App) {
        super(app);
    }

    /**
     * Render the log list and action buttons when the modal opens.
     * 弹窗打开时渲染日志列表和操作按钮。
     */
    onOpen() {
        const { contentEl, titleEl, modalEl } = this;
        modalEl.addClass("fns-debug-log-modal");
        titleEl.setText($("ui.log.debug_title"));

        const container = contentEl.createDiv({ cls: "fns-debug-log-container" });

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
            // 滚动到底部
            container.scrollTop = container.scrollHeight;
        };

        refreshLogs();

        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText($("ui.log.copy_all"))
                .onClick(async () => {
                    const logs = DebugLogManager.getInstance().getRedactedLogs().join("\n");
                    await navigator.clipboard.writeText(logs);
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

    /**
     * Clear modal content when closed.
     * 弹窗关闭时清空内容。
     */
    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}
