import { App, Modal, setIcon, ButtonComponent } from "obsidian";

import { $ } from "../i18n/lang";


export interface SsoImportData {
    pushApi: string;
    pushApiToken?: string;
    pushVault?: string;
}

/**
 * Structured confirmation modal for SSO config import via obsidian:// protocol.
 * SSO 配置导入确认弹窗，用于处理通过 obsidian:// 协议触发的配置导入。
 */
export class SsoImportModal extends Modal {
    private data: SsoImportData;
    private onConfirm: () => void;
    private isHighRisk: boolean;
    private isTokenVisible: boolean = false;

    /**
     * Creates a new SsoImportModal instance.
     * 创建新的 SsoImportModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param data Parsed SSO configuration payload / 解析后的 SSO 配置数据
     * @param onConfirm Callback invoked when the user confirms import / 用户确认导入时触发的回调
     * @param isHighRisk True for red warning UI (untrusted server), false for neutral/info UI / 为 true 时显示高危警告样式（不可信服务器），为 false 时显示常规提示样式
     */
    constructor(app: App, data: SsoImportData, onConfirm: () => void, isHighRisk = true) {
        super(app);
        this.data = data;
        this.onConfirm = onConfirm;
        this.isHighRisk = isHighRisk;
    }

    /**
     * Renders the confirmation modal when opened.
     * 弹窗打开时渲染确认界面。
     */
    onOpen() {
        this.render();
    }

    /**
     * Builds the SSO import confirmation UI, risk warning, and keyboard bindings.
     * 构建 SSO 导入确认界面、风险提示及键盘快捷键绑定。
     */
    private render() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.addClass("fns-sso-modal");

        // ── Top Title Group ──────────────────────────────────────────
        // ── 顶部标题区 ───────────────────────────────────────────────
        this.titleEl.empty();
        const headerContainer = this.titleEl.createDiv("fns-share-header-group");
        const titleIcon = headerContainer.createSpan("fns-share-title-icon");
        setIcon(titleIcon, this.isHighRisk ? "shield-alert" : "shield-check");
        if (this.isHighRisk) {
            titleIcon.addClass("fns-sso-title-icon--warning");
        } else {
            titleIcon.addClass("fns-sso-title-icon--safe");
        }
        headerContainer.createSpan({
            text: this.isHighRisk
                ? ($("ui.sso.banner_title_warning") || "远端服务同步配置导入")
                : ($("ui.sso.banner_title_safe") || "远端服务同步配置导入")
        });

        // ── Container ───────────────────────────────────────────────
        // ── 主容器 ──────────────────────────────────────────────────
        const container = contentEl.createDiv("fns-share-container");

        // ── Subtitle / Badge ────────────────────────────────────────
        // ── 副标题与提示徽标 ────────────────────────────────────────
        const subtitleBadge = container.createDiv("fns-file-badge");
        const badgeIcon = subtitleBadge.createSpan("fns-file-icon");
        setIcon(badgeIcon, this.isHighRisk ? "alert-triangle" : "info");
        subtitleBadge.createSpan({
            text: this.isHighRisk
                ? ($("ui.sso.banner_subtitle_warning") || "检测到一个外部链接正尝试为您配置一个未知的同步服务器")
                : ($("ui.sso.banner_subtitle_safe") || "点击确认后将导入以下同步服务器配置")
        });
        if (this.isHighRisk) {
            subtitleBadge.addClass("fns-sso-badge--warning");
        }

        // ── Main Card ───────────────────────────────────────────────
        // ── 主卡片 ──────────────────────────────────────────────────
        const mainCard = container.createDiv("fns-share-card");

        const table = mainCard.createEl("table", { cls: "fns-sso-table" });
        const tbody = table.createEl("tbody");

        // 1. API Url Section
        // 1. API 地址区域
        const apiRow = tbody.createEl("tr");
        const apiLabelTd = apiRow.createEl("td", { cls: "fns-sso-table-label" });
        const apiLabelWrapper = apiLabelTd.createDiv("fns-sso-label-wrapper");
        setIcon(apiLabelWrapper.createSpan("fns-header-icon"), "globe");
        apiLabelWrapper.createSpan({ text: $("setting.remote.api_url") || "远端服务地址" });

        const apiValueTd = apiRow.createEl("td", { cls: "fns-sso-table-value" });
        apiValueTd.createSpan({ text: this.data.pushApi, cls: "fns-sso-static-text" });

        // 2. Vault Name Section
        // 2. 笔记库名称区域
        const vaultRow = tbody.createEl("tr");
        const vaultLabelTd = vaultRow.createEl("td", { cls: "fns-sso-table-label" });
        const vaultLabelWrapper = vaultLabelTd.createDiv("fns-sso-label-wrapper");
        setIcon(vaultLabelWrapper.createSpan("fns-header-icon"), "folder");
        vaultLabelWrapper.createSpan({ text: $("setting.remote.vault_name") || "远端笔记库名" });

        const vaultValueTd = vaultRow.createEl("td", { cls: "fns-sso-table-value" });
        vaultValueTd.createSpan({ 
            text: this.data.pushVault || ($("ui.sso.default_vault") || "默认（当前 Vault）"), 
            cls: "fns-sso-static-text" 
        });

        // 3. API Token Section
        // 3. API 令牌区域
        const tokenRow = tbody.createEl("tr");
        const tokenLabelTd = tokenRow.createEl("td", { cls: "fns-sso-table-label" });
        const tokenLabelWrapper = tokenLabelTd.createDiv("fns-sso-label-wrapper");
        setIcon(tokenLabelWrapper.createSpan("fns-header-icon"), "key");
        tokenLabelWrapper.createSpan({ text: $("setting.remote.api_token") || "远端授权令牌" });

        const tokenValueTd = tokenRow.createEl("td", { cls: "fns-sso-table-value" });
        const tokenContainer = tokenValueTd.createDiv({ cls: "fns-sso-token-container" });
        const tokenValue = this.data.pushApiToken || "";
        const isMasked = !this.isTokenVisible;
        
        let tokenDisplayText = ($("ui.sso.no_token") || "（未提供）");
        if (tokenValue) {
            tokenDisplayText = isMasked ? "••••••••••••••••" : tokenValue;
        }

        const tokenSpan = tokenContainer.createSpan({ 
            text: tokenDisplayText, 
            cls: "fns-sso-static-text" 
        });
        if (isMasked && tokenValue) {
            tokenSpan.addClass("fns-sso-token-masked");
        }

        if (tokenValue) {
            const eyeWrapper = tokenContainer.createSpan({ cls: "fns-sso-eye-wrapper" });
            const eyeBtn = new ButtonComponent(eyeWrapper)
                .setIcon(this.isTokenVisible ? "eye-off" : "eye");
            eyeBtn.buttonEl.addClass("fns-input-action-btn", "fns-sso-eye-btn");
            eyeBtn.onClick(() => {
                this.isTokenVisible = !this.isTokenVisible;
                this.render();
            });
        }

        // ── Risk Warning (High Risk Only) ───────────────────────────
        // ── 风险提示（仅高危场景） ──────────────────────────────────
        if (this.isHighRisk) {
            const risk = container.createDiv("fns-sso-risk");

            const riskIcon = risk.createDiv("fns-sso-risk-icon");
            setIcon(riskIcon, "triangle-alert");

            const riskText = risk.createDiv("fns-sso-risk-text");
            riskText.createEl("strong", { text: $("ui.sso.risk_title") || "安全提示：" });
            riskText.appendText(
                $("ui.sso.risk_desc") ||
                " 导入非信任服务器将导致您的所有笔记在自动同步时发送至该服务器。请仅在您完全信任来源时确认。"
            );
        }

        // ── Action Buttons ──────────────────────────────────────────
        // ── 操作按钮 ────────────────────────────────────────────────
        const actions = container.createDiv("fns-sso-actions");

        const cancelBtn = new ButtonComponent(actions)
            .setButtonText($("ui.button.cancel") || "取消")
            .onClick(() => this.close());
        cancelBtn.buttonEl.addClass("fns-sso-btn", "fns-sso-btn-cancel");

        const confirmBtn = new ButtonComponent(actions)
            .setButtonText($("ui.button.confirm") || "确认")
            .onClick(() => {
                this.close();
                this.onConfirm();
            });
        confirmBtn.buttonEl.addClass("fns-sso-btn");
        if (this.isHighRisk) {
            confirmBtn.buttonEl.addClass("fns-sso-btn-confirm--warning");
        } else {
            confirmBtn.buttonEl.addClass("fns-sso-btn-confirm--safe");
        }

        // Esc closes; high-risk ignores Enter to prevent accidents
        // Esc 关闭；高危不绑 Enter（防误按）
        this.scope.register([], "Escape", () => this.close());
        if (!this.isHighRisk) {
            this.scope.register([], "Enter", (evt) => {
                evt.preventDefault();
                this.close();
                this.onConfirm();
            });
        }
    }

    /**
     * Clears modal content on close.
     * 弹窗关闭时清空内容。
     */
    onClose() {
        this.contentEl.empty();
    }
}
