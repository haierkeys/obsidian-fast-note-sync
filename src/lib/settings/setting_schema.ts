import { Platform } from "obsidian";

/**
 * Plugin settings interface, defaults, and tab identifiers.
 * 插件设置接口、默认值与选项卡标识定义。
 */
export interface PluginSettings {
  /** 是否启用同步（自动上传/下载） / Enable automatic sync */
  syncEnabled: boolean
  /** 是否开启插件配置项同步 / Enable plugin config sync */
  configSyncEnabled: boolean
  /** 日志记录级别 ("off", "console", "internal") / Log level */
  logEnabled: "off" | "console" | "internal"
  /** API 基础地址 / API base URL */
  api: string
  /** API 访问令牌 / API access token */
  apiToken: string
  /** 库（Vault）标识名称 / Remote vault identifier */
  vault: string
  /** 启动同步延迟时间（毫秒），避免刚启动时大量 IO 冲突 / Startup sync delay (ms) */
  startupDelay: number
  /** 离线同步策略（如 newTimeMerge, ignoreTimeMerge 等） / Offline conflict strategy */
  offlineSyncStrategy: string
  /** 笔记/文件同步排除文件夹（每行一个） / Excluded paths/folders */
  syncExcludeFolders: string
  /** 笔记/文件同步排除扩展名（如 .tmp, .log） / Excluded file extensions */
  syncExcludeExtensions: string
  /** 笔记/文件同步排除白名单（即使在排除文件夹内也强制同步） / Sync whitelist */
  syncExcludeWhitelist: string
  /** 是否启用 PDF 状态同步 / Enable PDF viewer state sync */
  pdfSyncEnabled: boolean
  /** 是否启用云端预览功能（减少本地存储占用） / Enable cloud preview */
  cloudPreviewEnabled: boolean
  /** 是否限制云端预览的文件类型 / Restrict cloud preview file types */
  cloudPreviewTypeRestricted: boolean
  /** 云端预览远程资源地址模板 / Cloud preview remote URL template */
  cloudPreviewRemoteUrl: string
  /** 云端预览上传后是否自动删除本地文件 / Auto-delete local file after cloud preview upload */
  cloudPreviewAutoDeleteLocal: boolean
  /** 是否启用动态附件目录拼接（将 Ob 默认附件路径拼接到请求 path 中） / Enable dynamic attachment folder prefix */
  cloudPreviewDynamicAttachment: boolean
  /** 是否启用离线删除同步（本地删除后同步到服务端） / Enable offline deletion sync */
  offlineDeleteSyncEnabled: boolean
  /** 同步更新延迟（毫秒），用于防抖处理 / Debounce delay for sync updates (ms) */
  syncUpdateDelay: number
  /** 是否在同步完成后显示通知 / Show sync notifications */
  isShowNotice: boolean
  /** 是否启用手动同步模式（禁用自动触发） / Manual sync only mode */
  manualSyncEnabled: boolean
  /** 是否启用只读同步模式（不上传本地修改） / Read-only sync mode */
  readonlySyncEnabled: boolean
  /** 远程服务调试地址（多行） / Remote debug server URLs */
  debugRemoteUrls: string
  /** 是否在菜单中显示版本信息 / Show version info in sync menu */
  showVersionInfo: boolean
  /** 配置同步 - 增加目录同步（多行） / Extra directories for config sync */
  configSyncOtherDirs: string
  /** 网络请求库类型 / Network request library */
  networkLibrary: "fetch" | "requestUrl"
  /** 最小化自动暂停同步 / Auto-pause sync when window is minimized */
  autoPauseMinimized: boolean
  /** 分享中的笔记路径缓存（vault-relative 格式）
   * Cache of actively shared note paths (vault-relative format) */
  sharedPaths: string[]
  /** 是否显示分享图标（原生文件管理器 & Notebook Navigator）
   * Whether to show share icon (native file explorer & Notebook Navigator) */
  showShareIcon: boolean
  /** 插件更新源 / Plugin update source */
  updateSource: "github" | "cnb"
  /** 手机端状态点位置 / Mobile status dot position */
  mobileStatusDotPosition: "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
  /** 是否显示更新红点提示（侧边栏及图标） / Show upgrade badge */
  showUpgradeBadge: boolean
  /** 是否开启并发上传控制 (ACK 模式) / Enable upload concurrency control */
  concurrencyControlEnabled: boolean
  /** 最大并发上传数量 / Maximum concurrent uploads */
  maxConcurrentUploads: number
  /** 是否在状态栏显示并发控制图标 / Show concurrency indicator in status bar */
  showConcurrencyIndicator: boolean
  /** 是否显示同步状态指示器（旋转图标）/ Whether to show sync status indicator (spinning icon) */
  showSyncIndicator: boolean
  /** 是否自动检测 API 跳转 (301/302) / Auto-detect API redirects */
  autoRedirectEnabled: boolean
  /** 跳转服务地址(域名)允许清单 / Allowed redirect domains */
  allowedRedirectDomains: string
  /** 是否在WS连接前进行探测 / Pre-probe API before WebSocket connection */
  wsPreProbeEnabled: boolean
  /** 移动端消息通知距顶距离（px）/ Mobile toast top offset (px) */
  mobileToastTop: number
  /** 手机端失焦延迟暂停同步 / Mobile blur pause delay */
  mobileBlurPauseEnabled: boolean
  /** 是否启用 128MB 二进制文件同步限制 / Enable 128MB binary sync limit */
  binarySyncLimitEnabled: boolean
  /** 是否启用 Protobuf 协议进行消息同步 / Enable Protobuf WebSocket protocol */
  protobufEnabled: boolean
  /** 笔记同步大小限制 (MB) / Note sync size limit (MB) */
  noteSyncLimit: number
  /** 附件同步大小限制 (MB) / Attachment sync size limit (MB) */
  attachmentSyncLimit: number
  /** 是否启用哈希计算数量限制 / Enable hash calculation count limit */
  hashSyncLimitEnabled: boolean
  /** 哈希计算数量限制 / Max hash calculations per sync */
  hashSyncLimit: number
  /** 已提示过大文件跳过同步的 "path|size" 记录，避免同一文件每轮同步重复弹通知 / Recorded "path|size" skipped-file notices */
  largeFileNoticeShown: string[]
}

// 默认插件设置 / Default plugin settings
export const DEFAULT_SETTINGS: PluginSettings = {
  // 是否自动上传 / Auto upload enabled
  syncEnabled: true,
  configSyncEnabled: false,
  logEnabled: "off",
  // API 网关地址 / API gateway URL
  api: "",
  // API 令牌 / API token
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
  // 手机 110，平板 126，与 CSS 硬编码值一致 / Phone 110, tablet 126, matches CSS defaults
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
