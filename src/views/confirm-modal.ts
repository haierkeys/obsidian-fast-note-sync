import { App, Modal, Setting } from "obsidian";

import { $ } from "../i18n/lang";


/**
 * Optional presentation and interaction overrides for ConfirmModal.
 * ConfirmModal 的可选展示与交互配置。
 */
export interface ConfirmModalOptions {
    /**
     * Render the body message inside a bounded, scrollable neutral preview container.
     * 在限高、可滚动的中性预览容器中渲染正文内容。
     */
    scrollablePreview?: boolean;
    /**
     * Disable confirming the dialog via the Enter key.
     * 禁用通过回车键直接确认弹窗。
     */
    disableEnterConfirm?: boolean;
}

/**
 * Generic confirmation modal dialog supporting warning styling and Enter/Escape shortcuts.
 * 通用确认弹窗，支持警告样式及 Enter/Escape 快捷键。
 */
export class ConfirmModal extends Modal {
    private titleText: string;
    private message: string;
    private onConfirm: () => void;
    private confirmLabel: string;
    private cancelLabel: string;

    private isWarning: boolean;
    private onCancel?: () => void;
    private scrollablePreview: boolean;
    private disableEnterConfirm: boolean;
    private decided: boolean = false;

    /**
     * Creates a new ConfirmModal instance.
     * 创建新的 ConfirmModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param title Modal title text / 弹窗标题文本
     * @param message Modal body message / 弹窗正文消息
     * @param onConfirm Callback invoked on confirmation / 点击确认时调用的回调
     * @param confirmLabel Optional confirm button label / 可选的确认按钮文案
     * @param cancelLabel Optional cancel button label / 可选的取消按钮文案
     * @param isWarning Whether to style confirm button as destructive / 是否将确认按钮样式设为危险警告
     * @param onCancel Optional callback invoked on cancel or dismiss / 取消或关闭时调用的可选回调
     * @param options Optional display/interaction overrides / 可选的展示与交互配置
     */
    constructor(
        app: App,
        title: string,
        message: string,
        onConfirm: () => void,
        confirmLabel?: string,
        cancelLabel?: string,
        isWarning: boolean = true,
        onCancel?: () => void,
        options?: ConfirmModalOptions
    ) {
        super(app);
        this.titleText = title;
        this.message = message;
        this.onConfirm = onConfirm;
        this.confirmLabel = confirmLabel || $("ui.button.confirm") || "Confirm";
        this.cancelLabel = cancelLabel || $("ui.button.cancel") || "Cancel";
        this.isWarning = isWarning;
        this.onCancel = onCancel;
        this.scrollablePreview = options?.scrollablePreview ?? false;
        this.disableEnterConfirm = options?.disableEnterConfirm ?? false;
    }

    /**
     * Renders the confirmation dialog UI and binds keyboard shortcuts.
     * 渲染确认弹窗界面并绑定键盘快捷键。
     */
    onOpen() {
        const { contentEl, titleEl } = this;
        titleEl.setText(this.titleText);

        const messageClass = this.scrollablePreview
            ? "fns-modal-preview-message fns-modal-pre-wrap"
            : (this.isWarning ? "fns-modal-warning-message" : "fns-modal-info-message") + " fns-modal-pre-wrap";
        const messageEl = contentEl.createDiv({
            cls: messageClass
        });
        messageEl.setText(this.message);

        new Setting(contentEl)
            .addButton((btn) => {
                btn.setButtonText(this.confirmLabel)
                if (this.isWarning) {
                    const destBtn = btn as unknown as { setDestructive(): void };
                    if (typeof destBtn.setDestructive === "function") {
                        destBtn.setDestructive();
                    } else {
                        const legacyBtn = btn as unknown as { setWarning(): void };
                        legacyBtn.setWarning();
                    }
                } else {
                    btn.setCta();
                }
                btn.onClick(() => {
                    this.decided = true;
                    this.close();
                    this.onConfirm();
                });
            })
            .addButton((btn) =>
                btn.setButtonText(this.cancelLabel).onClick(() => {
                    this.decided = true;
                    this.close();
                    this.onCancel?.();
                })
            );

        if (!this.disableEnterConfirm) {
            // Bind Enter key to confirm
            // 绑定键盘回车键确认
            this.scope.register([], "Enter", (evt) => {
                evt.preventDefault();
                this.decided = true;
                this.close();
                this.onConfirm();
            });
        }
    }

    /**
     * Clears modal content and invokes onCancel if dismissed without choosing a button.
     * 清空弹窗内容；若未通过确认/取消按钮关闭，则触发隐式取消回调。
     */
    onClose() {
        const { contentEl } = this;
        contentEl.empty();
        // Dismissed via Escape or backdrop click without hitting either button counts as an implicit cancel
        // 通过 Escape/点击遮罩关闭且未走确认/取消按钮时，视为隐式取消
        if (!this.decided) {
            this.decided = true;
            this.onCancel?.();
        }
    }
}
