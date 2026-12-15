import { normalizePath } from "obsidian";
import { dump, dumpError, configAddPathExcluded, configIsPathExcluded, isPathInConfigSyncDirs, getConfigSyncCustomDirs, getPluginDir, isSyncRulesFilePath } from "../utils/helpers";
import { configModify, configDelete, configAllPaths, configShouldSyncFile } from "./operator_config";
import type FastSync from "../../main";

export class ConfigManager {
  private plugin: FastSync;
  private fileStates: Map<string, number> = new Map();
  private pendingChanges: Map<string, boolean> = new Map();
  private initialization: Promise<void> | null = null;
  private initialized = false;
  private flushing = false;
  public enabledPlugins: Set<string> = new Set();

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    configAddPathExcluded(plugin.app.vault.configDir + "/plugins/hot-reload/", plugin);
    configAddPathExcluded(getPluginDir(plugin) + "/data.json", plugin);
    void this.ensureInitialized();
    void this.loadEnabledPlugins();
  }

  /**
   * 确保配置状态已初始化（支持运行时动态开启 configSyncEnabled 后按需初始化）
   * Ensure file states are initialized (supports enabling configSyncEnabled at runtime).
   */
  public async ensureInitialized(): Promise<void> {
    if (this.initialized || !this.plugin.settings.configSyncEnabled) return;
    if (!this.initialization) {
      this.initialization = this.initializeFileStates()
        .then(() => {
          this.initialized = true;
        })
        .catch(error => {
          dumpError("ConfigManager: Failed to initialize file states", error);
        })
        .finally(() => {
          this.initialization = null;
        });
    }
    await this.initialization;
  }

  private async initializeFileStates(): Promise<void> {
    if (!this.plugin.settings.configSyncEnabled) return;
    const paths = await configAllPaths([this.plugin.app.vault.configDir, ...getConfigSyncCustomDirs(this.plugin)], this.plugin);
    for (const path of paths) {
      const normalized = normalizePath(path);
      try {
        const stat = await this.plugin.app.vault.adapter.stat(normalized);
        if (stat?.type === "file" && !this.fileStates.has(normalized)) {
          this.fileStates.set(normalized, stat.mtime);
        }
      } catch {
        // 忽略单个无法读取的文件状态
      }
    }
    dump("ConfigManager: Initialized file states", this.fileStates.size);
  }

  private isTrackedPathOrAncestor(normalized: string): boolean {
    const prefix = normalized + "/";
    for (const key of this.fileStates.keys()) {
      if (key === normalized || key.startsWith(prefix)) return true;
    }
    const hashPaths = this.plugin.configHashManager?.getAllPaths() ?? [];
    for (const key of hashPaths) {
      if (key === normalized || key.startsWith(prefix)) return true;
    }
    return false;
  }

  public async handleRawEvent(path: string, eventEnter = false): Promise<void> {
    const normalized = normalizePath(path);
    if (!this.plugin.settings.configSyncEnabled || !isPathInConfigSyncDirs(normalized, this.plugin)) return;
    if (normalized.split("/").some(part => part === ".git" || part === ".DS_Store")) return;
    if (eventEnter && this.plugin.ignoredConfigFiles.has(normalized)) return;
    if (this.plugin.lastSyncPathDeleted.has(normalized)) return;

    // 恢复本地 manifest.json 版本号刷新逻辑，确保插件热更新/手工替换后运行时版本号及时同步
    const selfManifestPath = normalizePath(`${getPluginDir(this.plugin)}/manifest.json`);
    if (normalized === selfManifestPath) {
      window.setTimeout(() => {
        void (async () => {
          try {
            if (await this.plugin.app.vault.adapter.exists(normalized)) {
              const content = await this.plugin.app.vault.adapter.read(normalized);
              const manifest = JSON.parse(content) as { version?: string };
              if (manifest.version && manifest.version !== this.plugin.manifest.version) {
                (this.plugin.manifest as { version: string }).version = manifest.version;
                dump(`[FastNoteSync] Local manifest updated to ${this.plugin.manifest.version}`);
              }
            }
          } catch (e) {
            dumpError("[FastNoteSync] Failed to read local manifest:", e);
          }
        })();
      }, 500);
    }

    // 仅对可同步的配置路径，或可能包含可同步子文件的目录/已追踪路径入队
    if (!configShouldSyncFile(normalized, this.plugin)) {
      let mayContainSyncable = this.isTrackedPathOrAncestor(normalized);
      if (!mayContainSyncable) {
        try {
          const stat = await this.plugin.app.vault.adapter.stat(normalized);
          if (stat?.type === "folder") {
            mayContainSyncable = true;
          }
        } catch {
          mayContainSyncable = false;
        }
      }
      if (!mayContainSyncable) return;
    }

    // 同步期间保留最后一次事件，完成后统一重查磁盘，不丢弃本地改动。
    // Retain events during a sync and re-read disk after the shared cycle finishes.
    this.pendingChanges.set(normalized, eventEnter);
    await this.flushPendingChanges();
  }

  public async flushPendingChanges(): Promise<void> {
    if (this.flushing || this.plugin.isSyncing || !this.plugin.settings.configSyncEnabled
      || this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled
      || !this.plugin.websocket?.isAuth) return;
    this.flushing = true;
    try {
      await this.ensureInitialized();
      const failedThisPass = new Set<string>();
      while (this.pendingChanges.size > 0) {
        if (this.plugin.isSyncing || !this.plugin.websocket?.isAuth) break;
        const entries = Array.from(this.pendingChanges.entries()).filter(([path]) => !failedThisPass.has(path));
        if (entries.length === 0) break;
        for (const [path, eventEnter] of entries) {
          if (this.plugin.isSyncing || !this.plugin.websocket?.isAuth) break;
          this.pendingChanges.delete(path);
          try {
            await this.checkFileChange(path, eventEnter);
          } catch (error) {
            dumpError("ConfigManager: Failed to process configuration change", path, error);
            // 本轮标记失败并保留待下次触发重试，同时继续处理队列中的其他及并发新到达的路径
            failedThisPass.add(path);
            this.pendingChanges.set(path, eventEnter);
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async loadEnabledPlugins(): Promise<void> {
    try {
      const filePath = normalizePath(this.plugin.app.vault.configDir + "/community-plugins.json");
      if (await this.plugin.app.vault.adapter.exists(filePath)) {
        const plugins: unknown = JSON.parse(await this.plugin.app.vault.adapter.read(filePath));
        if (Array.isArray(plugins) && plugins.every(item => typeof item === "string")) {
          this.enabledPlugins = new Set(plugins);
        }
      }
    } catch (error) {
      dumpError("ConfigManager: Failed to load enabled plugins", error);
    }
  }

  private async checkFileChange(path: string, eventEnter: boolean): Promise<void> {
    const normalized = normalizePath(path);
    const stat = await this.plugin.app.vault.adapter.stat(normalized);
    if (!stat) {
      const knownPaths = new Set([...this.fileStates.keys(), ...(this.plugin.configHashManager?.getAllPaths() ?? [])]);
      for (const cachedPath of knownPaths) {
        if ((cachedPath === normalized || cachedPath.startsWith(normalized + "/")) && configShouldSyncFile(cachedPath, this.plugin)) {
          await configDelete(cachedPath, this.plugin, eventEnter);
          this.fileStates.delete(cachedPath);
        }
      }
      return;
    }
    if (stat.type === "folder") {
      const descendants = await configAllPaths([normalized], this.plugin);
      for (const descendant of descendants) {
        await this.checkFileChange(descendant, eventEnter);
      }
      return;
    }
    if (!configShouldSyncFile(normalized, this.plugin) || configIsPathExcluded(normalized, this.plugin)) return;
    if (normalized === normalizePath(this.plugin.app.vault.configDir + "/community-plugins.json")) {
      await this.loadEnabledPlugins();
    }
    // 由内容哈希去重，不仅依赖 mtime，覆盖保留旧时间戳的配置写入。
    // Deduplicate by content, including edits that preserve the previous mtime.
    await configModify(normalized, this.plugin, eventEnter);
    if (isSyncRulesFilePath(this.plugin, normalized)) {
      await this.plugin.reloadSyncRulesFromFile();
    }
    this.fileStates.set(normalized, stat.mtime);
  }

  public updateFileState(filePath: string, mtime: number): void {
    this.fileStates.set(normalizePath(filePath), mtime);
  }

  public removeFileState(filePath: string): void {
    const path = normalizePath(filePath);
    for (const cachedPath of Array.from(this.fileStates.keys())) {
      if (cachedPath === path || cachedPath.startsWith(path + "/")) {
        this.fileStates.delete(cachedPath);
      }
    }
  }
}
