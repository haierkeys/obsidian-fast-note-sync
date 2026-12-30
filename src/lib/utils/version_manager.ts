import { normalizePath } from "obsidian";
import { unzipSync } from "fflate";

import type { UpgradePresentation } from "../../views/upgrade-progress";
import type { ServerUpgradeStatus } from "../api/http_api_service";
import { downloadUpgradeAsset, type UpgradeProgressCallback } from "./upgrade_download";
import { dump, getPluginDir, isVersionNew, showSyncNotice } from "./helpers";
import { AppWithInternal } from "./types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

const UPSTREAM_PLUGIN_REPO = "haierkeys/obsidian-fast-note-sync";
const PLUGIN_VERSION_REGEX = /^v?\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/;

function checkUpgradeAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Upgrade aborted.");
}

function isNonRetryableUpgradeError(err: unknown): boolean {
    return typeof err === "object" && err !== null && (err as { nonRetryable?: unknown }).nonRetryable === true;
}

function extractResponseBytes(res: { arrayBuffer?: ArrayBuffer; text?: string }): Uint8Array | null {
    if (res.arrayBuffer && res.arrayBuffer.byteLength > 0) {
        return new Uint8Array(res.arrayBuffer);
    }
    if (typeof res.text === "string" && res.text.length > 0) {
        return new TextEncoder().encode(res.text);
    }
    return null;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : new Uint8Array(bytes).buffer;
}

function validateAndNormalizeManifest(bytes: Uint8Array, installedPluginId?: string): Uint8Array {
    if (!bytes || bytes.byteLength === 0) {
        throw new Error("Downloaded manifest.json is empty.");
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error("Downloaded manifest.json is not valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Downloaded manifest.json must be a JSON object.");
    }
    const manifestObj = parsed as Record<string, unknown>;
    if (typeof manifestObj.version !== "string" || !manifestObj.version.trim()) {
        throw new Error("Downloaded manifest.json is missing a valid version.");
    }
    const targetId = typeof installedPluginId === "string" ? installedPluginId.trim() : "";
    if (targetId && manifestObj.id !== targetId) {
        manifestObj.id = targetId;
        return new TextEncoder().encode(JSON.stringify(manifestObj, null, "\t") + "\n");
    }
    return bytes;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("Upgrade aborted."));
            return;
        }
        const onAbort = () => {
            window.clearTimeout(timerId);
            reject(new Error("Upgrade aborted."));
        };
        const timerId = window.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}


/**
 * Manages plugin/server version checks, upgrade metadata, and in-place upgrades.
 * 版本提示与自动升级管理器，负责版本比对、元数据更新及在线升级。
 */
export class VersionManager {
    readonly upgradeDialogs = new Set<UpgradePresentation>();
    private installingPlugin = false;
    /**
     * Initializes the version manager and immediately reconciles stale upgrade badges.
     * 初始化版本管理器并立即校验与清洗过期的新版本标记。
     *
     * @param plugin FastSync plugin instance / FastSync 插件实例
     */
    constructor(private plugin: FastSync) {
        // Validate and clean version tags immediately on instantiation so upgrade badges clear after reload.
        // 在实例化时立即对版本进行校验与清洗，确保插件升级重载后红点能第一时间消除。
        this.validateAndRefreshTags();
    }

    /**
     * Checks whether a newer plugin version is available compared to the running manifest version.
     * 判断插件是否有新版本（直接与本地当前运行的版本做实时比对）。
     *
     * @returns True if a newer plugin version is available / 若有更新的插件版本则返回 true
     * @example
     * ```ts
     * const pluginOutdated = plugin.versionManager.isPluginNew();
     * ```
     */
    public isPluginNew(): boolean {
        const current = this.plugin.manifest.version;
        const latest = this.plugin.localStorageManager.getMetadata("pluginVersionNewName") as string;
        return !!(latest && isVersionNew(current, latest));
    }

    /**
     * Checks whether a newer server version is available compared to the recorded server version.
     * 判断服务端是否有新版本（直接与当前记录的服务端运行版本做实时比对）。
     *
     * @returns True if a newer server version is available / 若有更新的服务端版本则返回 true
     * @example
     * ```ts
     * const serverOutdated = plugin.versionManager.isServerNew();
     * ```
     */
    public isServerNew(): boolean {
        const current = this.plugin.localStorageManager.getMetadata("serverVersion") as string;
        const latest = this.plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        return !!(current && latest && isVersionNew(current, latest));
    }

    /**
     * Checks whether either the plugin or the server has an available update (drives global upgrade badges).
     * 判断插件或服务端是否有任意一个新版本（用于控制全局红点/气泡）。
     *
     * @returns True if any update is available / 若插件或服务端任一有更新则返回 true
     * @example
     * ```ts
     * const showBadge = plugin.versionManager.hasNewVersion();
     * ```
     */
    public hasNewVersion(): boolean {
        return this.isPluginNew() || this.isServerNew();
    }

    /**
     * Validates stored version tags against current versions and clears stale `isNew` flags.
     * 校验当前版本与最新版本并自动修正（清除）不必要的新版本标记。
     *
     * @example
     * ```ts
     * plugin.versionManager.validateAndRefreshTags();
     * ```
     */
    public validateAndRefreshTags(): void {
        const plugin = this.plugin;
        const pluginCurrent = plugin.manifest.version;
        const pluginLatest = plugin.localStorageManager.getMetadata("pluginVersionNewName") as string;
        if (pluginLatest && !isVersionNew(pluginCurrent, pluginLatest)) {
            plugin.localStorageManager.setMetadata("pluginVersionIsNew", false);
        }

        const serverCurrent = plugin.localStorageManager.getMetadata("serverVersion") as string;
        const serverLatest = plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        if (serverCurrent && serverLatest && !isVersionNew(serverCurrent, serverLatest)) {
            plugin.localStorageManager.setMetadata("serverVersionIsNew", false);
        }

        dump(pluginCurrent, pluginLatest, serverCurrent, serverLatest);
    }

    /**
     * Returns all stored metadata for both current and latest plugin/server versions.
     * 获取当前及最新版本的所有元数据信息。
     *
     * @returns Version metadata snapshot for plugin and server / 包含插件与服务端版本信息的对象
     * @example
     * ```ts
     * const info = plugin.versionManager.getVersionData();
     * ```
     */
    public getVersionData() {
        const plugin = this.plugin;
        // Parse intermediate version history lists.
        // 获取中间版本历史记录。
        const parseHistory = (key: 'pluginVersionHistory' | 'serverVersionHistory') => {
            const raw = plugin.localStorageManager.getMetadata(key) as string;
            if (!raw) return [];
            try {
                return JSON.parse(raw) as unknown[];
            } catch {
                return [];
            }
        };
        return {
            plugin: {
                current: plugin.manifest.version,
                latest: plugin.localStorageManager.getMetadata("pluginVersionNewName") as string,
                isNew: this.isPluginNew(),
                newChangelog: plugin.localStorageManager.getMetadata("pluginVersionNewChangelogContent") as string,
                currentChangelog: plugin.localStorageManager.getMetadata("pluginVersionChangelogContent") as string,
                link: plugin.localStorageManager.getMetadata("pluginVersionNewLink") as string,
                history: parseHistory("pluginVersionHistory") as { version: string; changelogContent: string }[],
            },
            server: {
                current: plugin.localStorageManager.getMetadata("serverVersion") as string,
                latest: plugin.localStorageManager.getMetadata("serverVersionNewName") as string,
                isNew: this.isServerNew(),
                newChangelog: plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent") as string,
                currentChangelog: plugin.localStorageManager.getMetadata("serverVersionChangelogContent") as string,
                baseChangelog: plugin.localStorageManager.getMetadata("serverChangelog") as string,
                link: plugin.localStorageManager.getMetadata("serverVersionNewLink") as string,
                history: parseHistory("serverVersionHistory") as { version: string; changelogContent: string }[],
            }
        };
    }

    /**
     * Updates and persists version metadata received from a WebSocket `ClientInfo` message.
     * 更新并保存从 WebSocket `ClientInfo` 消息中接收到的版本信息。
     *
     * @param data Server push payload / 服务端下发的推送对象
     * @example
     * ```ts
     * plugin.versionManager.updateFromClientInfo(payload);
     * ```
     */
    public updateFromClientInfo(data: Record<string, unknown>) {
        if (!data) return;
        const plugin = this.plugin;

        if (typeof data.syncUpChunkNum === 'number') {
            plugin.syncState.syncUpChunkNum = data.syncUpChunkNum;
        }
        if (typeof data.syncDownChunkNum === 'number') {
            plugin.syncState.syncDownChunkNum = data.syncDownChunkNum;
        }
        // Fallback path (design §5.1/S1): ClientInfo response also carries window params for idempotent
        // overwrite by the legacy handshake flow or an admin-side config broadcast; on pv2 connections
        // this simply re-applies the same value already written from the auth negotiation block.
        // 兜底路径（设计稿 §5.1/S1）：ClientInfo 响应同样携带窗口参数，供旧握手流程或后台改配置后
        // 广播时幂等覆盖；pv2 连接下 auth 协商块已经写过一次，这里再次覆盖为同一值，无副作用。
        if (typeof data.pipelineWindowUp === 'number') {
            plugin.syncState.pipelineWindowUp = data.pipelineWindowUp;
        }
        if (typeof data.pipelineWindowDown === 'number') {
            plugin.syncState.pipelineWindowDown = data.pipelineWindowDown;
        }

        // Update server version metadata.
        // 针对服务端版本。
        const serverCurrent = (plugin.localStorageManager.getMetadata("serverVersion") as string) || "";
        const serverLatest = (data.versionNewName || data.version) as string;
        const serverIsNew = (data.versionIsNew ?? plugin.localStorageManager.getMetadata("serverVersionIsNew")) && isVersionNew(serverCurrent, serverLatest);
        plugin.localStorageManager.setMetadata("serverVersionIsNew", serverIsNew);
        plugin.localStorageManager.setMetadata("serverVersionNewName", data.versionNewName ?? plugin.localStorageManager.getMetadata("serverVersionNewName"));
        plugin.localStorageManager.setMetadata("serverVersionNewLink", data.versionNewLink ?? plugin.localStorageManager.getMetadata("serverVersionNewLink"));
        plugin.localStorageManager.setMetadata("serverVersionNewChangelogContent", data.versionNewChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent"));
        plugin.localStorageManager.setMetadata("serverVersionChangelogContent", data.versionChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionChangelogContent"));
        // Save server intermediate version history.
        // 保存服务端中间版本历史。
        if (data.versionHistory !== undefined) {
            plugin.localStorageManager.setMetadata("serverVersionHistory", JSON.stringify(data.versionHistory || []));
        }

        // Update plugin version metadata.
        // 针对插件版本。
        const pluginCurrent = plugin.manifest.version;
        const pluginLatest = data.pluginVersionNewName as string;
        const pluginIsNew = (data.pluginVersionIsNew ?? plugin.localStorageManager.getMetadata("pluginVersionIsNew")) && isVersionNew(pluginCurrent, pluginLatest);
        plugin.localStorageManager.setMetadata("pluginVersionIsNew", pluginIsNew);
        plugin.localStorageManager.setMetadata("pluginVersionNewName", data.pluginVersionNewName ?? plugin.localStorageManager.getMetadata("pluginVersionNewName"));
        plugin.localStorageManager.setMetadata("pluginVersionNewLink", data.pluginVersionNewLink ?? plugin.localStorageManager.getMetadata("pluginVersionNewLink"));
        plugin.localStorageManager.setMetadata("pluginVersionNewChangelogContent", data.pluginVersionNewChangelogContent ?? plugin.localStorageManager.getMetadata("pluginVersionNewChangelogContent"));
        plugin.localStorageManager.setMetadata("pluginVersionChangelogContent", data.pluginVersionChangelogContent ?? plugin.localStorageManager.getMetadata("pluginVersionChangelogContent"));
        // Save plugin intermediate version history.
        // 保存插件中间版本历史。
        if (data.pluginVersionHistory !== undefined) {
            plugin.localStorageManager.setMetadata("pluginVersionHistory", JSON.stringify(data.pluginVersionHistory || []));
        }

        plugin.menuManager?.refreshUpgradeBadge();
    }

    private stageZipFiles(
        arrayBuffer: ArrayBuffer,
        pluginDir: string,
        installedPluginId: string | undefined,
        signal?: AbortSignal
    ): Array<{ relativePath: string; bytes: Uint8Array }> {
        dump("Loading zip archive...");
        const unzipped = unzipSync(new Uint8Array(arrayBuffer));
        if (signal?.aborted) throw new Error("Upgrade aborted.");

        // Auto-detect root prefix by locating `manifest.json`.
        // 自动检测根目录前缀（寻找 `manifest.json` 所在位置）。
        let rootPrefix = "";
        const fileNames = Object.keys(unzipped);
        const manifestFile = fileNames.find(f => f === "manifest.json" || f.endsWith("/manifest.json"));
        if (manifestFile) {
            rootPrefix = manifestFile.slice(0, manifestFile.length - "manifest.json".length);
            if (rootPrefix) dump(`Detected root prefix in zip: "${rootPrefix}"`);
        }

        const files = Object.entries(unzipped).filter(([name]) => !name.endsWith("/") && name.startsWith(rootPrefix));
        dump(`Zip file contains ${files.length} valid items`);

        const normalizedPluginDir = normalizePath(pluginDir);
        const staged: Array<{ relativePath: string; bytes: Uint8Array }> = [];

        for (const [realFilename, content] of files) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");

            // Strip detected prefix to obtain the relative destination path.
            // 剔除前缀获取相对路径。
            const relativeFilename = realFilename.substring(rootPrefix.length);
            if (!relativeFilename) continue;

            // Guard against Zip Slip path traversal attacks.
            // Zip Slip 目录穿越安全校验：拒绝反斜杠、前导斜杠、盘符冒号及 ./.. 空段。
            if (
                relativeFilename.includes("\\") ||
                relativeFilename.startsWith("/") ||
                relativeFilename.includes(":") ||
                relativeFilename.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
            ) {
                throw new Error(`Zip Slip path traversal attempt blocked: "${relativeFilename}"`);
            }

            const targetPath = `${pluginDir}/${relativeFilename}`;
            const normalizedTargetPath = normalizePath(targetPath);
            if (!normalizedTargetPath.startsWith(normalizedPluginDir + "/")) {
                throw new Error(`Zip Slip path traversal attempt blocked: "${relativeFilename}"`);
            }

            let fileBytes: Uint8Array = content;
            if (relativeFilename === "manifest.json") {
                fileBytes = validateAndNormalizeManifest(content, installedPluginId);
            } else if (relativeFilename === "main.js" && content.byteLength === 0) {
                throw new Error("Downloaded main.js is empty.");
            }
            staged.push({ relativePath: relativeFilename, bytes: fileBytes });
        }

        if (staged.length === 0) {
            throw new Error("Downloaded archive contains no valid plugin files.");
        }
        const hasManifest = staged.some(f => f.relativePath === "manifest.json");
        const hasMain = staged.some(f => f.relativePath === "main.js");
        if (!hasManifest || !hasMain) {
            throw new Error("Downloaded archive is missing required manifest.json or main.js.");
        }
        return staged;
    }

    private async downloadDirectAssets(
        baseUrl: string,
        installedPluginId: string | undefined,
        onProgress: UpgradeProgressCallback,
        signal?: AbortSignal
    ): Promise<Array<{ relativePath: string; bytes: Uint8Array }>> {
        const download = (file: string) => downloadUpgradeAsset(
            `${baseUrl}/${file}`, $("ui.version.downloading_file", { file }), onProgress, signal
        );

        if (signal?.aborted) throw new Error("Upgrade aborted.");
        const manifestRes = await download("manifest.json");
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        if (manifestRes.status !== 200) {
            throw new Error(`Failed to download manifest.json: ${manifestRes.status}`);
        }
        const rawManifestBytes = extractResponseBytes(manifestRes);
        if (!rawManifestBytes) {
            throw new Error("Downloaded manifest.json is empty.");
        }
        const normalizedManifestBytes = validateAndNormalizeManifest(rawManifestBytes, installedPluginId);

        if (signal?.aborted) throw new Error("Upgrade aborted.");
        const mainRes = await download("main.js");
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        if (mainRes.status !== 200) {
            throw new Error(`Failed to download main.js: ${mainRes.status}`);
        }
        const mainBytes = extractResponseBytes(mainRes);
        if (!mainBytes || mainBytes.byteLength === 0) {
            throw new Error("Downloaded main.js is empty.");
        }

        const staged: Array<{ relativePath: string; bytes: Uint8Array }> = [
            { relativePath: "manifest.json", bytes: normalizedManifestBytes },
            { relativePath: "main.js", bytes: mainBytes },
        ];

        // styles.css is optional (ignore 404 without interrupting the upgrade).
        // styles.css 为可选资产（404 忽略，不中断升级）。
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        try {
            const stylesRes = await download("styles.css");
            if (signal?.aborted) throw new Error("Upgrade aborted.");
            if (stylesRes.status === 200) {
                const stylesBytes = extractResponseBytes(stylesRes);
                if (stylesBytes) {
                    staged.push({ relativePath: "styles.css", bytes: stylesBytes });
                }
            }
        } catch (err) {
            if (signal?.aborted) throw new Error("Upgrade aborted.", { cause: err });
            dump(`Optional styles.css download skipped (${baseUrl}/styles.css):`, err);
        }

        return staged;
    }

    /**
     * Upgrades the plugin by downloading, validating in memory, writing files atomically with rollback, and hot-reloading.
     * 执行插件升级核心逻辑（流式下载、内存校验、原子顺序落盘与失败回滚、热重载）。
     *
     * @param onProgress Progress callback receiving status text and byte progress / 接收状态文本与字节进度的回调
     * @param signal Optional abort signal to cancel before disk writes start / 可选的用于写盘前取消升级的 AbortSignal
     * @param tagOverride Optional explicit target tag override / 可选的显式目标版本标签
     */
    public async upgradePlugin(
        onProgress: UpgradeProgressCallback,
        signal?: AbortSignal,
        tagOverride?: string
    ): Promise<void> {
        if (this.installingPlugin) throw new Error($("ui.version.upgrading_plugin"));
        this.installingPlugin = true;
        try {
            await this.installPlugin(onProgress, signal, tagOverride);
        } finally {
            this.installingPlugin = false;
        }
    }

    private async installPlugin(
        onProgress: UpgradeProgressCallback,
        signal?: AbortSignal,
        tagOverride?: string
    ): Promise<void> {
        const plugin = this.plugin;
        onProgress($("ui.version.upgrading_plugin"));
        dump("Starting plugin upgrade process in VersionManager...");

        const latest = (tagOverride ?? (plugin.localStorageManager.getMetadata("pluginVersionNewName") as string) ?? "").trim();
        if (!latest) {
            throw new Error("Latest version information not found.");
        }

        // Allow only standard semantic version tags to prevent tag hijacking.
        // 限制只允许标准的语义化版本号格式，防范 tag 劫持。
        if (!PLUGIN_VERSION_REGEX.test(latest)) {
            throw new Error(`Invalid update version format: "${latest}". Upgrade aborted.`);
        }

        const source = plugin.settings?.updateSource || "github";
        const tag = latest;

        // Strip leading v/V and pre-release suffix: `v1.20.12-alpha` -> `1.20.12`.
        // 提取版本号部分并去除前导 v/V：`v1.20.12-alpha` -> `1.20.12`。
        const versionPart = latest.replace(/^v/i, "").split("-")[0];
        const zipFileName = `fast-note-sync-v${versionPart}.zip`;
        const altTag = /^v/i.test(tag) ? tag.replace(/^v/i, "") : `v${tag}`;
        const tagsToTry = altTag !== tag ? [tag, altTag] : [tag];

        const buildBaseUrl = (candidateTag: string) => source === "github"
            ? `https://github.com/${UPSTREAM_PLUGIN_REPO}/releases/download/${candidateTag}`
            : `https://cnb.cool/${UPSTREAM_PLUGIN_REPO}/-/releases/download/${candidateTag}`;

        const pluginDir = getPluginDir(plugin);
        const installedPluginId = plugin.manifest?.id;
        dump(`Upgrade info: source=${source}, tag=${tag}, zipName=${zipFileName}, dir=${pluginDir}`);

        let stagedFiles: Array<{ relativePath: string; bytes: Uint8Array }> | null = null;
        let lastDownloadError: unknown = null;

        for (const candidateTag of tagsToTry) {
            if (signal?.aborted) throw new Error("Upgrade aborted.");
            const baseUrl = buildBaseUrl(candidateTag);
            const zipUrl = `${baseUrl}/${zipFileName}`;
            dump(`Downloading from: ${zipUrl}`);

            // 1. Prefer downloading and validating the release .zip archive.
            // 1. 优先尝试下载并校验 .zip 压缩包。
            let zipResponse: Awaited<ReturnType<typeof downloadUpgradeAsset>> | null = null;
            try {
                const res = await downloadUpgradeAsset(
                    zipUrl, $("ui.version.downloading_file", { file: zipFileName }), onProgress, signal
                );
                if (signal?.aborted) throw new Error("Upgrade aborted.");
                if (res.status === 200) {
                    zipResponse = res;
                } else {
                    dump(`Download failed with status: ${res.status} (${zipUrl})`);
                    lastDownloadError = new Error(`Failed to download ${zipFileName}: ${res.status}`);
                }
            } catch (err) {
                if (signal?.aborted) throw new Error("Upgrade aborted.", { cause: err });
                dump(`Download request failed (${zipUrl}):`, err);
                lastDownloadError = err;
            }

            if (zipResponse) {
                const arrayBuffer = zipResponse.arrayBuffer;
                dump(`Download successful, size: ${arrayBuffer.byteLength} bytes`);
                // Zip Slip / abort / corrupted archive errors must abort immediately rather than silently falling back.
                stagedFiles = this.stageZipFiles(arrayBuffer, pluginDir, installedPluginId, signal);
                break;
            }

            // 2. Fallback to direct release assets (manifest.json / main.js / styles.css) when .zip is unavailable.
            // 2. .zip 不可用时，回退直下三件套资产。
            try {
                stagedFiles = await this.downloadDirectAssets(baseUrl, installedPluginId, onProgress, signal);
                dump(`Direct release assets downloaded cleanly from ${baseUrl} (${stagedFiles.length} files)`);
                break;
            } catch (err) {
                if (signal?.aborted) throw new Error("Upgrade aborted.", { cause: err });
                dump(`Direct release asset download failed (${baseUrl}):`, err);
                lastDownloadError = err;
            }
        }

        if (!stagedFiles) {
            throw lastDownloadError instanceof Error
                ? lastDownloadError
                : new Error(`Failed to download ${zipFileName}`);
        }

        // All files are validated in memory; commit to disk together.
        // 所有文件均已在内存中完成安全与完整性校验，再统一落盘。
        if (signal?.aborted) throw new Error("Upgrade aborted.");
        if (plugin.unloaded) throw new Error("Plugin unloaded");
        // Finish the entire write and reload once installation starts.
        // 一旦开始安装，必须完成全部写入和重载。
        const installing = { downloaded: 0, total: 0, cancellable: false };
        onProgress($("ui.version.upgrading_plugin"), installing);

        // Write code/style assets before manifest.json and restore originals if a write fails mid-install.
        // 先写入 main.js/styles.css 再写入 manifest.json；若中途写盘失败则回滚已修改的文件。
        const orderedFiles = [
            ...stagedFiles.filter(f => f.relativePath !== "manifest.json"),
            ...stagedFiles.filter(f => f.relativePath === "manifest.json"),
        ];
        const adapter = plugin.app.vault.adapter;
        const backups: Array<{ path: string; existed: boolean; bytes?: ArrayBuffer }> = [];
        for (const { relativePath } of orderedFiles) {
            const targetPath = `${pluginDir}/${relativePath}`;
            const existed = typeof adapter.exists === "function" ? await adapter.exists(targetPath) : false;
            if (existed && typeof adapter.readBinary === "function") {
                backups.push({ path: targetPath, existed: true, bytes: await adapter.readBinary(targetPath) });
            } else {
                backups.push({ path: targetPath, existed });
            }
        }
        const writtenPaths: string[] = [];
        try {
            for (const { relativePath, bytes } of orderedFiles) {
                const targetPath = `${pluginDir}/${relativePath}`;
                dump(`Writing upgraded plugin file: ${targetPath}`);

                const pathParts = relativePath.split("/");
                if (pathParts.length > 1) {
                    let currentPath = pluginDir;
                    for (let i = 0; i < pathParts.length - 1; i++) {
                        currentPath += `/${pathParts[i]}`;
                        if (!(await adapter.exists(currentPath))) {
                            dump(`Creating directory: ${currentPath}`);
                            await adapter.mkdir(currentPath);
                        }
                    }
                }

                await adapter.writeBinary(targetPath, toExactArrayBuffer(bytes));
                writtenPaths.push(targetPath);
            }
        } catch (writeErr) {
            for (const writtenPath of writtenPaths.reverse()) {
                const snap = backups.find(b => b.path === writtenPath);
                try {
                    if (snap?.existed && snap.bytes) {
                        await adapter.writeBinary(writtenPath, snap.bytes);
                    } else if (snap && !snap.existed && typeof adapter.remove === "function") {
                        await adapter.remove(writtenPath);
                    }
                } catch (rollbackErr) {
                    dump(`Plugin upgrade rollback failed for ${writtenPath}:`, rollbackErr);
                }
            }
            throw writeErr;
        }

        dump("Plugin upgrade completed successfully, starting hot reload...");
        onProgress($("ui.version.reloading_plugin"), installing);

        const app = plugin.app as AppWithInternal;
        const plugins = app.plugins;
        if (!plugins) {
            throw new Error($("ui.version.upgrade_plugin_fail"));
        }

        const id = plugin.manifest.id;

        await sleepAbortable(500);

        // Hot-reload sequence: disable -> rescan manifests -> enable.
        // 执行热重载：禁用 -> 重新扫描 -> 启用。
        if (plugin.unloaded) return;
        await plugins.disablePlugin(id);
        await plugins.loadManifests();
        await plugins.enablePlugin(id);

        showSyncNotice($("ui.version.upgrade_plugin_success"), 10000);
    }

    /**
     * Triggers or attaches to a server upgrade and polls status until completion, cancellation, or timeout.
     * Closing a view stops observation only; cancellation requires the server task ID.
     * 触发或接续观察服务端升级，轮询进度直到完成、取消或超时；关闭弹窗只停止观察，取消操作必须指定任务 ID。
     *
     * @param onProgress Progress callback receiving status text and optional task snapshot / 接收状态文本与任务快照的进度回调
     * @param signal Optional abort signal to stop observation / 可选的用于停止观察的 AbortSignal
     * @param existing Optional already-running task to attach to without re-triggering / 可选的已运行任务快照（直接接续观察）
     */
    public async upgradeServer(
        onProgress: (status: string, task?: ServerUpgradeStatus) => void,
        signal?: AbortSignal,
        existing?: ServerUpgradeStatus,
    ): Promise<"cancelled" | "current" | "updated"> {
        const { api, localStorageManager } = this.plugin;
        let previous = (localStorageManager.getMetadata("serverVersion") as string) || "";
        let task = existing;
        let triggerMessage = "";
        if (!task) {
            checkUpgradeAborted(signal);
            onProgress($("ui.version.upgrading"));
            const result = await api.adminUpgradeDetailed("latest", signal);
            if (!result.ok && !result.task?.cancellable && result.task?.phase !== "restarting") {
                throw new Error(result.message || $("ui.version.upgrade_fail"));
            }
            task = result.task;
            triggerMessage = result.message || "";
        }
        const normalize = (version: string) => version.trim().replace(/^v/i, "");
        const markUpToDate = (ver?: string) => {
            if (ver) localStorageManager.setMetadata("serverVersion", ver);
            localStorageManager.setMetadata("serverVersionIsNew", false);
            this.plugin.menuManager?.refreshUpgradeBadge();
        };
        const target = normalize(task?.version || this.getVersionData().server.latest || "");
        if (task?.phase === "current") {
            markUpToDate(task.version || undefined);
            return "current";
        }
        const id = task?.id;
        if (!id) {
            if (/already\s+up\s+to\s+date|已是最新/i.test(triggerMessage)) {
                markUpToDate(previous || target || undefined);
                return "current";
            }
            if (!previous && typeof api.runningServerVersion === "function") {
                previous = await api.runningServerVersion(signal).catch(() => "");
                if (previous && target && (normalize(previous) === target || isVersionNew(target, previous))) {
                    markUpToDate(previous);
                    return "current";
                }
            }
        }
        const labels = {
            preparing: $("ui.version.upgrading"),
            downloading: $("ui.version.downloading_server"),
            extracting: $("ui.version.extracting"),
            restarting: $("ui.version.waiting_server"),
        };
        const deadline = Date.now() + 12 * 60_000;
        let interruptedAt = 0;
        let disconnected = false;
        // Keep sync connected during the download. The normal WS lifecycle handles a restart.
        // 下载期间保持同步连接，重启后由现有 WS 生命周期处理重连。
        while (Date.now() < deadline) {
            checkUpgradeAborted(signal);
            if (task) {
                if (task.phase === "current") {
                    markUpToDate(task.version || undefined);
                    return "current";
                }
                if (task.phase === "idle") {
                    if (!target || normalize(task.version) !== target) throw new Error($("ui.version.version_mismatch"));
                    markUpToDate(task.version);
                    return "updated";
                }
                if (task.id !== id) throw new Error($("ui.version.task_changed"));
                if (task.phase === "failed") throw new Error(task.message || $("ui.version.upgrade_fail"));
                if (task.phase === "cancelled") return "cancelled";
                if (!disconnected) onProgress(labels[task.phase], task);
            } else if (!disconnected) {
                onProgress($("ui.version.legacy_upgrade"));
            }
            await sleepAbortable(id ? 900 : 3000, signal);
            try {
                if (id) {
                    const next = await api.adminUpgradeStatus(signal);
                    if (!next) {
                        const err = new Error("Upgrade status unavailable") as Error & { nonRetryable?: boolean };
                        if (task?.phase !== "restarting") err.nonRetryable = true;
                        throw err;
                    }
                    task = next;
                } else {
                    const running = await api.runningServerVersion(signal);
                    if (running && (previous ? isVersionNew(previous, running) : !!target) &&
                        (!target || normalize(running) === target || isVersionNew(target, running))) {
                        markUpToDate(running);
                        return "updated";
                    }
                }
                interruptedAt = 0;
                disconnected = false;
            } catch (error) {
                checkUpgradeAborted(signal);
                if (isNonRetryableUpgradeError(error)) throw error;
                interruptedAt ||= Date.now();
                if (Date.now() - interruptedAt > 90_000) throw error;
                disconnected = true;
                const waitTask = task
                    ? (task.phase === "restarting"
                        ? { ...task, downloaded: 0, total: 0, cancellable: false }
                        : { ...task, cancellable: false })
                    : undefined;
                onProgress($("ui.version.waiting_server"), waitTask);
                await sleepAbortable(1200, signal);
            }
        }
        throw new Error($("ui.version.upgrade_timeout"));
    }
}
