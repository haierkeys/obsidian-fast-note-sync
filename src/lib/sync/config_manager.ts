import { normalizePath } from "obsidian";

import { dump, dumpError, getFileName, getDirNameOrEmpty, configAddPathExcluded, isPathInConfigSyncDirs, getConfigSyncCustomDirs, isInWhitelist, getPluginDir } from "../utils/helpers";
import { CONFIG_PLUGIN_EXTS_TO_WATCH, CONFIG_ROOT_FILES_EXCLUDE, CONFIG_THEME_EXTS_TO_WATCH, configModify, configDelete, configAllPaths } from "./operator_config";
import type FastSync from "../../main";


/**
 * Tracks local config files and dispatches config modification/deletion sync events.
 * 跟踪本地配置文件并分发配置修改与删除同步事件。
 */
export class ConfigManager {
  private plugin: FastSync
  private pluginDir: string = ""
  private pluginRealDir: string = ""
  private fileStates: Map<string, number> = new Map()
  private rootFilesExclude: string[] = []
  private pluginExtsToWatch: string[] = []
  private themeExtsToWatch: string[] = []
  public enabledPlugins: Set<string> = new Set()

  /**
   * Create a ConfigManager, register built-in exclusions, and initialize local state.
   * 创建 ConfigManager，注册内置排除项并初始化本地状态。
   * @param plugin Plugin instance / 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin
    this.rootFilesExclude = CONFIG_ROOT_FILES_EXCLUDE
    this.pluginExtsToWatch = CONFIG_PLUGIN_EXTS_TO_WATCH
    this.themeExtsToWatch = CONFIG_THEME_EXTS_TO_WATCH
    this.pluginRealDir = this.plugin.manifest.dir ?? ""
    const configDir = this.plugin.app.vault.configDir
    this.pluginDir = this.pluginRealDir

    configAddPathExcluded(`${configDir}/plugins/hot-reload/`, this.plugin)
    // Automatically add this plugin's own data.json to built-in sync exclusion to prevent syncing sensitive data and config conflicts
    // 自动将本插件的 data.json 加入内置同步排除列表，防止同步敏感数据及配置冲突
    configAddPathExcluded(`${getPluginDir(this.plugin)}/data.json`, this.plugin)

    void this.loadEnabledPlugins()
    void this.initializeFileStates()
  }

  /**
   * Scan watched config directories and populate the initial mtime cache.
   * 扫描受监控的配置目录并填充初始 mtime 缓存。
   */
  private async initializeFileStates() {
    if (!this.plugin.settings.configSyncEnabled) return

    const configDir = this.plugin.app.vault.configDir
    const customDirs = getConfigSyncCustomDirs(this.plugin)
    const paths = await configAllPaths([configDir, ...customDirs], this.plugin)

    for (const relPath of paths) {
      const fullPath = normalizePath(relPath)
      try {
        const stat = await this.plugin.app.vault.adapter.stat(fullPath)
        if (stat && stat.type === "file") {
          this.fileStates.set(fullPath, stat.mtime)
        }
      } catch {
        // Ignore individual files that cannot be read.
        // 忽略读取不到的单个文件。
      }
    }
    dump("ConfigManager: Initialized fileStates with", this.fileStates.size, "files")
  }

  /**
   * Handle a raw file system event and trigger config sync checks when applicable.
   * 处理原始文件系统事件，并在符合条件时触发配置同步检查。
   * @param path Vault-relative path reported by Obsidian / Obsidian 上报的库内相对路径
   * @param eventEnter Whether triggered by a file system event / 是否由文件系统事件触发
   */
  public async handleRawEvent(path: string, eventEnter: boolean = false) {
    if (!this.plugin.settings.configSyncEnabled || this.plugin.isSyncing) return

    const configDir = this.plugin.app.vault.configDir
    if (path.includes("/.git") || path.includes("/.DS_Store")) return

    // Check whether the path belongs to config sync scope.
    // 检查路径是否属于配置同步范畴。
    if (!isPathInConfigSyncDirs(path, this.plugin)) return

    // Relative path.
    // 相对目录。
    const relativePath = path

    const fileName = getFileName(path)
    let shouldCheck = false

    // Paths outside the core config dir (custom sync dirs or virtual paths) pass through unless excluded.
    // 如果路径不在核心配置目录内（即自定义同步目录或虚拟路径），则全量放行（除非被排除）。
    if (!path.startsWith(configDir + "/")) {
      shouldCheck = true
    } else {
      // Whitelist has highest priority: bypass all type/structure filtering if matched
      // 白名单最高优先级：命中则直接放行，不受任何文件类型/目录结构限制
      if (isInWhitelist(path, this.plugin)) {
        shouldCheck = true
      } else {
        // Paths inside the core config dir follow fine-grained rules.
        // 核心配置目录内的路径，按照原有精细化规则分发。
        const relativePathInConfig = path.replace(configDir + "/", "")
        const parts = relativePathInConfig.split("/")
        const topDir = parts[0]

        if (parts.length === 1) {
          // Root config: only sync JSON files not in the hard exclude list
          // 根配置：仅同步 JSON，且不在硬编码排除名单内
          if (fileName.endsWith(".json") && !this.rootFilesExclude.includes(fileName)) shouldCheck = true
        } else if (topDir === "plugins" || topDir === "themes") {
          const nameDir = getDirNameOrEmpty(parts[1])
          // Plugins or themes.
          // 插件或主题。
          if (parts.length === 2 && nameDir != "" && fileName == "") {
            // Directory change.
            // 目录变动。
            shouldCheck = true
          } else if (parts.length === 3 && nameDir != "" && fileName != "") {
            // Watched file change.
            // 受监控文件变动。
            const isPluginFile = topDir === "plugins" && this.pluginExtsToWatch.some(ext => fileName.endsWith(ext))
            const isThemeFile = topDir === "themes" && this.themeExtsToWatch.some(ext => fileName.endsWith(ext))
            if (isPluginFile || isThemeFile) shouldCheck = true
          }
        } else if (topDir === "snippets" && parts.length === 2 && fileName.endsWith(".css")) {
          shouldCheck = true
        }
      }
    }

    if (shouldCheck) {
      // 1. Special handling for local community-plugins.json updates.
      // Keep enabledPlugins in sync with disk so subsequent reload logic stays accurate.
      // 1. 特殊处理 community-plugins.json 更新（本地修改场景）。
      // 确保 enabledPlugins 集合与磁盘文件同步，防止后续 reload 逻辑误判。
      if (fileName === "community-plugins.json" && path === normalizePath(`${configDir}/community-plugins.json`)) {
        await this.loadEnabledPlugins()
      }

      // 2. Special handling for local updates to this plugin's manifest.json.
      // 2. 特殊处理本插件的 manifest.json 更新（本地修改场景）。
      if (fileName === "manifest.json" && relativePath === `${this.pluginDir}/manifest.json`) {
        // Delay read to ensure the write has completed.
        // 延迟读取确保写入完成。
        window.setTimeout(() => {
          void (async () => {
            try {
              const content = await this.plugin.app.vault.adapter.read(path)
              const manifest = JSON.parse(content) as { version?: string }
              if (manifest.version && manifest.version !== this.plugin.manifest.version) {
                (this.plugin.manifest as { version: string }).version = manifest.version
                dump(`[FastNoteSync] Local manifest updated to ${this.plugin.manifest.version}`)
              }
            } catch (e) {
              dumpError("[FastNoteSync] Failed to read local manifest:", e)
            }
          })();
        }, 500)
      }

      void this.checkFileChange(path, eventEnter)
    }
  }

  /**
   * Load the set of enabled plugin IDs from community-plugins.json.
   * 从 community-plugins.json 加载已启用插件 ID 集合。
   */
  async loadEnabledPlugins() {
    try {
      const filePath = normalizePath(`${this.plugin.app.vault.configDir}/community-plugins.json`)
      if (await this.plugin.app.vault.adapter.exists(filePath)) {
        const plugins = JSON.parse(await this.plugin.app.vault.adapter.read(filePath)) as string[]
        if (Array.isArray(plugins)) this.enabledPlugins = new Set(plugins)
      }
    } catch {
      // Ignore errors when loading community-plugins.json.
      // 忽略加载 community-plugins.json 时的错误。
    }
  }

  /**
   * Inspect a config path's stat and trigger modify or delete sync operations if changed.
   * 检查配置路径的 stat，并在发生变化时触发修改或删除同步操作。
   * @param filePath Normalized or relative file path / 规范化或相对文件路径
   * @param eventEnter Whether triggered by a file system event / 是否由文件系统事件触发
   * @param isFolder Reserved flag indicating folder events / 预留的目录事件标志
   */
  private async checkFileChange(filePath: string, eventEnter: boolean = false, isFolder: boolean = false) {
    const relativePath = filePath
    if (this.plugin.ignoredConfigFiles.has(relativePath)) return

    try {
      const stat = await this.plugin.app.vault.adapter.stat(filePath)

      // 1. Handle deletion (including recursive folder deletion).
      // 1. 处理删除（包括目录递归删除）。
      if (!stat) {
        const prefix = filePath + "/"
        for (const cachedPath of this.fileStates.keys()) {
          if (cachedPath === filePath || cachedPath.startsWith(prefix)) {
            const rel = cachedPath
            this.fileStates.delete(cachedPath)
            void configDelete(rel, this.plugin, eventEnter)
            dump("Config Delete", rel)
          }
        }
        return
      }

      // 2. Folder changes do not trigger file sync directly; they act only as triggers.
      // 2. 目录变动不直接处理文件同步逻辑，仅作为触发点。
      if (stat.type === "folder") {
        dump("Config Folder create skip", relativePath)
        return
      }

      // 3. Handle file sync logic.
      // 3. 处理文件同步逻辑。
      const lastMtime = this.fileStates.get(filePath)
      if (lastMtime === undefined) {
        this.fileStates.set(filePath, stat.mtime)
        // Initial sync or newly created file.
        // 初始同步或新文件。
        void configModify(relativePath, this.plugin, eventEnter)
        dump("Config Modify", relativePath)
        return
      }

      if (stat.mtime !== lastMtime) {
        this.fileStates.set(filePath, stat.mtime)
        // Modified file relative to cached mtime.
        // 相对缓存 mtime 发生修改的文件。
        void configModify(relativePath, this.plugin, eventEnter)
        dump("Config Modify", relativePath)
      }
    } catch {
      // Ignore stat errors.
      // 忽略 stat 错误。
    }
  }

  /**
   * Update the cached mtime for a config file path.
   * 更新指定配置文件路径的缓存 mtime。
   * @param filePath Normalized config file path / 规范化配置文件路径
   * @param mtime Last modified timestamp (ms) / 最后修改时间戳（毫秒）
   */
  public updateFileState(filePath: string, mtime: number) {
    this.fileStates.set(filePath, mtime)
  }

  /**
   * Remove a config file path (and any nested cached paths) from the mtime cache.
   * 从 mtime 缓存中移除指定配置文件路径及其子路径缓存。
   * @param filePath Normalized config file or folder path / 规范化配置文件或目录路径
   */
  public removeFileState(filePath: string) {
    this.fileStates.delete(filePath)
    // Also attempt to delete cached entries under the folder prefix if any.
    // 同时尝试删除目录前缀的缓存（如果有）。
    const prefix = filePath + "/"
    for (const cachedPath of this.fileStates.keys()) {
      if (cachedPath.startsWith(prefix)) {
        this.fileStates.delete(cachedPath)
      }
    }
  }
}
