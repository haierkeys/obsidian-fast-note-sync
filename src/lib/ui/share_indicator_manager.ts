import type FastSync from "../../main";

/**
 * Manages shared-note indicators and filtering in the file explorer DOM.
 * 管理文件浏览器 DOM 中的分享笔记标识与筛选状态。
 */
export class ShareIndicatorManager {
    // In-memory set of shared paths
    // 内存中的分享路径集合
    private sharedPaths: Set<string> = new Set();
    // Whether the filter is active
    // 筛选是否激活
    private _isFilterActive = false;
    // Online handler ref
    // 网络重连处理器引用
    private onlineHandler: (() => void) | null = null;
    // Startup delay timer
    // 启动延迟定时器
    private startupTimer: number | null = null;
    // Concurrent sync guard
    // 并发同步守卫
    private isSyncing = false;
    // DOM observer
    // DOM 观察器
    private observer: MutationObserver | null = null;

    /**
     * Creates a new ShareIndicatorManager instance.
     * 创建新的 ShareIndicatorManager 实例。
     * @param plugin Plugin instance / 插件实例
     */
    constructor(private plugin: FastSync) {}

    /**
     * Initializes shared paths, listeners, delayed sync, and DOM observer.
     * 初始化分享路径集合、事件监听、延迟同步及 DOM 观察器。
     */
    async initialize(): Promise<void> {
        if (this.startupTimer !== null) {
            window.clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.onlineHandler) {
            window.removeEventListener('online', this.onlineHandler);
            this.onlineHandler = null;
        }

        const saved = this.plugin.settings.sharedPaths ?? [];
        this.sharedPaths = new Set(saved);

        this.onlineHandler = () => {
            void (async () => {
                await this.syncWithServer();
            })().catch(() => {});
        };
        window.addEventListener("online", this.onlineHandler);

        this.startupTimer = window.setTimeout(() => {
            void this.syncWithServer().catch(() => {});
        }, 5000);

        // Start DOM observer
        // 启动 DOM 观察器
        this.startObserver();

        this.plugin.registerEvent(this.plugin.app.vault.on("delete", (file) => {
            void this.removeSharedPath(file.path);
        }));
    }

    /**
     * Starts observing body mutations to keep share indicator attributes in sync.
     * 启动 body 节点变更观察器以保持分享标识属性同步。
     */
    private startObserver() {
        if (this.observer) return;

        this.observer = new MutationObserver(() => {
            this.updateAllElements();
        });

        // Observe the entire body because the file explorer may be destroyed and recreated
        // 观察整个 body，因为文件浏览器可能会被销毁和重建
        this.observer.observe(activeDocument.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-path', 'data-drag-path']
        });

        // Initial update
        // 初始更新
        this.updateAllElements();
    }

    /**
     * Updates shared indicator attributes across native and third-party file explorers.
     * 更新原生及第三方文件浏览器元素上的分享标识属性。
     */
    private updateAllElements() {
        if (!this.plugin.settings.showShareIcon) return;

        const sharedPaths = this.sharedPaths;
        const ancestorFolders = this.getAllAncestorFolders();

        // Handle native file explorer
        // 处理原生文件浏览器
        activeDocument.querySelectorAll('.nav-file-title, .nav-folder-title').forEach(el => {
            const path = el.getAttribute('data-path');
            if (!path) return;

            const isShared = sharedPaths.has(path) || ancestorFolders.has(path);
            // Tag parent element (.nav-file / .nav-folder)
            // 尝试给父级（.nav-file / .nav-folder）加标记
            const targetEl = el.parentElement || el;
            
            if (isShared) {
                if (targetEl.getAttribute('data-fns-shared') !== 'true') {
                    targetEl.setAttribute('data-fns-shared', 'true');
                }
                if (el.getAttribute('data-fns-shared') !== 'true') {
                    el.setAttribute('data-fns-shared', 'true');
                }
            } else {
                if (targetEl.hasAttribute('data-fns-shared')) {
                    targetEl.removeAttribute('data-fns-shared');
                }
                if (el.hasAttribute('data-fns-shared')) {
                    el.removeAttribute('data-fns-shared');
                }
            }
        });

        // Handle third-party plugins such as Notebook Navigator (using data-drag-path)
        // 处理 Notebook Navigator 等第三方插件 (使用 data-drag-path)
        activeDocument.querySelectorAll('[data-drag-path]').forEach(el => {
            const path = el.getAttribute('data-drag-path');
            if (!path) return;

            const isShared = sharedPaths.has(path);
            if (isShared) {
                if (el.getAttribute('data-fns-shared') !== 'true') {
                    el.setAttribute('data-fns-shared', 'true');
                }
            } else {
                if (el.hasAttribute('data-fns-shared')) {
                    el.removeAttribute('data-fns-shared');
                }
            }
        });
    }

    /**
     * Replaces the in-memory and persisted shared paths list and refreshes DOM indicators.
     * 替换内存及持久化存储中的分享路径列表并刷新 DOM 标识。
     * @param paths Shared note paths / 已分享的笔记路径列表
     */
    updateSharedPaths(paths: string[]): void {
        this.sharedPaths = new Set(paths);
        this.plugin.settings.sharedPaths = paths;
        void this.plugin.saveSettings();
        this.updateAllElements();
    }

    /**
     * Fetches the latest shared paths from the server when WebSocket authentication is active.
     * 在 WebSocket 已认证时从服务端拉取最新分享路径列表。
     */
    async syncWithServer(): Promise<void> {
        if (this.isSyncing) return;
        this.isSyncing = true;
        try {
            if (!this.plugin.settings.api || !this.plugin.settings.apiToken) return;
            
            // Only fetch share list when WebSocket auth has succeeded (server reachable)
            // 新增：仅在 WebSocket 认证通过（确保服务端连通）时才获取分享列表
            if (!this.plugin.websocket.isAuth) return;

            const paths = await this.plugin.api.getSharePaths();
            if (paths === null) return;

            const newSet = new Set(paths);
            if (this.sharedPaths.size === newSet.size && paths.every(p => this.sharedPaths.has(p))) return;

            this.sharedPaths = newSet;
            this.plugin.settings.sharedPaths = paths;
            await this.plugin.saveData(this.plugin.settings);
            this.updateAllElements();
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * Adds a shared path to local state and refreshes indicators.
     * 将分享路径添加到本地状态并刷新标识。
     * @param path Vault-relative note path / 库内相对笔记路径
     */
    async addSharedPath(path: string): Promise<void> {
        this.sharedPaths.add(path);
        this.plugin.settings.sharedPaths = Array.from(this.sharedPaths);
        await this.plugin.saveData(this.plugin.settings);
        this.updateAllElements();
        this.plugin.menuManager?.updateShareIconColor();
    }

    /**
     * Removes a shared path from local state and disables filter if none remain.
     * 从本地状态移除分享路径，若无剩余分享项则自动关闭筛选。
     * @param path Vault-relative note path / 库内相对笔记路径
     */
    async removeSharedPath(path: string): Promise<void> {
        this.sharedPaths.delete(path);
        this.plugin.settings.sharedPaths = Array.from(this.sharedPaths);
        await this.plugin.saveData(this.plugin.settings);
        this.updateAllElements();
        this.plugin.menuManager?.updateShareIconColor();
        
        if (this._isFilterActive && this.sharedPaths.size === 0) {
            this._isFilterActive = false;
            activeDocument.body.removeClass('fns-filter-active');
        }
    }

    /**
     * Returns the number of currently tracked shared paths.
     * 返回当前跟踪的分享路径数量。
     * @returns Count of shared paths / 分享路径数量
     */
    getSharedCount(): number {
        return this.sharedPaths.size;
    }

    /**
     * Checks whether the given path is currently marked as shared.
     * 检查指定路径是否已被标记为分享状态。
     * @param path Vault-relative note path / 库内相对笔记路径
     * @returns True if shared / 若已分享则返回 true
     */
    hasPath(path: string): boolean {
        return this.sharedPaths.has(path);
    }

    /**
     * Whether the shared-notes file explorer filter is currently active.
     * 当前是否启用了文件浏览器的分享筛选模式。
     * @returns Active state of the filter / 筛选激活状态
     */
    get isFilterActive(): boolean {
        return this._isFilterActive;
    }

    /**
     * Toggles the shared-notes filter in the native file explorer.
     * 切换原生文件浏览器中的分享笔记筛选状态。
     */
    toggleFilter(): void {
        this._isFilterActive = !this._isFilterActive;
        if (this._isFilterActive) {
            activeDocument.body.addClass('fns-filter-active');
            this.expandSharedFolders();
        } else {
            activeDocument.body.removeClass('fns-filter-active');
        }
        this.plugin.app.workspace.requestSaveLayout();
    }

    /**
     * Collects all ancestor folder paths containing shared notes.
     * 收集所有包含分享笔记的祖先文件夹路径。
     * @returns Set of ancestor folder paths / 祖先文件夹路径集合
     */
    private getAllAncestorFolders(): Set<string> {
        const folders = new Set<string>();
        for (const path of this.sharedPaths) {
            const parts = path.split("/");
            for (let i = 1; i < parts.length; i++) {
                folders.add(parts.slice(0, i).join("/"));
            }
        }
        return folders;
    }

    /**
     * Expands collapsed ancestor folders that contain shared notes.
     * 展开包含分享笔记的已折叠祖先文件夹。
     */
    private expandSharedFolders(): void {
        const ancestors = this.getAllAncestorFolders();
        for (const folderPath of ancestors) {
            const folderEl = activeDocument.querySelector(
                `.nav-folder:has(> .nav-folder-title[data-path="${folderPath}"]).is-collapsed`
            );
            if (folderEl) {
                const titleEl = folderEl.querySelector(".nav-folder-title");
                (titleEl as HTMLElement)?.click();
            }
        }
    }

    /**
     * Cleans up timers, event listeners, DOM observer, and shared indicator attributes.
     * 清理定时器、事件监听器、DOM 观察器及所有分享标识属性。
     */
    unload(): void {
        if (this.startupTimer !== null) {
            window.clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.onlineHandler) {
            window.removeEventListener("online", this.onlineHandler);
            this.onlineHandler = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        activeDocument.body.removeClass('fns-filter-active');
        // Clear all indicator attributes
        // 清理所有标记
        activeDocument.querySelectorAll('[data-fns-shared]').forEach(el => el.removeAttribute('data-fns-shared'));
    }

    /**
     * Refreshes shared indicator attributes across the file explorer.
     * 重新刷新文件浏览器上的分享标识属性。
     */
    public regenerateCss(): void {
        this.updateAllElements();
    }
}
