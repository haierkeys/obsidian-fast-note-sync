import { App, Menu, MenuItem } from "obsidian";

/**
 * Client type identifier sent to the server in HTTP headers, WebSocket URL,
 * and API request parameters to distinguish the Obsidian plugin client.
 * 发送给服务端的客户端类型标识符，用于 HTTP 请求头、WebSocket URL 及 API 参数中标识 Obsidian 插件客户端。
 */
export const CLIENT_TYPE = "ObsidianPlugin";

export type SyncMode = "auto" | "note" | "config";

export interface SnapFile {
    path: string;
    pathHash: string;
    contentHash: string;
    mtime: number;
    ctime: number;
    size: number;
    baseHash?: string | null;
}

export interface SnapFolder {
    path: string;
    pathHash: string;
}

export interface PathHashFile {
    path: string;
    pathHash: string;
}

export interface ReceiveMessage {
    receipt?: string;
    vault: string;
    path: string;
    pathHash: string;
    action: string;
    content: string;
    contentHash: string;
    ctime: number;
    mtime: number;
    lastTime: number;
    context?: string;
    // Owning download page (0-based, internal value, merged into payload by websocket_manager.ts
    // after converting from the WSResponse envelope's 1-based wire value); undefined for old
    // servers / non-paginated items, downstream falls back to the legacy single-page global
    // counting path on undefined (design §4.3).
    // 所属下载页（0-based，内部值，由 websocket_manager.ts 从 WSResponse 信封 1-based 转换后并入 payload）；
    // 旧服务端/非分页项为 undefined，下游按 undefined 走旧的单页全局计数路径（设计稿 §4.3）。
    pageIndex?: number;
}

export interface SyncMessage {
    action: string;
    data: unknown;
}

export interface ReceiveFileSyncUpdateMessage {
    path: string;
    vault: string;
    pathHash: string;
    contentHash: string;
    size: number;
    mtime: number;
    ctime: number;
    lastTime: number;
    /**
     * Owning download page (0-based); see `ReceiveMessage.pageIndex`.
     * 所属下载页（0-based），见 `ReceiveMessage.pageIndex` 注释。
     */
    pageIndex?: number;
}

export interface FileUploadMessage {
    path: string;
    pathHash: string;
    ctime: number;
    mtime: number;
    sessionId: string;
    chunkSize: number;
    /**
     * Owning download page (0-based); see `ReceiveMessage.pageIndex`.
     * 所属下载页（0-based），见 `ReceiveMessage.pageIndex` 注释。
     */
    pageIndex?: number;
}

export interface FileSyncChunkDownloadMessage {
    window?: boolean;
    path: string;
    contentHash?: string;
    ctime: number;
    mtime: number;
    sessionId: string;
    chunkSize: number;
    totalChunks: number;
    size: number;
}

export interface FileDownloadSession {
    credits?: import("../sync/download_window").DownloadWindow;
    /**
     * Whether this download session used a server-negotiated credit window (`data.window === true`).
     * 该下载会话是否启用了服务端协商的分片信用窗口（`data.window === true`）。
     */
    windowed?: boolean;
    /**
     * Guard ensuring the windowed cancel control frame (`requestChunk(sessionId, -1)`) is sent at most once.
     * 守卫标记，确保窗口取消帧（`requestChunk(sessionId, -1)`）最多发送一次且不会在正常完成后发送。
     */
    windowCancelSent?: boolean;
    /**
     * Local state captured when the download was requested; checked before writing.
     * 请求下载时捕获的本地状态；在写盘前校验。
     */
    commitGuard?: {
        owner: object;
        epoch: number;
        file: import("obsidian").TFile | null;
        mtime?: number;
        size?: number;
    };
    path: string;
    contentHash?: string;
    ctime: number;
    mtime: number;
    lastTime: number;
    sessionId: string;
    totalChunks: number;
    size: number;
    chunks?: Map<number, ArrayBuffer>;
    tempDir?: string;
    downloadedChunks?: Set<number>;
    /**
     * Owning download page (0-based), passed through from `receiveFileSyncUpdate.pageIndex`
     * so chunked download sessions settle under the right page (see `ReceiveMessage.pageIndex`).
     * 所属下载页（0-based），从 `receiveFileSyncUpdate` 的 `pageIndex` 透传，
     * 供分片下载会话完成时归账（见 `ReceiveMessage.pageIndex` 注释）。
     */
    pageIndex?: number;
    initialSlotKey?: string;
    /**
     * Last time a response or chunk arrived for this session; used by the stalled-download watchdog.
     * 该会话最近一次收到响应或分片的时间，供下载停滞看门狗使用。
     */
    lastActivityAt?: number;
    /**
     * True once all chunks arrived and commit started, preventing watchdog false positives or duplicate completion.
     * 是否已收齐分片进入组装写盘阶段，避免写盘耗时过长被看门狗误杀或重复触发完成。
     */
    isCompleting?: boolean;
}

export interface ReceiveMtimeMessage {
    path: string;
    ctime: number;
    mtime: number;
    lastTime?: number;
    /**
     * Owning download page (0-based); see `ReceiveMessage.pageIndex`.
     * 所属下载页（0-based），见 `ReceiveMessage.pageIndex` 注释。
     */
    pageIndex?: number;
}

export interface ReceivePathMessage {
    path: string;
    lastTime?: number;
    /**
     * Owning download page (0-based); see `ReceiveMessage.pageIndex`.
     * 所属下载页（0-based），见 `ReceiveMessage.pageIndex` 注释。
     */
    pageIndex?: number;
}

export interface SyncEndData {
    lastTime: number;
    messages: SyncMessage[];
    needUploadCount?: number;
    needModifyCount?: number;
    needSyncMtimeCount?: number;
    needDeleteCount?: number;
    context?: string;
}

export interface NoteSyncData {
    lastTime: number;
    notes: SnapFile[];
    delNotes: PathHashFile[];
    missingNotes: PathHashFile[];
    context?: string;
}

export interface FileSyncData {
    lastTime: number;
    files: SnapFile[];
    delFiles: PathHashFile[];
    missingFiles: PathHashFile[];
    context?: string;
}

export interface ConfigSyncData {
    lastTime: number;
    configs: SnapFile[];
    delConfigs: PathHashFile[];
    missingConfigs: PathHashFile[];
    context?: string;
}


export interface FolderSyncRequest {
    vault: string;
    lastTime: number;
    folders: SnapFolder[];
    delFolders?: PathHashFile[];
    missingFolders?: PathHashFile[];
    context?: string;
}

export interface FolderSyncRenameMessage {
    path: string;
    pathHash: string;
    ctime: number;
    mtime: number;
    oldPath: string;
    oldPathHash: string;
    lastTime?: number;
    /**
     * Owning download page (0-based); see `ReceiveMessage.pageIndex`.
     * 所属下载页（0-based），见 `ReceiveMessage.pageIndex` 注释。
     */
    pageIndex?: number;
}

export interface FolderSyncData {
    lastTime: number;
    folders: SnapFolder[];
    delFolders: PathHashFile[];
    missingFolders: PathHashFile[];
    context?: string;
}

/**
 * Internal Obsidian types for better type safety when accessing unofficial APIs.
 * 用于访问非公开 API 时提升类型安全性的 Obsidian 内部类型定义。
 */
export interface AppWithInternal extends App {
    setting?: {
        open(): void;
        openTabById(id: string): void;
        activeTab?: {
            display(): void;
        };
        containerEl: HTMLElement;
        close(): void;
    };
    plugins?: {
        enabledPlugins: Set<string>;
        disablePlugin(id: string): Promise<void>;
        enablePlugin(id: string): Promise<void>;
        loadManifests(): Promise<void>;
        manifests: Record<string, unknown>;
        plugins: Record<string, unknown>;
    };
    internalPlugins?: {
        getPluginById(id: string): unknown;
        plugins: Record<string, unknown>;
    };
    hotkeys?: {
        load(): Promise<void>;
    };
}

export interface MenuItemWithDom {
    dom: HTMLElement;
}

/**
 * Obsidian Menu internal hide method type.
 * Obsidian Menu 内部 hide 方法的类型定义。
 */
export interface MenuWithHide {
    hide(): void;
}

export interface MenuItemWithInternal extends MenuItem {
    setSubmenu(): Menu;
    titleEl?: HTMLElement;
}


export interface WorkspaceWithInternal {
    on(name: 'file-menu', callback: (menu: Menu, file: import("obsidian").TAbstractFile) => void, ctx?: unknown): import("obsidian").EventRef;
    on(name: 'editor-menu', callback: (menu: Menu, editor: import("obsidian").Editor, view: import("obsidian").MarkdownView) => void, ctx?: unknown): import("obsidian").EventRef;
}


