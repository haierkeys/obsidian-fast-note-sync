import type { MirrorItem, MirrorKind } from "../sync/mirror";


import { requestUrl } from "obsidian";
import { hashContent, addRandomParam, showSyncNotice, dump, dumpError, nativeFetch, isAllowedRedirect } from "../utils/helpers";
import { CLIENT_TYPE } from "../utils/types";
import { getLocale } from "../../i18n/lang";
import type FastSync from "../../main";


export interface NoteHistoryItem {
    id: number;
    noteId: number;
    vaultId: number;
    path: string;
    clientType: string;
    clientVersion: string;
    clientName: string;
    version: number;
    createdAt: string;
}

export interface NoteHistoryDetail {
    id: number;
    noteId: number;
    vaultId: number;
    path: string;
    content: string;
    diffs: { Type: number; Text: string }[];
    clientType: string;
    clientVersion: string;
    clientName: string;
    version: number;
    createdAt: string;
}

export interface UserDTO {
    uid: number;
    username: string;
    email: string;
    avatar: string;
    token: string;
    createdAt: string;
    updatedAt: string;
}

export interface Pager {
    page: number;
    pageSize: number;
    totalRows: number;
    totalPages: number;
}

export interface SupportRecord {
    amount: string;
    item: string;
    message: string;
    name: string;
    time: string;
    unit: string;
}

export interface SupportPager {
    page: number;
    pageSize: number;
    totalRows: number;
}

export interface NoteListResponse {
    list: {
        lastTime?: number;
        clientName?: string;
        clientType?: string;
        clientVersion?: string;
        id: number;
        path: string;
        pathHash: string;
        size: number;
        mtime: number;
        updatedAt: string;
    }[];
    pager: Pager;
}

export interface FileListResponse {
    list: {
        id: number;
        path: string;
        pathHash: string;
        size: number;
        mtime: number;
        updatedAt: string;
    }[];
    pager: Pager;
}

export interface VaultStatsDTO {
    id: number;
    vault: string;
    noteCount: number;
    noteSize: number;
    fileCount: number;
    fileSize: number;
    size: number;
    createdAt?: string;
    updatedAt?: string;
}

export interface WSClient {
    uid: number | string;
    username?: string;
    nickname?: string;
    client?: string;
    clientName: string;
    clientVersion: string;
    clientType?: string;
    ip?: string;
    remoteAddr?: string;
    connectedAt?: string;
    startTime?: string | number;
    traceId?: string;
    platformInfo?: {
        isMobile: boolean;
        platform: string;
    };
}

export interface StoredClient {
    clientName: string;
    clientType?: string;
    clientVersion?: string;
    lastSeen?: string;
    online: boolean;
    onlineInfo?: WSClient;
}

export interface PluginTokenInfo {
    id: number;
    scope: string;
    clientType: string;
    boundIp?: string;
    userAgent?: string;
    vaults?: string;
    issueType: number;
    lastUsedAt?: string;
    expiredAt?: string;
    createdAt?: string;
    isWsOnline?: boolean;
    activeClients?: string[];
    onlineClients?: string[];
    isCurrent?: boolean;
    editable?: boolean;
    revocable?: boolean;
}

export interface PluginTokenListResponse {
    list: PluginTokenInfo[];
    currentTokenId: number;
    canManage: boolean;
}

export interface PluginTokenUpdatePayload {
    clientType?: string;
    protocol?: string;
    client?: string;
    function?: string;
    expiredDays?: number;
    boundIp?: string;
    userAgent?: string;
    vaults?: string;
}

export interface PluginTokenLog {
    id: number;
    protocol: string;
    client: string;
    clientName: string;
    clientVersion: string;
    ip: string;
    ua: string;
    statusCode: number;
    createdAt: string;
}

export interface ConnectionTestResult {
    ok: boolean;
    url: string;
    status?: number;
    code?: number;
    error?: string;
    health?: {
        status?: string;
        version?: string;
        database?: string;
        uptime?: number;
    };
}

export interface ShareListItem {
    id: number;
    uid: number;
    title: string;
    url: string;
    notePath: string;
    vaultName: string;
    isPassword: boolean;
    status: number;
    viewCount: number;
    lastViewedAt: string;
    expiresAt: string;
    shortLink: string;
    createdAt: string;
    updatedAt: string;
    baseUrl: string;
}

export interface ShareListResponse {
    list: ShareListItem[];
    pager: Pager;
}

export interface FileInfoResponse {
    id: number;
    path: string;
    pathHash: string;
    size: number;
    mtime: number;
    contentHash: string;
    isRecycle: boolean;
    updatedAt: string;
}

export interface ApiResponse<T = unknown> {
    code: number;
    message?: string;
    data: T;
}

/**
 * 统一的 HTTP API 服务类
 */
export class HttpApiService {
    constructor(private plugin: FastSync) { }

    /**
     * 判断响应是否成功 (code > 0 && code < 300)
     */
    private isSuccess(json: unknown): boolean {
        const res = json as ApiResponse;
        return !!(res && res.code > 0 && res.code < 300);
    }

    /**
     * 从重定向后的最终 URL 中提取新的 API base URL（按实际 endpoint 路径匹配并保留端口）
     */
    private extractBaseFromRedirectUrl(finalUrl: string, endpoint: string): string | null {
        try {
            const parsed = new URL(finalUrl);
            const endpointPath = endpoint.split("?")[0];
            if (!endpointPath) return null;
            const pathIndex = parsed.pathname.lastIndexOf(endpointPath);
            if (pathIndex === -1) return null;
            const basePath = parsed.pathname.substring(0, pathIndex).replace(/\/+$/, "");
            return `${parsed.origin}${basePath}`;
        } catch {
            return null;
        }
    }

    /**
     * 统一校验并处理请求重定向
     */
    private handleRedirectCheck(originalUrl: string, finalUrl: string, endpoint: string): void {
        if (!finalUrl || finalUrl === originalUrl) return;
        try {
            if (!isAllowedRedirect(originalUrl, finalUrl, this.plugin.settings.allowedRedirectDomains)) {
                let targetHost = finalUrl;
                try {
                    targetHost = new URL(finalUrl).hostname || finalUrl;
                } catch {
                    // keep raw finalUrl
                }
                throw new Error(`Unsafe cross-domain redirect blocked. The destination domain "${targetHost}" is not in your allowed redirect list. Please add it to the allowed list in settings if you trust it.`);
            }
            const newBase = this.extractBaseFromRedirectUrl(finalUrl, endpoint);
            if (newBase) {
                this.plugin.updateRuntimeApi(newBase);
            }
        } catch (e) {
            dumpError("Redirect origin check error:", e);
            throw e;
        }
    }

    /**
     * 探测 API 跳转情况。
     * 该方法应在插件加载、配置保存后、WebSocket 启动前调用。
     * 它基于 settings.api 进行探测，并同步更新运行时的 runApi。
     */
    async probeApiRedirect(targetUrl?: string): Promise<boolean> {
        const urlToProbe = targetUrl || this.plugin.settings.api;
        if (!urlToProbe) return false;

        const base = urlToProbe.replace(/\/+$/, "");

        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 10000);

        try {
            // 如果未开启自动重定向检测，使用标准请求检查健康状态
            if (!this.plugin.settings.autoRedirectEnabled) {
                try {
                    const { status } = await this.request("/api/health", {
                        method: "GET",
                        signal: controller.signal,
                        noAuth: true,
                        baseOverride: base,
                    });
                    // 2xx 表示健康，404 表示旧版服务端（也允许连接）
                    const isOk = (status >= 200 && status < 300) || status === 404;
                    if (isOk) {
                        this.plugin.updateRuntimeApi(base);
                    }
                    return isOk;
                } catch {
                    this.plugin.updateRuntimeApi(base);
                    return false;
                }
            }

            const probeUrl = addRandomParam(base + "/api/health");

            // 开启了自动重定向检测：使用 fetch 探测以获取 301/302 后的最终路径
            const res = await nativeFetch(probeUrl, {
                method: 'GET',
                redirect: 'follow',
                signal: controller.signal,
            });
            if (res.url) {
                dump("probeApiRedirect", res.url);
                if (!isAllowedRedirect(probeUrl, res.url, this.plugin.settings.allowedRedirectDomains)) {
                    dumpError("probeApiRedirect blocked unsafe redirect:", res.url);
                    this.plugin.updateRuntimeApi(base);
                    return false;
                }
                const newBase = this.extractBaseFromRedirectUrl(res.url, "/api/health");
                if (newBase) {
                    this.plugin.updateRuntimeApi(newBase);
                } else {
                    this.plugin.updateRuntimeApi(base);
                }
            }

            // 进一步校验业务状态码 (若返回的是 JSON)
            try {
                const json = (await res.clone().json()) as ApiResponse<unknown>;
                return (res.ok || res.status === 404) && (res.status === 404 || this.isSuccess(json));
            } catch {
                // 如果不是 JSON，回退到 HTTP 状态码判断
                return res.ok || res.status === 404;
            }
        } catch (e) {
            // 即使失败，也确保 runApi 有值（回退到探测的 base）
            dumpError("probeApiRedirect error/timeout:", e);
            this.plugin.updateRuntimeApi(base);
            return false;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    /**
     * 服务端自动升级
     * 调用 /api/admin/upgrade
     */
    async adminUpgrade(version: string = "latest"): Promise<boolean> {
        const endpoint = `/api/admin/upgrade?version=${encodeURIComponent(version)}`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });
            return status === 200 && this.isSuccess(json);
        } catch (e) {
            dumpError("adminUpgrade error:", e);
            return false;
        }
    }

    /**
     * 检查当前用户是否具有管理员权限
     * GET /api/admin/check
     */
    async checkAdmin(signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/admin/check`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET",
                signal
            });
            // 根据用户提供的结构，isAdmin 位于 data 中
            const res = json as ApiResponse<{ isAdmin: boolean }>;
            return status === 200 && res.data?.isAdmin === true;
        } catch (e) {
            dumpError("checkAdmin error:", e);
            return false;
        }
    }

    /**
     * 简单的健康检查探测
     * 用于升级后的轮询
     */
    async checkHealth(signal?: AbortSignal): Promise<boolean> {
        try {
            const { status } = await this.request("/api/health", { method: "GET", signal, noAuth: true });
            return (status >= 200 && status < 300) || status === 404;
        } catch {
            return false;
        }
    }


    /**
     * 内部通用请求方法，支持网络库切换
     * @param endpoint 接口相对路径（如 /api/notes，不包含主机名）
     * @param options 请求选项
     */
    private async request(
        endpoint: string,
        options: {
            method: string;
            headers?: Record<string, string>;
            body?: string;
            signal?: AbortSignal;
            noAuth?: boolean;
            baseOverride?: string;
        }
    ): Promise<{ status: number; json: unknown; finalUrl: string }> {
        const networkLibrary = this.plugin.settings.networkLibrary;
        // 优先使用 baseOverride，其次 runApi，最后 settings.api
        const base = (options.baseOverride || this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const url = addRandomParam(base + endpoint);

        // 默认 Header 标准化
        const headers: Record<string, string> = {
            ...options.headers,
            "x-client": CLIENT_TYPE,
            "x-client-name": encodeURIComponent(this.plugin.getClientName()),
            "x-client-version": (this.plugin.manifest as { version?: string }).version || ""
        };

        if (this.plugin.settings.apiToken && !options.noAuth) {
            headers["Authorization"] = `Bearer ${this.plugin.settings.apiToken}`;
        }

        if (options.body && !headers["Content-Type"]) {
            headers["Content-Type"] = "application/json";
        }

        // 未显式传入 signal 时使用 30s 默认超时，避免请求无限挂起
        let defaultTimeoutId: number | null = null;
        let effectiveSignal = options.signal;
        if (!effectiveSignal) {
            const defaultController = new AbortController();
            defaultTimeoutId = window.setTimeout(() => defaultController.abort(), 30000);
            effectiveSignal = defaultController.signal;
        }

        try {
            if (networkLibrary === 'requestUrl') {
                const requestPromise = requestUrl({
                    url: url,
                    method: options.method,
                    headers: headers,
                    body: options.body,
                    throw: false
                }).then(response => {
                    let json: unknown = null;
                    try {
                        json = response.json as unknown;
                    } catch {
                        json = null;
                    }
                    return {
                        status: response.status,
                        json,
                        finalUrl: (response as unknown as { url?: string }).url || url
                    };
                });

                // 防止超时竞态胜出后 requestPromise 后续 reject 触发未处理异常
                requestPromise.catch(() => undefined);

                let onAbort: (() => void) | null = null;
                const timeoutPromise = new Promise<never>((_, reject) => {
                    onAbort = () => reject(new Error('Network request timeout'));
                    if (effectiveSignal.aborted) {
                        reject(new Error('Network request timeout'));
                        return;
                    }
                    effectiveSignal.addEventListener('abort', onAbort, { once: true });
                });

                let result: { status: number; json: unknown; finalUrl: string };
                try {
                    result = await Promise.race([requestPromise, timeoutPromise]);
                } finally {
                    if (onAbort) {
                        effectiveSignal.removeEventListener('abort', onAbort);
                    }
                }

                this.handleRedirectCheck(url, result.finalUrl, endpoint);
                return result;
            } else {
                const fetchOptions: RequestInit = {
                    method: options.method,
                    headers: headers,
                    body: options.body,
                    redirect: "follow",
                    signal: effectiveSignal
                };
                const res = await nativeFetch(url, fetchOptions);
                let json: unknown = null;
                try {
                    json = await res.json();
                } catch {
                    // ignore non-JSON body
                }

                this.handleRedirectCheck(url, res.url, endpoint);

                return {
                    status: res.status,
                    json: json,
                    finalUrl: res.url
                };
            }
        } finally {
            if (defaultTimeoutId !== null) {
                window.clearTimeout(defaultTimeoutId);
            }
        }
    }

    /**
     * 获取笔记历史列表
     */
    async getNoteHistoryList(path: string, page = 1, pageSize = 20): Promise<{ list: NoteHistoryItem[], totalRows: number }> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path),
            page: page.toString(),
            pageSize: pageSize.toString()
        });

        const endpoint = `/api/note/histories?${params.toString()}`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });

            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch history list`);
            }

            const res = json as ApiResponse<{ list: NoteHistoryItem[], pager?: { totalRows: number } }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch history list");
            }

            return {
                list: res.data?.list || [],
                totalRows: res.data?.pager?.totalRows || 0
            };
        } catch (e) {
            if (e instanceof Error && e.message.includes('fetch')) {
                throw new Error("无法连接到服务器，请检查网络连接");
            }
            throw e;
        }
    }

    /**
     * 获取配置历史列表
     */
    async getSettingHistoryList(path: string, page = 1, pageSize = 20): Promise<{ list: NoteHistoryItem[], totalRows: number }> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path),
            page: page.toString(),
            pageSize: pageSize.toString()
        });

        const endpoint = `/api/setting/histories?${params.toString()}`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });

            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch setting history list`);
            }

            const res = json as ApiResponse<{ list: NoteHistoryItem[], pager?: { totalRows: number } }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch setting history list");
            }

            return {
                list: res.data?.list || [],
                totalRows: res.data?.pager?.totalRows || 0
            };
        } catch (e) {
            if (e instanceof Error && e.message.includes('fetch')) {
                throw new Error("无法连接到服务器，请检查网络连接");
            }
            throw e;
        }
    }

    /**
     * 获取配置历史详情
     */
    async getSettingHistoryDetail(id: number): Promise<NoteHistoryDetail> {
        const endpoint = `/api/setting/history?id=${id}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            const msg = res?.message || "Failed to fetch setting history detail";
            showSyncNotice(msg);
            throw new Error(msg);
        }

        const res = json as ApiResponse<NoteHistoryDetail>;
        return res.data;
    }

    /**
     * 恢复配置到指定历史版本
     */
    async restoreSettingVersion(historyId: number): Promise<boolean> {
        const endpoint = `/api/setting/history/restore`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    historyId: historyId,
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore setting version";
                showSyncNotice(msg);
                return false;
            }

            return true;
        } catch (e) {
            dumpError("restoreSettingVersion error:", e);
            showSyncNotice("恢复配置版本请求失败");
            return false;
        }
    }

    /**
     * 获取笔记历史详情
     */
    async getNoteHistoryDetail(id: number): Promise<NoteHistoryDetail> {
        const endpoint = `/api/note/history?id=${id}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            const msg = res?.message || "Failed to fetch history detail";
            showSyncNotice(msg);
            throw new Error(msg);
        }

        const res = json as ApiResponse<NoteHistoryDetail>;
        return res.data;
    }

    /**
     * 恢复笔记到指定的历史版本
     */
    async restoreNoteVersion(historyId: number): Promise<boolean> {
        const endpoint = `/api/note/history/restore`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    historyId: historyId,
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore note version";
                showSyncNotice(msg);
                return false;
            }

            return true;
        } catch (e) {
            dumpError("restoreNoteVersion error:", e);
            showSyncNotice("恢复版本请求失败");
            return false;
        }
    }

    /**
     * 远端重命名笔记/附件（本地不存在对应文件时使用）
     * Rename a note/attachment on the server when the file is not present locally
     * @returns 成功返回 null，失败返回错误信息
     */
    async renameRemote(kind: "note" | "attachment", oldPath: string, newPath: string): Promise<string | null> {
        const endpoint = kind === "note" ? "/api/note/rename" : "/api/file/rename";
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    vault: this.plugin.settings.vault,
                    oldPath,
                    oldPathHash: hashContent(oldPath),
                    path: newPath,
                    pathHash: hashContent(newPath)
                })
            });
            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                return typeof res?.message === "string" && res.message ? res.message : `HTTP ${status}: Failed to rename`;
            }
            return null;
        } catch (e) {
            dumpError("renameRemote error:", e);
            return e instanceof Error ? e.message : String(e);
        }
    }

    /**
     * 获取服务端文件信息
     * 用于在删除本地文件前核对状态
     */
    async getFileInfo(path: string): Promise<FileInfoResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path).toString(),
            isRecycle: "false"
        });

        const endpoint = `/api/file/info?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            throw new Error(res?.message || `HTTP ${status}: Failed to fetch file info`);
        }

        const res = json as ApiResponse<FileInfoResponse>;
        return res.data;
    }

    private restrictedLogApi?: string;

    // The server returns newest log entries first. Keep the time and client paired.
    async latestRemoteActivity(signal: AbortSignal) {
        const vault = this.plugin.settings.vault;
        if (!vault) return null;
        const params = new URLSearchParams({ vault, page: "1", pageSize: "100" });
        const server = this.plugin.runApi || this.plugin.settings.api;
        if (this.restrictedLogApi !== server) {
            try {
                const { json, status } = await this.request("/api/sync-logs?" + params.toString(), { method: "GET", signal });
                if (status === 403 || status === 404 || (json as ApiResponse)?.code === 314) {
                    this.restrictedLogApi = server;
                }
                type Entry = { status: number; createdAt: string; clientName?: string };
                const items = (json as ApiResponse<{ list: Entry[] }>)?.data?.list;
                if (this.isSuccess(json) && Array.isArray(items)) {
                    const successful = items.filter(entry => entry.status === 1 && entry.createdAt);
                    const item = successful[0];
                    const devices = Array.from(new Set(
                        successful.map(entry => (entry.clientName || "").trim()).filter(Boolean)
                    ));
                    return item ? { time: item.createdAt, device: item.clientName, devices, noteOnly: false } : null;
                }
            } catch {
                if (signal.aborted) return null;
            }
        }
        // WebGUI-only deployments still expose the latest modified note's metadata.
        if (signal.aborted || vault !== this.plugin.settings.vault) return null;
        const list = (await this.getNoteList(1, 100, false, "", signal)).list;
        const note = list[0];
        if (!note) return null;
        const time = note.lastTime ? new Date(note.lastTime).toLocaleString() : note.updatedAt;
        const devices = Array.from(new Set(
            list.map(item => (item.clientName || "").trim()).filter(Boolean)
        ));
        return time ? { time, device: note.clientName, devices, noteOnly: true } : null;
    }

    /**
     * 获取当前用户的远端库列表及统计信息
     * Get remote vault list with note/file counts and sizes for the current user
     */
    async getVaultList(signal?: AbortSignal): Promise<VaultStatsDTO[]> {
        const { status, json } = await this.request("/api/vault", { method: "GET", signal });
        if (status !== 200) return [];
        const res = json as ApiResponse<VaultStatsDTO[]>;
        if (!this.isSuccess(res) || !Array.isArray(res.data)) return [];
        return res.data.map((item) => {
            const noteSize = Number(item.noteSize) || 0;
            const fileSize = Number(item.fileSize) || 0;
            return {
                id: Number(item.id) || 0,
                vault: String(item.vault ?? ""),
                noteCount: Number(item.noteCount) || 0,
                noteSize,
                fileCount: Number(item.fileCount) || 0,
                fileSize,
                size: Number(item.size) || noteSize + fileSize,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
            };
        });
    }

    /**
     * 获取笔记列表（支持回收站模式）
     */
    async changeOrigins(kind: "note" | "file" | "setting" | "folder", paths: string[]) {
        const vault = this.plugin.settings.vault;
        const hashes = [...new Set(paths.map(path => hashContent(path)))].join(",");
        const params = new URLSearchParams({vault, hashes});
        const {status,json} = await this.request(`/api/${kind}/origins?${params.toString()}`, {method:"GET"});
        type Result = {clientName:string;items:{path:string;clientName:string;action:string}[]};
        const data = (json as ApiResponse<Result> | null)?.data;
        if (status !== 200 || !this.isSuccess(json) || !Array.isArray(data?.items)) return null;
        return data;
    }

    async mirrorInventory(kind: MirrorKind): Promise<MirrorItem[]> {
        const vault = this.plugin.settings.vault;
        const {status,json} = await this.request(`/api/${kind}s?mirror=1&vault=${encodeURIComponent(vault)}`, {method:"GET"});
        const data = (json as ApiResponse<{mirror:number;vault:string;kind:string;items:MirrorItem[]}> | null)?.data;
        if (status !== 200 || !this.isSuccess(json) || data?.mirror !== 1 || data.vault !== vault ||
            data.kind !== kind || !Array.isArray(data.items)) throw Error("Mirror inventory unavailable: " + kind);
        return data.items.map(item => {
            if (typeof item.path !== "string" || !item.path || !Number.isSafeInteger(item.revision) ||
                (kind !== "folder" && (!item.contentHash || typeof item.contentHash !== "string" || !Number.isSafeInteger(item.size))))
                throw Error("Invalid mirror inventory: " + kind);
            return {...item,kind};
        });
    }

    async removeMirrorItem(item: MirrorItem) {
        const {status,json} = await this.request(`/api/${item.kind}?mirrorRevision=${item.revision}`, {
            method:"DELETE", body:JSON.stringify({vault:this.plugin.settings.vault,path:item.path,pathHash:hashContent(item.path)})
        });
        if (status !== 200 || !this.isSuccess(json)) throw Error("Mirror delete failed: " + item.path);
    }

    async getNoteList(page = 1, pageSize = 20, isRecycle = false, keyword = "", signal?: AbortSignal): Promise<NoteListResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            page: page.toString(),
            pageSize: pageSize.toString(),
            isRecycle: isRecycle ? "true" : "false"
        });

        if (keyword) {
            params.append("keyword", keyword);
        }

        const endpoint = `/api/notes?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch note list`);
        }

        const res = json as ApiResponse<NoteListResponse>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch note list");
        }

        return res.data || { list: [], pager: { page, pageSize, totalRows: 0, totalPages: 0 } };
    }

    /**
     * 获取文件列表（支持回收站模式）
     */
    async getFileList(page = 1, pageSize = 20, isRecycle = false, keyword = "", signal?: AbortSignal): Promise<FileListResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            page: page.toString(),
            pageSize: pageSize.toString(),
            isRecycle: isRecycle ? "true" : "false"
        });

        if (keyword) {
            params.append("keyword", keyword);
        }

        const endpoint = `/api/files?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch file list`);
        }

        const res = json as ApiResponse<FileListResponse>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch file list");
        }

        return res.data || { list: [], pager: { page, pageSize, totalRows: 0, totalPages: 0 } };
    }

    /**
     * 恢复已删除的笔记
     */
    async restoreNote(path: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/note/restore`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore note";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("restoreNote error:", e);
            showSyncNotice("恢复笔记失败");
            return false;
        }
    }

    /**
     * 恢复已删除的文件
     */
    async restoreFile(path: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/file/restore`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore file";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("restoreFile error:", e);
            showSyncNotice("恢复文件失败");
            return false;
        }
    }

    /**
     * 删除文件（移动到回收站）
     */
    async deleteFile(path: string, pathHash?: string): Promise<boolean> {
        const endpoint = `/api/file`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to delete file";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("deleteFile error:", e);
            showSyncNotice("删除文件失败");
            return false;
        }
    }

    /**
     * 清除回收站内容（支持批量和一键清空）
     */
    async clearRecycleBin(type: 'note' | 'file', path?: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = type === 'note' ? '/api/note/recycle-clear' : '/api/file/recycle-clear';

        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify({
                    vault: this.plugin.settings.vault,
                    path: path || "",
                    pathHash: pathHash || ""
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || (path ? "永久删除失败" : "清空回收站失败");
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("clearRecycleBin error:", e);
            showSyncNotice("请求失败，请检查网络");
            return false;
        }
    }

    /**
     * 创建分享链接
     */
    async createShare(path: string, expireAt?: number): Promise<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string } | null> {
        const endpoint = `/api/share`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    path: path,
                    pathHash: hashContent(path),
                    vault: this.plugin.settings.vault,
                    expireAt: expireAt || 0
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to create share";
                showSyncNotice(msg);
                return null;
            }
            const res = json as ApiResponse<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string }>;
            return res.data;
        } catch (e) {
            dumpError("createShare error:", e);
            showSyncNotice("创建分享失败");
            return null;
        }
    }

    /**
     * 查询分享状态
     */
    async getShare(path: string): Promise<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string } | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path)
        });
        const endpoint = `/api/share?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });

            if (status !== 200 || !this.isSuccess(json)) {
                return null;
            }
            const res = json as ApiResponse<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string }>;
            return res.data;
        } catch (e) {
            dumpError("getShare error:", e);
            return null;
        }
    }

    /**
     * 更新分享密码及有效期
     */
    async updateSharePassword(path: string, password?: string, expireAt?: number): Promise<boolean> {
        const endpoint = `/api/share/password`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    path: path,
                    pathHash: hashContent(path),
                    vault: this.plugin.settings.vault,
                    password: password,
                    expireAt: expireAt || 0
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to update password";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("updateSharePassword error:", e);
            showSyncNotice("设置密码失败");
            return false;
        }
    }

    /**
     * 创建或强制重新生成短链接
     */
    async createShortLink(path: string, isForce = false, shareUrl?: string): Promise<string | null> {
        const endpoint = `/api/share/short_link`;
        try {
            const body = {
                path,
                pathHash: hashContent(path),
                vault: this.plugin.settings.vault,
                isForce,
                ...(shareUrl ? { url: shareUrl } : {}),
            };
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify(body)
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to create short link";
                showSyncNotice(msg);
                return null;
            }
            // 根据 Web GUI 逻辑，res.data 直接就是短链接字符串
            const res = json as ApiResponse<string>;
            return res.data || null;
        } catch (e) {
            dumpError("createShortLink error:", e);
            showSyncNotice("生成短链接失败");
            return null;
        }
    }

    /**
     * 取消分享
     */
    async cancelShare(path: string): Promise<boolean> {
        const endpoint = `/api/share`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify({
                    path: path,
                    pathHash: hashContent(path),
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to cancel share";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("cancelShare error:", e);
            showSyncNotice("取消分享失败");
            return false;
        }
    }

    /**
     * 获取当前 vault 所有分享中的笔记路径列表（全量）
     * Get all actively shared note paths for the current vault (full list)
     */
    async getSharePaths(): Promise<string[] | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault
        });
        const endpoint = `/api/notes/share-paths?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, { method: "GET" });
            if (status !== 200 || !this.isSuccess(json)) return null;
            const res = json as ApiResponse<unknown>;
            return Array.isArray(res.data) ? res.data.filter((p): p is string => typeof p === "string") : [];
        } catch (e) {
            dumpError("getSharePaths error:", e);
            return null;
        }
    }

    /**
     * 获取当前用户的所有分享列表（跨 vault）
     */
    async listShares(page = 1, pageSize = 20, sortBy = "created_at", sortOrder = "desc", signal?: AbortSignal): Promise<ShareListResponse> {
        const params = new URLSearchParams({
            page: page.toString(),
            pageSize: pageSize.toString(),
            sort_by: sortBy,
            sort_order: sortOrder
        });
        const endpoint = `/api/shares?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch share list`);
        }

        const res = json as ApiResponse<{ list: ShareListItem[], pager?: Pager }>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch share list");
        }

        return {
            list: res.data?.list || [],
            pager: res.data?.pager || { page, pageSize, totalRows: 0, totalPages: 0 }
        };
    }

    /**
     * 获取当前用户信息
     */
    async getUserInfo(): Promise<UserDTO> {
        const endpoint = `/api/user/info`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            throw new Error(res?.message || "Failed to fetch user info");
        }

        const res = json as ApiResponse<UserDTO>;
        return res.data;
    }

    /**
     * 获取在线客户端列表
     */
    async getWSClients(): Promise<WSClient[]> {
        const endpoint = `/api/admin/ws_clients`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });

            if (status !== 200 || !this.isSuccess(json)) {
                return [];
            }
            const res = json as ApiResponse<WSClient[]>;
            return res.data || [];
        } catch (e) {
            dumpError("getWSClients error:", e);
            return [];
        }
    }

    /**
     * 获取插件侧受限令牌管理列表
     */
    async getPluginTokens(): Promise<PluginTokenListResponse | null> {
        try {
            const { status, json } = await this.request("/api/plugin/tokens", { method: "GET" });
            if (status !== 200 || !this.isSuccess(json)) return null;
            const data = (json as ApiResponse<PluginTokenListResponse>)?.data;
            if (!data || !Array.isArray(data.list)) return null;
            return data;
        } catch (e) {
            dumpError("getPluginTokens error:", e);
            return null;
        }
    }

    /**
     * 编辑插件侧可管理的令牌
     * @returns 成功返回 null，失败返回错误信息
     */
    async updatePluginToken(id: number, payload: PluginTokenUpdatePayload): Promise<string | null> {
        try {
            const { status, json } = await this.request(`/api/plugin/token/${id}`, {
                method: "PUT",
                body: JSON.stringify(payload)
            });
            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                return typeof res?.message === "string" && res.message ? res.message : `HTTP ${status}: Failed to update token`;
            }
            return null;
        } catch (e) {
            dumpError("updatePluginToken error:", e);
            return e instanceof Error ? e.message : String(e);
        }
    }

    /**
     * 吊销插件侧可管理的令牌
     * @returns 成功返回 null，失败返回错误信息
     */
    async revokePluginToken(id: number): Promise<string | null> {
        try {
            const { status, json } = await this.request(`/api/plugin/token/${id}`, { method: "DELETE" });
            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                return typeof res?.message === "string" && res.message ? res.message : `HTTP ${status}: Failed to revoke token`;
            }
            return null;
        } catch (e) {
            dumpError("revokePluginToken error:", e);
            return e instanceof Error ? e.message : String(e);
        }
    }

    /**
     * 获取插件侧令牌访问日志
     */
    async getPluginTokenLogs(id: number, page = 1, pageSize = 10): Promise<{ list: PluginTokenLog[]; totalRows: number }> {
        const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
        try {
            const { status, json } = await this.request(`/api/plugin/token/${id}/logs?${params.toString()}`, { method: "GET" });
            if (status !== 200 || !this.isSuccess(json)) return { list: [], totalRows: 0 };
            const data = (json as ApiResponse<{ list: PluginTokenLog[]; pager?: { totalRows?: number } }>)?.data;
            return { list: data?.list || [], totalRows: data?.pager?.totalRows || 0 };
        } catch (e) {
            dumpError("getPluginTokenLogs error:", e);
            return { list: [], totalRows: 0 };
        }
    }

    /**
     * 获取已存客户端（在线连接 + 同步日志中出现过的客户端）
     * Get stored clients (currently connected clients merged with clients seen in sync logs)
     */
    async getStoredClients(signal?: AbortSignal): Promise<StoredClient[]> {
        const [online, noteClients] = await Promise.all([
            this.getWSClients(),
            this.getNoteClientEntries(signal)
        ]);
        const merged = new Map<string, StoredClient>();
        const keyOf = (name: string) => name.trim().toLowerCase();

        for (const entry of noteClients) {
            const name = (entry.clientName || "").trim();
            if (!name) continue;
            const key = keyOf(name);
            const existing = merged.get(key);
            if (existing) {
                if (!existing.clientType && entry.clientType) existing.clientType = entry.clientType;
                if (!existing.clientVersion && entry.clientVersion) existing.clientVersion = entry.clientVersion;
                if (entry.lastSeen && (!existing.lastSeen || entry.lastSeen > existing.lastSeen)) {
                    existing.lastSeen = entry.lastSeen;
                }
            } else {
                merged.set(key, {
                    clientName: name,
                    clientType: entry.clientType,
                    clientVersion: entry.clientVersion,
                    lastSeen: entry.lastSeen,
                    online: false
                });
            }
        }

        // 管理员接口不可访问时，当前已认证的本机客户端仍是已知的在线客户端
        // When the admin-only endpoint is unavailable, the authenticated local client is still known online
        const localName = this.plugin.websocket?.isAuth ? this.plugin.getClientName().trim() : "";
        if (localName) {
            const key = keyOf(localName);
            const existing = merged.get(key);
            if (existing) {
                existing.online = true;
            } else {
                merged.set(key, {
                    clientName: localName,
                    clientType: CLIENT_TYPE,
                    clientVersion: this.plugin.manifest.version,
                    online: true
                });
            }
        }

        for (const ws of online) {
            const name = (ws.clientName || ws.nickname || "").trim();
            if (!name) continue;
            const key = keyOf(name);
            const existing = merged.get(key);
            if (existing) {
                existing.online = true;
                existing.onlineInfo = ws;
                existing.clientType = ws.clientType || existing.clientType;
                existing.clientVersion = ws.clientVersion || existing.clientVersion;
            } else {
                merged.set(key, {
                    clientName: name,
                    clientType: ws.clientType,
                    clientVersion: ws.clientVersion,
                    online: true,
                    onlineInfo: ws
                });
            }
        }

        const timestamp = (value?: string) => {
            if (!value) return 0;
            const parsed = Date.parse(value);
            return Number.isFinite(parsed) ? parsed : 0;
        };
        return Array.from(merged.values()).sort((a, b) =>
            Number(b.online) - Number(a.online) || timestamp(b.lastSeen) - timestamp(a.lastSeen)
        );
    }

    /**
     * 从笔记列表（含最近编辑客户端字段）收集已存客户端信息
     * Collect known clients from the note list (which carries the latest editor client metadata)
     */
    private async getNoteClientEntries(signal?: AbortSignal): Promise<{
        clientName?: string;
        clientType?: string;
        clientVersion?: string;
        lastSeen?: string;
    }[]> {
        const entries: {
            clientName?: string;
            clientType?: string;
            clientVersion?: string;
            lastSeen?: string;
        }[] = [];
        const pageSize = 100;
        const maxPages = 5;
        const historyTargets: string[] = [];
        for (let page = 1; page <= maxPages; page++) {
            if (signal?.aborted) break;
            try {
                const data = await this.getNoteList(page, pageSize, false, "", signal);
                const list = data?.list || [];
                for (const note of list) {
                    if (historyTargets.length < 12 && note.path) historyTargets.push(note.path);
                    if (!note.clientName) continue;
                    entries.push({
                        clientName: note.clientName,
                        clientType: note.clientType,
                        clientVersion: note.clientVersion,
                        lastSeen: note.updatedAt
                    });
                }
                if (list.length < pageSize || !data?.pager?.totalRows || page * pageSize >= data.pager.totalRows) break;
            } catch (e) {
                if (!signal?.aborted) dumpError("getNoteClientEntries error:", e);
                break;
            }
        }

        // 最近笔记的历史版本中可能记录了不再编辑当前笔记的旧设备
        // Older clients may only appear in recent notes' version histories
        if (historyTargets.length > 0 && !signal?.aborted) {
            const results = await Promise.allSettled(
                historyTargets.map(path => this.getNoteHistoryList(path, 1, 20))
            );
            for (const result of results) {
                if (result.status !== "fulfilled") continue;
                for (const item of result.value.list || []) {
                    if (!item.clientName) continue;
                    entries.push({
                        clientName: item.clientName,
                        clientType: item.clientType,
                        clientVersion: item.clientVersion,
                        lastSeen: item.createdAt
                    });
                }
            }
        }
        return entries;
    }

    /**
     * 测试服务连接（HTTP 健康检查，带超时）
     * Test server connection via HTTP health check with timeout
     */
    async testServerConnection(): Promise<ConnectionTestResult> {
        const base = (this.plugin.runApi || this.plugin.settings.api || "").replace(/\/+$/, "");
        if (!base) return { ok: false, url: "", error: "missing_api" };
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 10000);
        try {
            const { status, json } = await this.request("/api/health", {
                method: "GET",
                noAuth: true,
                signal: controller.signal
            });
            const response = json as ApiResponse<ConnectionTestResult["health"]>;
            const health = response?.data && typeof response.data === "object" ? response.data : undefined;
            if (status >= 200 && status < 300 && this.isSuccess(json) && health?.status !== "unhealthy") {
                return { ok: true, url: base, status, health };
            }
            const error = typeof response?.message === "string" && response.message
                ? response.message
                : undefined;
            return { ok: false, url: base, status, code: response?.code, error, health };
        } catch (e) {
            const aborted = controller.signal.aborted || (e instanceof Error && e.name === "AbortError");
            return {
                ok: false,
                url: base,
                error: aborted ? "timeout" : (e instanceof Error ? e.message : String(e))
            };
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    /**
     * 获取支持记录列表
     */
    async getSupportRecordsPage(page: number = 1, pageSize: number = 15, sortBy: string = "amount", sortOrder: string = "desc"): Promise<{ list: SupportRecord[], pager: SupportPager }> {

        const params = new URLSearchParams({
            page: page.toString(),
            pageSize: pageSize.toString(),
            sortBy: sortBy,
            sortOrder: sortOrder,
            lang: getLocale()
        });

        const endpoint = `/api/support?${params.toString()}`;

        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 2000);

        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET",
                signal: controller.signal
            });

            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch support records`);
            }

            const res = json as ApiResponse<{ list: SupportRecord[], pager: SupportPager }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch support records");
            }

            return {
                list: res.data?.list || [],
                pager: res.data?.pager || { page, pageSize, totalRows: 0 }
            };
        } catch (e) {
            dump("getSupportRecordsPage error:", e);
            throw e;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }
}

/**
 * 扩展 API 服务类以支持回收站功能
 */
