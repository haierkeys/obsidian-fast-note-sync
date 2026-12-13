import type FastSync from "../../main";

export class ShareIndicatorManager {
    // 内存中的分享路径集合 / In-memory set of shared paths
    private sharedPaths: Set<string> = new Set();
    // 筛选是否激活 / Whether the filter is active
    private _isFilterActive = false;
    // 网络重连处理器引用 / Online handler ref
    private onlineHandler: (() => void) | null = null;
    // 启动延迟定时器 / Startup delay timer
    private startupTimer: number | null = null;
    // 并发同步守卫 / Concurrent sync guard
    private isSyncing = false;
    // DOM 观察器 / DOM Observer
    private observer: MutationObserver | null = null;
    // rAF 节流句柄 / rAF throttle handle
    private updateRafId: number | null = null;

    constructor(private plugin: FastSync) {}

    private getMainDocument(): Document {
        return this.plugin.app.workspace.containerEl?.doc ?? activeDocument;
    }

    private getMainWindow(): Window {
        return this.getMainDocument().defaultView ?? window;
    }

    /**
     * 初始化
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

        // 启动 DOM 观察器
        this.startObserver();

        this.plugin.registerEvent(this.plugin.app.vault.on("delete", (file) => {
            void this.removeSharedPath(file.path);
        }));
    }

    private isRelevantMutation(mutation: MutationRecord): boolean {
        if (mutation.type === "attributes") {
            return mutation.attributeName === "data-path" || mutation.attributeName === "data-drag-path";
        }
        if (mutation.type === "childList") {
            const target = mutation.target;
            if (target.instanceOf(Element)) {
                if (
                    target.matches(".nav-files-container, .nav-folder-children, .nav-folder, .nav-file, [data-drag-path]") ||
                    target.closest(".nav-files-container, .workspace-leaf-content[data-type='file-explorer']") !== null
                ) {
                    return true;
                }
            }
            for (const node of Array.from(mutation.addedNodes)) {
                if (node.instanceOf(Element)) {
                    if (
                        node.matches(".nav-file-title, .nav-folder-title, .nav-file, .nav-folder, [data-drag-path]") ||
                        node.querySelector(".nav-file-title, .nav-folder-title, [data-drag-path]") !== null
                    ) {
                        return true;
                    }
                }
            }
            for (const node of Array.from(mutation.removedNodes)) {
                if (node.instanceOf(Element)) {
                    if (
                        node.matches(".nav-file-title, .nav-folder-title, .nav-file, .nav-folder, [data-drag-path]") ||
                        node.querySelector(".nav-file-title, .nav-folder-title, [data-drag-path]") !== null
                    ) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private scheduleUpdateAllElements() {
        if (this.updateRafId !== null) return;
        const win = this.getMainWindow();
        this.updateRafId = win.requestAnimationFrame(() => {
            this.updateRafId = null;
            this.updateAllElements();
        });
    }

    private startObserver() {
        if (this.observer) return;

        const doc = this.getMainDocument();
        this.observer = new MutationObserver((mutations) => {
            if (!mutations.some((m) => this.isRelevantMutation(m))) return;
            this.scheduleUpdateAllElements();
        });

        // 观察整个主工作区 body，因为文件浏览器可能会被销毁和重建
        this.observer.observe(doc.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-path', 'data-drag-path']
        });

        // 初始更新
        this.updateAllElements();
    }

    private updateAllElements() {
        const doc = this.getMainDocument();
        if (!this.plugin.settings.showShareIcon) {
            doc.querySelectorAll('[data-fns-shared]').forEach(el => el.removeAttribute('data-fns-shared'));
            return;
        }

        const sharedPaths = this.sharedPaths;
        const ancestorFolders = this.getAllAncestorFolders();

        // 处理原生文件浏览器
        doc.querySelectorAll('.nav-file-title, .nav-folder-title').forEach(el => {
            const path = el.getAttribute('data-path');
            if (!path) return;

            const isShared = sharedPaths.has(path) || ancestorFolders.has(path);
            const targetEl = el.parentElement || el; // 尝试给父级（.nav-file / .nav-folder）加标记 / Tag parent element
            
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

        // 处理 Notebook Navigator 等第三方插件 (使用 data-drag-path)
        doc.querySelectorAll('[data-drag-path]').forEach(el => {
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

    updateSharedPaths(paths: string[]): void {
        const safePaths = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
        this.sharedPaths = new Set(safePaths);
        this.plugin.settings.sharedPaths = safePaths;
        void this.plugin.saveSettings();
        this.updateAllElements();
    }

    async syncWithServer(): Promise<void> {
        if (this.isSyncing) return;
        this.isSyncing = true;
        try {
            if (!this.plugin.settings.api || !this.plugin.settings.apiToken) return;
            
            // 新增：仅在 WebSocket 认证通过（确保服务端连通）时才获取分享列表
            if (!this.plugin.websocket.isAuth) return;

            const paths = await this.plugin.api.getSharePaths();
            if (!Array.isArray(paths)) return;

            const newSet = new Set(paths);
            if (this.sharedPaths.size === newSet.size && paths.every(p => this.sharedPaths.has(p))) return;

            this.sharedPaths = newSet;
            this.plugin.settings.sharedPaths = paths;
            await this.plugin.saveSettings();
            this.updateAllElements();
        } finally {
            this.isSyncing = false;
        }
    }

    async addSharedPath(path: string): Promise<void> {
        this.sharedPaths.add(path);
        this.plugin.settings.sharedPaths = Array.from(this.sharedPaths);
        await this.plugin.saveSettings();
        this.updateAllElements();
        this.plugin.menuManager?.updateShareIconColor();
    }

    async removeSharedPath(path: string): Promise<void> {
        this.sharedPaths.delete(path);
        this.plugin.settings.sharedPaths = Array.from(this.sharedPaths);
        await this.plugin.saveSettings();
        this.updateAllElements();
        this.plugin.menuManager?.updateShareIconColor();
        
        if (this._isFilterActive && this.sharedPaths.size === 0) {
            this._isFilterActive = false;
            this.getMainDocument().body.removeClass('fns-filter-active');
        }
    }

    getSharedCount(): number {
        return this.sharedPaths.size;
    }

    hasPath(path: string): boolean {
        return this.sharedPaths.has(path);
    }

    get isFilterActive(): boolean {
        return this._isFilterActive;
    }

    toggleFilter(): void {
        this._isFilterActive = !this._isFilterActive;
        const doc = this.getMainDocument();
        if (this._isFilterActive) {
            doc.body.addClass('fns-filter-active');
            this.expandSharedFolders();
        } else {
            doc.body.removeClass('fns-filter-active');
        }
        this.plugin.app.workspace.requestSaveLayout();
    }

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

    private expandSharedFolders(): void {
        const ancestors = this.getAllAncestorFolders();
        if (ancestors.size === 0) return;
        const doc = this.getMainDocument();
        doc.querySelectorAll('.nav-folder.is-collapsed > .nav-folder-title').forEach((titleEl) => {
            const dataPath = titleEl.getAttribute('data-path');
            if (dataPath && ancestors.has(dataPath)) {
                (titleEl as HTMLElement).click();
            }
        });
    }

    unload(): void {
        if (this.startupTimer !== null) {
            window.clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.updateRafId !== null) {
            this.getMainWindow().cancelAnimationFrame(this.updateRafId);
            this.updateRafId = null;
        }
        if (this.onlineHandler) {
            window.removeEventListener("online", this.onlineHandler);
            this.onlineHandler = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        const doc = this.getMainDocument();
        doc.body.removeClass('fns-filter-active');
        // 清理所有标记
        doc.querySelectorAll('[data-fns-shared]').forEach(el => el.removeAttribute('data-fns-shared'));
    }

    public regenerateCss(): void {
        this.updateAllElements();
    }
}
