

import { requestUrl } from "obsidian";
import { generateUUID, hashContent, addRandomParam, showSyncNotice, dump, dumpError, nativeFetch, isAllowedRedirect } from "../utils/helpers";
import { CLIENT_TYPE } from "../utils/types";
import { $, getLocale } from "../../i18n/lang";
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
    baseHash?: string;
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
 * Unified HTTP API service class for server requests.
 * 统一的 HTTP API 服务类。
 */
export class HttpApiService {
    async getSettingHead(path: string) {
        const params = new URLSearchParams({ vault: this.plugin.settings.vault, path, pathHash: hashContent(path) });
        const { status, json } = await this.request("/api/setting?" + params.toString(), { method: "GET" });
        const res = json as ApiResponse<{ path: string; content: string; revision: string }>;
        if (status !== 200 || !this.isSuccess(json) || res.data?.path !== path ||
            typeof res.data.content !== "string" || !/^sha256:[0-9a-f]{64}$/.test(res.data.revision)) {
            throw Error($("ui.history.load_failed"));
        }
        return res.data;
    }

    async getSettingHistoryList(path: string, page: number, pageSize: number) {
        const params = new URLSearchParams({ vault: this.plugin.settings.vault, path, pathHash: hashContent(path), page: String(page), pageSize: String(pageSize) });
        const { status, json } = await this.request("/api/setting/histories?" + params.toString(), { method: "GET" });
        const res = json as ApiResponse<{ list: (NoteHistoryItem & { settingId: number })[], pager?: Pager }>;
        if (status !== 200 || !this.isSuccess(json) || !Array.isArray(res.data?.list)) throw new Error($("ui.history.load_failed"));
        const list = res.data.list.map(item => {
            if (item.path !== path || !Number.isSafeInteger(item.settingId) || item.settingId <= 0) throw new Error($("ui.history.load_failed"));
            return { ...item, noteId: item.settingId };
        });
        return { list, totalRows: res.data.pager?.totalRows ?? list.length };
    }

    async getSettingHistoryDetail(id: number): Promise<NoteHistoryDetail> {
        const params = new URLSearchParams({ vault: this.plugin.settings.vault, id: String(id) });
        const { status, json } = await this.request("/api/setting/history?" + params.toString(), { method: "GET" });
        const res = json as ApiResponse<NoteHistoryDetail & { settingId: number }>;
        if (status !== 200 || !this.isSuccess(json) || res.data?.id !== id || typeof res.data.content !== "string") {
            throw new Error($("ui.history.load_failed"));
        }
        return { ...res.data, noteId: res.data.settingId };
    }

    async restoreSettingVersion(historyId: number, baseHash: string): Promise<boolean> {
        if (!/^sha256:[0-9a-f]{64}$/.test(baseHash) || !Number.isSafeInteger(historyId) || historyId <= 0 ||
            !this.plugin.settings.configSyncEnabled || this.plugin.settings.readonlySyncEnabled) return false;
        const { status, json } = await this.request("/api/setting/history/restore", {
            method: "PUT",
            body: JSON.stringify({ vault: this.plugin.settings.vault, historyId, baseHash, clientOpId: generateUUID() }),
        });
        return status === 200 && this.isSuccess(json);
    }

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

    // Older servers may not offer device hints. Avoid probing them on every sync.
    private missingOrigins?: { server: string; until: number };

    async changeOrigins(kind: "note" | "file" | "setting" | "folder", paths: string[]) {
        const server = this.plugin.runApi || this.plugin.settings.api;
        if (this.missingOrigins?.server === server && this.missingOrigins.until > Date.now()) return null;
        const vault = this.plugin.settings.vault;
        const hashes = [...new Set(paths.map(path => hashContent(path)))].join(",");
        const params = new URLSearchParams({ vault, hashes });
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10000);
        try {
            const { status, json } = await this.request(`/api/${kind}/origins?${params.toString()}`, {
                method: "GET", signal: controller.signal
            });
            if (status === 404) this.missingOrigins = { server, until: Date.now() + 300000 };
            const items = (json as ApiResponse<{ items: unknown }> | null)?.data?.items;
            if (status !== 200 || !this.isSuccess(json) || !Array.isArray(items)) return null;
            type Origin = { path: string; clientName: string; action: string };
            return { items: items.filter((item: Partial<Origin> | null): item is Origin =>
                typeof item?.path === "string" && typeof item.clientName === "string" && typeof item.action === "string") };
        } finally {
            window.clearTimeout(timer);
        }
    }
    private static readonly MIRROR_TIMEOUT_MS = 15_000;
    private readonly mirrorUnsupportedEndpoints = new Set<string>();

    /**
     * Creates an HttpApiService instance.
     * 创建 HttpApiService 实例。
     * @param plugin FastSync plugin instance providing settings and runtime state / 提供配置与运行时状态的 FastSync 插件实例
     */
    constructor(private plugin: FastSync) { }

    private mirrorEndpointKey(): string {
        const trimmed = (this.plugin.runApi || this.plugin.settings.api || "").trim().replace(/\/+$/, "");
        if (!trimmed) return "";
        try {
            const parsed = new URL(trimmed);
            if (parsed.origin === "null") return trimmed;
            return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
        } catch {
            return trimmed;
        }
    }

    /** Only accept explicit mirror replies for this vault and domain.
     * 仅接受当前库、当前资源类型的明确镜像响应。
     */
    async mirrorBuckets(kind: "note" | "file", buckets: number[], timeoutMs: number = HttpApiService.MIRROR_TIMEOUT_MS) {
        if (!buckets.length || buckets.some(id => !Number.isInteger(id) || id < 0 || id >= 64)) {
            throw Error("Invalid mirror bucket");
        }
        const endpointKey = this.mirrorEndpointKey();
        if (this.mirrorUnsupportedEndpoints.has(endpointKey)) {
            throw Error("Mirror unavailable");
        }
        const vault = this.plugin.settings.vault;
        const query = new URLSearchParams({ vault, mirror: "1", buckets: buckets.join(",") });
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
        let status: number;
        let json: unknown;
        try {
            const res = await this.request(`/api/${kind}s?${query.toString()}`, {
                method: "GET",
                signal: controller.signal,
            });
            if (controller.signal.aborted) {
                throw Error("Mirror request timeout");
            }
            status = res.status;
            json = res.json;
        } finally {
            window.clearTimeout(timeoutId);
        }
        type Item = { path: string; contentHash: string; revision: number; size: number };
        const data = (json as ApiResponse<{ mirror?: number; vault?: string; kind?: string; items?: unknown }> | null)?.data;
        // Back off for the rest of this session when talking to a legacy server that ignores
        // mirror=1 (HTTP 200 without mirror: 1) or explicitly does not support the endpoint.
        // 当服务端为旧版本（忽略 mirror=1 返回普通 HTTP 200）或返回不支持的状态码时，本次会话退避不再重复请求。
        const unsupportedStatus = status === 404 || status === 405 || status === 501;
        const legacyOk = status === 200 && this.isSuccess(json) && data?.mirror !== 1;
        if (unsupportedStatus || legacyOk) {
            this.mirrorUnsupportedEndpoints.add(endpointKey);
            throw Error("Mirror unavailable");
        }
        if (status !== 200 || !this.isSuccess(json) || data?.mirror !== 1 || data.vault !== vault ||
            data.kind !== kind || !Array.isArray(data.items)) {
            throw Error("Mirror unavailable");
        }
        const items: Item[] = [];
        const seen = new Set<string>();
        for (const rawRow of data.items as unknown[]) {
            if (!rawRow || typeof rawRow !== "object") continue;
            const row = rawRow as Partial<Item>;
            if (typeof row.path !== "string" || !row.path || seen.has(row.path) ||
                typeof row.contentHash !== "string" || !row.contentHash ||
                typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
                typeof row.size !== "number" || !Number.isSafeInteger(row.size) || row.size < 0) {
                continue;
            }
            seen.add(row.path);
            items.push({
                path: row.path,
                contentHash: row.contentHash,
                revision: row.revision,
                size: row.size,
            });
        }
        return items;
    }

    /**
     * Checks whether the API response indicates success (`code > 0 && code < 300`).
     * 判断响应是否成功（`code > 0 && code < 300`）。
     * @param json Parsed JSON response body / 解析后的 JSON 响应体
     * @returns True if the business status code indicates success / 若业务状态码表示成功则返回 true
     */
    private isSuccess(json: unknown): boolean {
        const res = json as ApiResponse;
        return !!(res && res.code > 0 && res.code < 300);
    }

    /**
     * Probes API redirects and updates the runtime `runApi` base URL.
     * Should be called after plugin load, after saving settings, and before starting WebSocket.
     * 探测 API 跳转情况并同步更新运行时的 `runApi`。
     * 该方法应在插件加载、配置保存后、WebSocket 启动前调用。
     * @param targetUrl Optional URL to probe; defaults to `settings.api` / 可选的探测目标地址，默认使用 `settings.api`
     * @returns True if the server health endpoint responds as reachable / 若服务端健康检查接口可达则返回 true
     * @example
     * ```ts
     * const reachable = await plugin.httpApi.probeApiRedirect("https://sync.example.com");
     * ```
     */
    async probeApiRedirect(targetUrl?: string): Promise<boolean> {
        const urlToProbe = targetUrl || this.plugin.settings.api;
        if (!urlToProbe) return false;

        const base = urlToProbe.replace(/\/+$/, "");

        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 10000);

        try {
            // If auto-redirect detection is disabled, use the standard request for health checking
            // 如果未开启自动重定向检测，使用标准请求检查健康状态
            if (!this.plugin.settings.autoRedirectEnabled) {
                try {
                    const { status } = await this.request("/api/health", { method: "GET", signal: controller.signal, noAuth: true });
                    // 2xx indicates healthy; 404 indicates a legacy server (connection still allowed)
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

            // Auto-redirect detection enabled: probe with fetch to capture final URL after 301/302
            // 开启了自动重定向检测：使用 fetch 探测以获取 301/302 后的最终路径
            const res = await nativeFetch(probeUrl, {
                method: 'GET',
                redirect: 'follow',
                signal: controller.signal,
            });
            if (res.url) {
                dump("probeApiRedirect", res.url);
                const healthIndex = res.url.indexOf("/api/health");
                if (healthIndex !== -1 && isAllowedRedirect(probeUrl, res.url, this.plugin.settings.allowedRedirectDomains)) {
                    const newBase = res.url.substring(0, healthIndex).replace(/\/+$/, "");
                    this.plugin.updateRuntimeApi(newBase);
                } else {
                    this.plugin.updateRuntimeApi(base);
                }
            }

            // Further validate business status code if the response is JSON
            // 进一步校验业务状态码（若返回的是 JSON）
            try {
                const json = (await res.clone().json()) as ApiResponse<unknown>;
                return (res.ok || res.status === 404) && (res.status === 404 || this.isSuccess(json));
            } catch {
                // Fall back to HTTP status code when the response is not JSON
                // 如果不是 JSON，回退到 HTTP 状态码判断
                return res.ok || res.status === 404;
            }
        } catch (e) {
            // Even on failure, ensure runApi has a fallback value (the probed base)
            // 即使失败，也确保 runApi 有值（回退到探测的 base）
            dumpError("probeApiRedirect error/timeout:", e);
            this.plugin.updateRuntimeApi(base);
            return false;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    /**
     * Triggers an automatic server upgrade via `GET /api/admin/upgrade`.
     * 调用 `/api/admin/upgrade` 触发服务端自动升级。
     * @param version Target server version tag, defaults to `"latest"` / 目标服务端版本标签，默认为 `"latest"`
     * @returns True if the upgrade request succeeded / 若升级请求成功则返回 true
     * @example
     * ```ts
     * const started = await plugin.httpApi.adminUpgrade("latest");
     * ```
     */
    async adminUpgrade(version: string = "latest"): Promise<boolean> {
        const endpoint = `/api/admin/upgrade?version=${version}`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });
            const ok = status === 200 && this.isSuccess(json);
            if (ok) this.mirrorUnsupportedEndpoints.clear();
            return ok;
        } catch (e) {
            dumpError("adminUpgrade error:", e);
            return false;
        }
    }

    /**
     * Checks whether the current user has administrator privileges via `GET /api/admin/check`.
     * 通过 `GET /api/admin/check` 检查当前用户是否具有管理员权限。
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns True if the user is an administrator / 若当前用户为管理员则返回 true
     * @example
     * ```ts
     * const isAdmin = await plugin.httpApi.checkAdmin();
     * ```
     */
    async checkAdmin(signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/admin/check`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET",
                signal
            });
            // Per the API payload structure, isAdmin resides inside data
            // 根据接口返回结构，isAdmin 位于 data 中
            const res = json as ApiResponse<{ isAdmin: boolean }>;
            return status === 200 && res.data?.isAdmin === true;
        } catch (e) {
            dumpError("checkAdmin error:", e);
            return false;
        }
    }

    /**
     * Performs a lightweight health check probe (used for polling after upgrades).
     * 简单的健康检查探测（用于升级后的轮询）。
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns True if the server returns 2xx or 404 (legacy server) / 若服务端返回 2xx 或 404（旧版服务端）则返回 true
     * @example
     * ```ts
     * const healthy = await plugin.httpApi.checkHealth();
     * ```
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
     * Sends an HTTP request with automatic network library selection (`requestUrl` or `fetch`).
     * 内部通用请求方法，支持网络库切换（`requestUrl` 或 `fetch`）。
     * @param endpoint Relative API endpoint path (e.g., `/api/notes`, excluding host) / 接口相对路径（如 `/api/notes`，不包含主机名）
     * @param options Request configuration including method, headers, body, signal, and auth toggle / 请求配置（方法、请求头、请求体、中止信号及是否跳过鉴权）
     * @returns Response status code, parsed JSON payload, and final URL / 响应状态码、解析后的 JSON 数据及最终 URL
     */
    private async request(endpoint: string, options: { method: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal, noAuth?: boolean }): Promise<{ status: number, json: unknown, finalUrl: string }> {
        const networkLibrary = this.plugin.settings.networkLibrary;
        // Use runApi as the base URL
        // 使用 runApi 作为基准
        const base = (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const url = addRandomParam(base + endpoint);

        // Normalize default headers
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
                    // Ignore JSON parse errors for non-JSON responses (e.g. HTML 404 from reverse proxies)
                    // 忽略非 JSON 响应体的解析错误（如反向代理返回的 HTML 404）
                }
                return {
                    status: response.status,
                    json,
                    finalUrl: (response as unknown as { url?: string }).url || url
                };
            });

            if (options.signal) {
                const timeoutPromise = new Promise<{ status: number, json: unknown, finalUrl: string }>((_, reject) => {
                    options.signal!.addEventListener('abort', () => reject(new Error('Network request timeout')));
                    if (options.signal!.aborted) reject(new Error('Network request timeout'));
                });
                return await Promise.race([requestPromise, timeoutPromise]);
            }

            return await requestPromise;
        } else {
            const fetchOptions: RequestInit = {
                method: options.method,
                headers: headers,
                body: options.body,
                redirect: "follow",
                signal: options.signal
            };
            const res = await nativeFetch(url, fetchOptions);
            let json: unknown = null;
            try {
                json = await res.json();
            } catch {
                // Ignore JSON parse errors for non-JSON responses
                // 忽略非 JSON 响应体的解析错误
            }

            if (res.url && res.url !== url) {
                try {
                    if (!isAllowedRedirect(url, res.url, this.plugin.settings.allowedRedirectDomains)) {
                        throw new Error(`Unsafe cross-domain redirect blocked. The destination domain "${new URL(res.url).hostname}" is not in your allowed redirect list. Please add it to the allowed list in settings if you trust it.`);
                    } else {
                        const apiIndex = res.url.indexOf("/api/");
                        if (apiIndex !== -1) {
                            const newBase = res.url.substring(0, apiIndex).replace(/\/+$/, "");
                            this.plugin.updateRuntimeApi(newBase);
                        }
                    }
                } catch (e) {
                    dumpError("Redirect origin check error:", e);
                    throw e;
                }
            }

            return {
                status: res.status,
                json: json,
                finalUrl: res.url
            };
        }
    }

    /**
     * Fetches the paginated history list for a note.
     * 获取笔记历史列表。
     * @param path Vault-relative note path / 库相对笔记路径
     * @param page 1-based page number / 页码（从 1 开始）
     * @param pageSize Number of records per page / 每页记录数
     * @returns History items and total row count / 历史记录列表与总条数
     * @example
     * ```ts
     * const { list, totalRows } = await plugin.httpApi.getNoteHistoryList("Notes/daily.md", 1, 20);
     * ```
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
                throw new Error($("ui.status.no_connection"), { cause: e });
            }
            throw e;
        }
    }

    /**
     * Fetches the detail and diff payload of a note history revision.
     * 获取笔记历史详情。
     * @param id History revision ID / 历史版本记录 ID
     * @returns Full note history detail including content and diffs / 包含正文与差异信息的历史详情
     * @example
     * ```ts
     * const detail = await plugin.httpApi.getNoteHistoryDetail(42);
     * ```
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
     * Restores a note to the specified historical revision.
     * 恢复笔记到指定的历史版本。
     * @param historyId History revision ID to restore / 要恢复的历史版本 ID
     * @returns True if the restoration succeeded / 若恢复成功则返回 true
     * @example
     * ```ts
     * const ok = await plugin.httpApi.restoreNoteVersion(42);
     * ```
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
            showSyncNotice($("ui.notice.restore_version_failed"));
            return false;
        }
    }

    /**
     * Fetches remote file metadata (used to verify state before deleting locally).
     * 获取服务端文件信息（用于在删除本地文件前核对状态）。
     * @param path Vault-relative file path / 库相对文件路径
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns Remote file metadata / 远端文件元数据信息
     * @example
     * ```ts
     * const info = await plugin.httpApi.getFileInfo("attachments/report.pdf");
     * ```
     */
    async getFileInfo(path: string, signal?: AbortSignal): Promise<FileInfoResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path).toString(),
            isRecycle: "false"
        });

        const endpoint = `/api/file/info?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            throw new Error(res?.message || `HTTP ${status}: Failed to fetch file info`);
        }

        const res = json as ApiResponse<FileInfoResponse>;
        return res.data;
    }

    /**
     * Fetches a paginated list of notes (supports recycle bin mode).
     * 获取笔记列表（支持回收站模式）。
     * @param page 1-based page number / 页码（从 1 开始）
     * @param pageSize Number of items per page / 每页条数
     * @param isRecycle Whether to query the recycle bin / 是否查询回收站
     * @param keyword Optional search keyword filter / 可选的搜索关键词
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns Paginated note list response / 分页后的笔记列表响应
     * @example
     * ```ts
     * const notes = await plugin.httpApi.getNoteList(1, 20, false, "meeting");
     * ```
     */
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
     * Fetches a paginated list of files/attachments (supports recycle bin mode).
     * 获取文件列表（支持回收站模式）。
     * @param page 1-based page number / 页码（从 1 开始）
     * @param pageSize Number of items per page / 每页条数
     * @param isRecycle Whether to query the recycle bin / 是否查询回收站
     * @param keyword Optional search keyword filter / 可选的搜索关键词
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns Paginated file list response / 分页后的文件列表响应
     * @example
     * ```ts
     * const files = await plugin.httpApi.getFileList(1, 20, true);
     * ```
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
     * Restores a deleted note from the recycle bin.
     * 恢复已删除的笔记。
     * @param path Vault-relative note path / 库相对笔记路径
     * @param pathHash Optional precomputed path hash / 可选的预计算路径哈希
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns True if the note was restored / 若笔记恢复成功则返回 true
     * @example
     * ```ts
     * const ok = await plugin.httpApi.restoreNote("Notes/deleted.md");
     * ```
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
            showSyncNotice($("ui.notice.restore_note_failed"));
            return false;
        }
    }

    /**
     * Restores a deleted file from the recycle bin.
     * 恢复已删除的文件。
     * @param path Vault-relative file path / 库相对文件路径
     * @param pathHash Optional precomputed path hash / 可选的预计算路径哈希
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns True if the file was restored / 若文件恢复成功则返回 true
     * @example
     * ```ts
     * const ok = await plugin.httpApi.restoreFile("attachments/image.png");
     * ```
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
            showSyncNotice($("ui.notice.restore_file_failed"));
            return false;
        }
    }

    /**
     * Deletes a file on the server (moves it to the recycle bin).
     * 删除文件（移动到回收站）。
     * @param path Vault-relative file path / 库相对文件路径
     * @param pathHash Optional precomputed path hash / 可选的预计算路径哈希
     * @returns True if the file was moved to the recycle bin / 若文件成功移入回收站则返回 true
     * @example
     * ```ts
     * const ok = await plugin.httpApi.deleteFile("attachments/old.png");
     * ```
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
            showSyncNotice($("ui.notice.delete_file_failed"));
            return false;
        }
    }

    /**
     * Permanently deletes a specific item or clears the entire recycle bin.
     * 清除回收站内容（支持单条永久删除和一键清空）。
     * @param type Resource type (`'note'` or `'file'`) / 资源类型（`'note'` 或 `'file'`）
     * @param path Optional vault-relative path to permanently delete a single item / 可选的库相对路径，用于永久删除单项
     * @param pathHash Optional precomputed path hash / 可选的预计算路径哈希
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns True if the operation succeeded / 若清理操作成功则返回 true
     * @example
     * ```ts
     * const cleared = await plugin.httpApi.clearRecycleBin("note");
     * ```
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
                const msg = res?.message || (path ? $("ui.notice.permanent_delete_failed") : $("ui.notice.clear_recycle_bin_failed"));
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("clearRecycleBin error:", e);
            showSyncNotice($("ui.status.no_connection"));
            return false;
        }
    }

    /**
     * Creates a share link for a note.
     * 创建分享链接。
     * @param path Vault-relative note path / 库相对笔记路径
     * @param expireAt Optional expiration Unix timestamp (`0` means never expire) / 可选的过期时间戳（`0` 表示永不过期）
     * @returns Share metadata or `null` on failure / 分享元数据，失败时返回 `null`
     * @example
     * ```ts
     * const share = await plugin.httpApi.createShare("Notes/public.md", 0);
     * ```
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
            showSyncNotice($("ui.notice.create_share_failed"));
            return null;
        }
    }

    /**
     * Queries the current share status of a note.
     * 查询分享状态。
     * @param path Vault-relative note path / 库相对笔记路径
     * @returns Share metadata if active, otherwise `null` / 若存在有效分享则返回元数据，否则返回 `null`
     * @example
     * ```ts
     * const share = await plugin.httpApi.getShare("Notes/public.md");
     * ```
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
     * Updates the password and expiration time of a note share.
     * 更新分享密码及有效期。
     * @param path Vault-relative note path / 库相对笔记路径
     * @param password Optional share password (omit or empty to clear) / 可选的分享密码
     * @param expireAt Optional expiration Unix timestamp (`0` means never expire) / 可选的过期时间戳（`0` 表示永不过期）
     * @returns True if the share settings were updated / 若更新成功则返回 true
     * @example
     * ```ts
     * const updated = await plugin.httpApi.updateSharePassword("Notes/public.md", "secret123", 0);
     * ```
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
            showSyncNotice($("ui.notice.set_password_failed"));
            return false;
        }
    }

    /**
     * Creates or forcefully regenerates a short link for a shared note.
     * 创建或强制重新生成短链接。
     * @param path Vault-relative note path / 库相对笔记路径
     * @param isForce Whether to force regenerating a new short link / 是否强制重新生成短链接
     * @param shareUrl Optional full share URL override / 可选的完整分享链接地址
     * @returns Short link string or `null` on failure / 短链接字符串，失败时返回 `null`
     * @example
     * ```ts
     * const shortUrl = await plugin.httpApi.createShortLink("Notes/public.md", false);
     * ```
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
            // Per the Web GUI contract, res.data is directly the short link string
            // 根据 Web GUI 逻辑，res.data 直接就是短链接字符串
            const res = json as ApiResponse<string>;
            return res.data || null;
        } catch (e) {
            dumpError("createShortLink error:", e);
            showSyncNotice($("ui.notice.generate_short_link_failed"));
            return null;
        }
    }

    /**
     * Cancels sharing for a note.
     * 取消分享。
     * @param path Vault-relative note path / 库相对笔记路径
     * @returns True if the share was cancelled / 若取消分享成功则返回 true
     * @example
     * ```ts
     * const ok = await plugin.httpApi.cancelShare("Notes/public.md");
     * ```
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
            showSyncNotice($("ui.notice.cancel_share_failed"));
            return false;
        }
    }

    /**
     * Fetches all actively shared note paths for the current vault (full list).
     * 获取当前 vault 所有分享中的笔记路径列表（全量）。
     * @returns Array of vault-relative shared note paths, or `null` on failure / 分享中的库相对路径数组，失败时返回 `null`
     * @example
     * ```ts
     * const paths = await plugin.httpApi.getSharePaths();
     * ```
     */
    async getSharePaths(): Promise<string[] | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault
        });
        const endpoint = `/api/notes/share-paths?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, { method: "GET" });
            if (status !== 200 || !this.isSuccess(json)) return null;
            const res = json as ApiResponse<string[]>;
            return res.data || [];
        } catch (e) {
            dumpError("getSharePaths error:", e);
            return null;
        }
    }

    /**
     * Fetches a paginated list of all shares owned by the current user across vaults.
     * 获取当前用户的所有分享列表（跨 vault）。
     * @param page 1-based page number / 页码（从 1 开始）
     * @param pageSize Number of items per page / 每页条数
     * @param sortBy Field name to sort by / 排序字段名
     * @param sortOrder Sort direction (`"asc"` or `"desc"`) / 排序方向（`"asc"` 或 `"desc"`）
     * @param signal Optional AbortSignal to cancel the request / 可选的中止信号，用于取消请求
     * @returns Paginated share list response / 分页后的分享列表响应
     * @example
     * ```ts
     * const shares = await plugin.httpApi.listShares(1, 20, "created_at", "desc");
     * ```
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
     * Fetches the authenticated user's profile information.
     * 获取当前用户信息。
     * @returns User profile DTO / 当前用户信息 DTO
     * @example
     * ```ts
     * const user = await plugin.httpApi.getUserInfo();
     * ```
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
     * Fetches the list of online WebSocket clients (admin endpoint).
     * 获取在线客户端列表（管理员接口）。
     * @returns Array of connected WebSocket clients / 在线 WebSocket 客户端列表
     * @example
     * ```ts
     * const clients = await plugin.httpApi.getWSClients();
     * ```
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
     * Fetches a paginated list of sponsor/support records.
     * 获取支持记录列表。
     * @param page 1-based page number / 页码（从 1 开始）
     * @param pageSize Number of records per page / 每页记录数
     * @param sortBy Field name to sort by / 排序字段名
     * @param sortOrder Sort direction (`"asc"` or `"desc"`) / 排序方向（`"asc"` 或 `"desc"`）
     * @returns Paginated support records and pager metadata / 分页后的支持记录与分页信息
     * @example
     * ```ts
     * const { list, pager } = await plugin.httpApi.getSupportRecordsPage(1, 15, "amount", "desc");
     * ```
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
 * Extended API service declarations for recycle bin features.
 * 扩展 API 服务类以支持回收站功能。
 */
