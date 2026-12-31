import { Platform } from "obsidian";

/**
 * Plugin settings interface, defaults, and tab identifiers.
 * 插件设置接口、默认值与选项卡标识定义。
 */
export interface PluginSettings {
  /**
   * Enable automatic sync (upload/download).
   * 是否启用同步（自动上传/下载）。
   */
  syncEnabled: boolean
  /**
   * Enable plugin configuration sync.
   * 是否开启插件配置项同步。
   */
  configSyncEnabled: boolean
  /**
   * Log level ("off", "console", "internal").
   * 日志记录级别（"off"、"console"、"internal"）。
   */
  syncLogFileEnabled: boolean
  syncLogUnlimited: boolean
  developerLogOutput: boolean
  logEnabled: "off" | "console" | "internal"
  /**
   * API base URL.
   * API 基础地址。
   */
  api: string
  /**
   * API access token.
   * API 访问令牌。
   */
  apiToken: string
  /**
   * Remote vault identifier.
   * 库（Vault）标识名称。
   */
  vault: string
  /**
   * Startup sync delay (ms) to avoid IO contention on launch.
   * 启动同步延迟时间（毫秒），避免刚启动时大量 IO 冲突。
   */
  startupDelay: number
  /**
   * Offline conflict resolution strategy (e.g., newTimeMerge, ignoreTimeMerge).
   * 离线同步策略（如 newTimeMerge、ignoreTimeMerge 等）。
   */
  offlineSyncStrategy: string
  /**
   * Excluded paths/folders for note and file sync (one per line or serialized rules).
   * 笔记/文件同步排除文件夹（每行一个）。
   */
  syncExcludeFolders: string
  /**
   * Excluded file extensions (e.g., .tmp, .log).
   * 笔记/文件同步排除扩展名（如 .tmp、.log）。
   */
  syncExcludeExtensions: string
  /**
   * Sync whitelist that forces sync even inside excluded folders.
   * 笔记/文件同步排除白名单（即使在排除文件夹内也强制同步）。
   */
  syncExcludeWhitelist: string
  /**
   * Enable PDF viewer state sync.
   * 是否启用 PDF 状态同步。
   */
  pdfSyncEnabled: boolean
  /**
   * Enable cloud preview to reduce local storage usage.
   * 是否启用云端预览功能（减少本地存储占用）。
   */
  cloudPreviewEnabled: boolean
  /**
   * Restrict file types allowed for cloud preview.
   * 是否限制云端预览的文件类型。
   */
  cloudPreviewTypeRestricted: boolean
  /**
   * Cloud preview remote resource URL template.
   * 云端预览远程资源地址模板。
   */
  cloudPreviewRemoteUrl: string
  /**
   * Auto-delete local file after cloud preview upload.
   * 云端预览上传后是否自动删除本地文件。
   */
  cloudPreviewAutoDeleteLocal: boolean
  /**
   * Enable dynamic attachment folder prefixing in request paths.
   * 是否启用动态附件目录拼接（将 Ob 默认附件路径拼接到请求 path 中）。
   */
  cloudPreviewDynamicAttachment: boolean
  /**
   * Enable offline deletion sync to propagate local deletes to the server.
   * 是否启用离线删除同步（本地删除后同步到服务端）。
   */
  offlineDeleteSyncEnabled: boolean
  /**
   * Debounce delay for sync updates (ms).
   * 同步更新延迟（毫秒），用于防抖处理。
   */
  syncUpdateDelay: number
  /**
   * Show sync notifications upon completion.
   * 是否在同步完成后显示通知。
   */
  isShowNotice: boolean
  /**
   * Enable manual sync mode (disables automatic triggers).
   * 是否启用手动同步模式（禁用自动触发）。
   */
  manualSyncEnabled: boolean
  /**
   * Enable read-only sync mode (does not upload local changes).
   * 是否启用只读同步模式（不上传本地修改）。
   */
  readonlySyncEnabled: boolean
  /**
   * Remote debug server URLs (multi-line).
   * 远程服务调试地址（多行）。
   */
  debugRemoteUrls: string
  /**
   * Show version info in the sync menu.
   * 是否在菜单中显示版本信息。
   */
  showVersionInfo: boolean
  /**
   * Extra directories for config sync (multi-line or serialized rules).
   * 配置同步 - 增加目录同步（多行）。
   */
  configSyncOtherDirs: string
  /**
   * Network request library used for HTTP calls.
   * 网络请求库类型。
   */
  networkLibrary: "fetch" | "requestUrl"
  /**
   * Auto-pause sync when the window is minimized.
   * 最小化自动暂停同步。
   */
  autoPauseMinimized: boolean
  /**
   * Cache of actively shared note paths (vault-relative format).
   * 分享中的笔记路径缓存（vault-relative 格式）。
   */
  sharedPaths: string[]
  /**
   * Whether to show the share icon (native file explorer & Notebook Navigator).
   * 是否显示分享图标（原生文件管理器 & Notebook Navigator）。
   */
  showShareIcon: boolean
  /**
   * Plugin update source.
   * 插件更新源。
   */
  updateSource: "github" | "cnb"
  /**
   * Mobile status dot position.
   * 手机端状态点位置。
   */
  mobileStatusDotPosition: "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
  /**
   * Show upgrade badge on sidebar and icon.
   * 是否显示更新红点提示（侧边栏及图标）。
   */
  showUpgradeBadge: boolean
  /**
   * Enable upload concurrency control (ACK mode).
   * 是否开启并发上传控制（ACK 模式）。
   */
  concurrencyControlEnabled: boolean
  /**
   * Maximum concurrent uploads.
   * 最大并发上传数量。
   */
  maxConcurrentUploads: number
  /**
   * Show concurrency indicator in the status bar.
   * 是否在状态栏显示并发控制图标。
   */
  showConcurrencyIndicator: boolean
  /**
   * Whether to show the sync status indicator (spinning icon).
   * 是否显示同步状态指示器（旋转图标）。
   */
  showSyncIndicator: boolean
  /**
   * Auto-detect API redirects (301/302).
   * 是否自动检测 API 跳转（301/302）。
   */
  autoRedirectEnabled: boolean
  /**
   * Allowed redirect destination domains.
   * 跳转服务地址（域名）允许清单。
   */
  allowedRedirectDomains: string
  /**
   * Pre-probe API before establishing the WebSocket connection.
   * 是否在 WS 连接前进行探测。
   */
  wsPreProbeEnabled: boolean
  /**
   * Mobile toast top offset (px).
   * 移动端消息通知距顶距离（px）。
   */
  mobileToastTop: number
  /**
   * Pause sync after a delay when blurred on mobile.
   * 手机端失焦延迟暂停同步。
   */
  mobileBlurPauseEnabled: boolean
  /**
   * Enable 128MB binary file sync limit.
   * 是否启用 128MB 二进制文件同步限制。
   */
  binarySyncLimitEnabled: boolean
  /**
   * Enable Protobuf WebSocket protocol for message sync.
   * 是否启用 Protobuf 协议进行消息同步。
   */
  protobufEnabled: boolean
  /**
   * Note sync size limit (MB).
   * 笔记同步大小限制（MB）。
   */
  noteSyncLimit: number
  /**
   * Attachment sync size limit (MB).
   * 附件同步大小限制（MB）。
   */
  attachmentSyncLimit: number
  /**
   * Enable hash calculation count limit.
   * 是否启用哈希计算数量限制。
   */
  hashSyncLimitEnabled: boolean
  /**
   * Maximum hash calculations per sync.
   * 哈希计算数量限制。
   */
  hashSyncLimit: number
  /**
   * Recorded "path|size" skipped-file notices to avoid repeated popups each sync.
   * 已提示过大文件跳过同步的 "path|size" 记录，避免同一文件每轮同步重复弹通知。
   */
  largeFileNoticeShown: string[]
}

// Default plugin settings
// 默认插件设置
export const DEFAULT_SETTINGS: PluginSettings = {
  // Auto upload enabled
  // 是否自动上传
  syncEnabled: true,
  configSyncEnabled: false,
  syncLogFileEnabled: false,
  syncLogUnlimited: false,
  developerLogOutput: false,
  logEnabled: "off",
  // API gateway URL
  // API 网关地址
  api: "",
  // API token
  // API 令牌
  apiToken: "",
  vault: "",
  startupDelay: 500,
  offlineSyncStrategy: "",
  syncExcludeFolders: "",
  syncExcludeExtensions: "",
  syncExcludeWhitelist: "",
  pdfSyncEnabled: true,
  cloudPreviewEnabled: false,
  cloudPreviewTypeRestricted: true,
  cloudPreviewRemoteUrl: "",
  cloudPreviewAutoDeleteLocal: false,
  cloudPreviewDynamicAttachment: false,
  offlineDeleteSyncEnabled: false,
  syncUpdateDelay: 0,
  isShowNotice: true,
  manualSyncEnabled: false,
  readonlySyncEnabled: false,
  debugRemoteUrls: "",
  showVersionInfo: false,
  configSyncOtherDirs: "",
  networkLibrary: "requestUrl",
  autoPauseMinimized: false,
  sharedPaths: [],
  showShareIcon: true,
  updateSource: "github",
  mobileStatusDotPosition: "menu-bar",
  showUpgradeBadge: true,
  concurrencyControlEnabled: true,
  maxConcurrentUploads: 20,
  showConcurrencyIndicator: true,
  showSyncIndicator: false,
  autoRedirectEnabled: true,
  allowedRedirectDomains: "",
  wsPreProbeEnabled: true,
  // Phone 110, tablet 126, matches CSS hardcoded defaults
  // 手机 110，平板 126，与 CSS 硬编码值一致
  mobileToastTop: Platform.isTablet ? 126 : 110,
  mobileBlurPauseEnabled: true,
  binarySyncLimitEnabled: true,
  protobufEnabled: true,
  noteSyncLimit: 20,
  attachmentSyncLimit: 50,
  hashSyncLimitEnabled: false,
  hashSyncLimit: 50000,
  largeFileNoticeShown: [],
}

export type TabId = "GENERAL" | "DISPLAY" | "SHORTCUT" | "REMOTE" | "SYNC" | "CLOUD" | "DEBUG"
