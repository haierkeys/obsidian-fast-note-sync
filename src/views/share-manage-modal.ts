import { App, Modal, setIcon, ButtonComponent, setTooltip } from "obsidian";

import { ConfirmModal } from "./confirm-modal";
import { ShareModal } from "./share-modal";
import { showSyncNotice, dumpError } from "../lib/utils/helpers";
import { HttpApiService, ShareListItem } from "../lib/api/http_api_service";
import type FastSync from "../main";
import { $ } from "../i18n/lang";

/**
 * Formats an ISO expiration timestamp into a localized string.
 * A serialized Go zero-value timestamp indicates the share never expires.
 * 将 ISO 过期时间戳格式化为本地化时间字符串。
 * Go 零值时间序列化后的 ISO 字符串表示服务端未设置过期时间（永久有效）。
 * @param iso Optional ISO timestamp string / 可选的 ISO 时间戳字符串
 * @returns Localized expiration string or "never" label / 本地化过期时间或永久有效文案
 */
function formatExpiresAt(iso?: string): string {
    if (!iso) return $("ui.share.expire.never");
    const ts = new Date(iso).getTime();
    if (isNaN(ts) || ts <= 0) return $("ui.share.expire.never");
    return new Date(ts).toLocaleString();
}

/**
 * Modal dialog for viewing, copying, editing, and cancelling shared notes.
 * 用于查看、复制、编辑及取消分享笔记的管理弹窗。
 */
export class ShareManageModal extends Modal {
    private plugin: FastSync;
    private api: HttpApiService;
    private page: number = 1;
    private pageSize: number = 20;
    private totalRows: number = 0;
    private items: ShareListItem[] = [];
    private loading: boolean = false;
    private abortController: AbortController | null = null;

    /**
     * Creates a new ShareManageModal instance.
     * 创建新的 ShareManageModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param plugin Plugin instance / 插件实例
     */
    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
        this.api = new HttpApiService(plugin);
    }

    /**
     * Starts loading share entries when the modal opens.
     * 弹窗打开时加载分享列表数据。
     */
    onOpen() {
        void this.loadData();
    }

    /**
     * Aborts any pending request and clears modal content on close.
     * 弹窗关闭时中止未完成的请求并清空内容。
     */
    onClose() {
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        const { contentEl } = this;
        contentEl.empty();
    }

    /**
     * Renders the modal header and list container.
     * 渲染弹窗标题及列表容器。
     */
    private render() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.addClass("fns-share-manage-modal");
        this.containerEl.addClass("fns-modal-wide");

        this.titleEl.innerText = $("ui.share_manage.title");

        const listContainer = contentEl.createDiv("fns-list-container");
        this.renderList(listContainer);
    }

    /**
     * Renders the share list, empty/offline/loading states, and pagination controls.
     * 渲染分享列表、空/离线/加载状态及分页控件。
     * @param listContainer Target container element / 列表容器元素
     */
    private renderList(listContainer: HTMLElement) {
        listContainer.empty();

        if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
            const emptyState = listContainer.createDiv({ cls: "fns-empty-state fns-offline-state" });
            emptyState.addClass("fns-text-center", "fns-muted-text");
            emptyState.setCssProps({
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                alignItems: "center",
                minHeight: "250px"
            });
            const emptyIcon = emptyState.createDiv();
            emptyIcon.addClass("fns-margin-b-15", "fns-opacity-6");
            setIcon(emptyIcon, "wifi-off");
            const emptyText = emptyState.createDiv();
            emptyText.addClass("fns-font-lg");
            emptyText.innerText = $("setting.remote.disconnected");
            return;
        }

        if (this.loading && (!this.items || this.items.length === 0)) {
            const loadingDiv = listContainer.createDiv("fns-loading");
            loadingDiv.addClass("fns-padding-40", "fns-text-center");
            loadingDiv.innerText = $("ui.history.loading");
            return;
        }

        if (!this.items || this.items.length === 0) {
            const emptyState = listContainer.createDiv({ cls: "fns-empty-state" });
            emptyState.addClass("fns-text-center", "fns-muted-text");
            emptyState.setCssProps({
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                alignItems: "center",
                minHeight: "250px"
            });
            const emptyIcon = emptyState.createDiv();
            emptyIcon.addClass("fns-margin-b-15", "fns-opacity-6");
            setIcon(emptyIcon, "share-2");
            const emptyText = emptyState.createDiv();
            emptyText.addClass("fns-font-lg");
            emptyText.innerText = $("ui.share_manage.empty");
            return;
        }

        this.items.forEach(item => {
            this.renderItem(listContainer, item);
        });

        listContainer.addEventListener("scroll", () => {
            if (this.loading || this.items.length >= this.totalRows) return;
            if (listContainer.scrollTop + listContainer.clientHeight >= listContainer.scrollHeight - 50) {
                this.page++;
                void this.loadData(true);
            }
        });

        if (this.items.length < this.totalRows) {
            const loadMoreDiv = listContainer.createDiv("fns-load-more");
            loadMoreDiv.addClass("fns-text-center", "fns-padding-20");
            if (this.loading) {
                loadMoreDiv.innerText = $("ui.history.loading");
            } else {
                new ButtonComponent(loadMoreDiv)
                    .setButtonText($("ui.recycle_bin.load_more"))
                    .onClick(() => {
                        this.page++;
                        void this.loadData(true);
                    });
            }
        }
    }

    /**
     * Renders a single shared note entry row with copy, edit, and cancel actions.
     * 渲染单条分享记录行，包含复制、编辑及取消操作按钮。
     * @param container Parent list container / 父级列表容器
     * @param item Share list entry to render / 要渲染的分享记录项
     */
    private renderItem(container: HTMLElement, item: ShareListItem) {
        const itemDiv = container.createDiv("fns-share-manage-item");
        itemDiv.addClass("fns-flex-between", "fns-padding-8-10", "fns-border-b");

        const leftDiv = itemDiv.createDiv();
        leftDiv.addClass("fns-flex", "fns-items-center", "fns-gap-8", "fns-overflow-hidden", "fns-flex-1");

        const iconDiv = leftDiv.createDiv();
        setIcon(iconDiv, "file-text");

        const infoDiv = leftDiv.createDiv();
        infoDiv.addClass("fns-flex", "fns-flex-col", "fns-overflow-hidden", "fns-flex-1");

        const nameEl = infoDiv.createDiv();
        nameEl.innerText = item.notePath || item.title;
        nameEl.addClass("fns-font-bold", "fns-no-wrap", "fns-overflow-hidden", "fns-text-ellipsis");
        nameEl.title = item.notePath || item.title;

        const metaEl = infoDiv.createDiv();
        metaEl.addClass("fns-font-sm", "fns-muted-text");
        const isCancelled = item.status === 2;
        const statusText = isCancelled ? $("ui.share_manage.status_cancelled") : $("ui.share_manage.status_active");
        const pwdText = item.isPassword ? $("ui.share_manage.has_password") : $("ui.share_manage.no_password");
        metaEl.innerText = `${statusText}  |  ${pwdText}  |  ${$("ui.share.expire.current")}: ${formatExpiresAt(item.expiresAt)}`;

        const rightDiv = itemDiv.createDiv();
        rightDiv.addClass("fns-flex", "fns-gap-5");

        const shareUrl = `${item.baseUrl || ""}${item.url || ""}`;

        new ButtonComponent(rightDiv)
            .setIcon("copy")
            .setTooltip($("ui.share.copy"))
            .onClick(() => {
                void navigator.clipboard.writeText(shareUrl);
                showSyncNotice($("ui.share.copy_success"));
            });

        const editBtn = new ButtonComponent(rightDiv)
            .setButtonText($("ui.share_manage.edit"))
            .setDisabled(isCancelled);
        setTooltip(editBtn.buttonEl, $("ui.share_manage.edit"));
        editBtn.onClick(() => {
            new ShareModal(this.app, this.plugin, item.notePath).open();
        });

        const cancelBtn = new ButtonComponent(rightDiv)
            .setButtonText($("ui.share.cancel"))
            .setCta()
            .setDisabled(isCancelled);
        cancelBtn.onClick(() => {
            new ConfirmModal(
                this.app,
                $("ui.share.cancel"),
                $("ui.share_manage.cancel_confirm"),
                () => {
                    void this.cancelItem(item);
                },
                undefined,
                undefined,
                false
            ).open();
        });
    }

    /**
     * Cancels a share entry on the server and reloads the list.
     * 在服务端取消指定分享记录并刷新列表。
     * @param item Share entry to cancel / 要取消的分享记录
     */
    private async cancelItem(item: ShareListItem) {
        const success = await this.api.cancelShare(item.notePath);
        if (success) {
            showSyncNotice($("ui.share.cancel_success"));
            void this.plugin.shareIndicatorManager?.removeSharedPath(item.notePath);
            this.page = 1;
            await this.loadData();
        }
    }

    /**
     * Loads a page of shared notes from the server.
     * 从服务端加载一页分享记录。
     * @param append Whether to append results to existing items / 是否将结果追加到现有列表
     */
    private async loadData(append: boolean = false) {
        if (this.abortController) {
            this.abortController.abort();
        }

        if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
            this.render();
            return;
        }

        this.abortController = new AbortController();
        const signal = this.abortController.signal;
        this.loading = true;
        this.render();

        try {
            const res = await this.api.listShares(this.page, this.pageSize, "created_at", "desc", signal);
            if (append) {
                this.items = [...(this.items || []), ...res.list];
            } else {
                this.items = res.list;
            }
            this.totalRows = res.pager?.totalRows || 0;
        } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') {
                return;
            }
            showSyncNotice($("ui.history.load_failed"));
            dumpError("Failed to load share list", e);
        } finally {
            if (!signal.aborted) {
                this.loading = false;
                this.render();
            }
        }
    }
}
