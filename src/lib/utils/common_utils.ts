/*
 * Shared stateless utility helpers (time, async yield, debounce, URL, UUID, formatting, stringify).
 * 通用无状态工具函数（时间、让出主线程、防抖、URL、UUID、格式化、安全序列化）。
 */

/**
 * Returns a safe creation timestamp, falling back to `mtime` or the current time when unavailable.
 * 获取安全的 ctime（如果不存在或非正则回退到 mtime 或当前时间）。
 *
 * @param stat File stat object containing optional `ctime` and `mtime` / 包含可选 `ctime` 和 `mtime` 的文件状态对象
 * @returns Valid creation timestamp in milliseconds / 有效的毫秒级创建时间戳
 * @example
 * ```ts
 * const ctime = getSafeCtime({ ctime: 0, mtime: 1700000000000 })
 * ```
 */
export const getSafeCtime = function (stat: { ctime?: number; mtime?: number }): number {
  return stat.ctime && stat.ctime > 0 ? stat.ctime : stat.mtime || Date.now()
}

/*
 * =============================================================================
 * Date & Time
 * 日期与时间相关
 * =============================================================================
 */

/**
 * Delays execution for the specified duration to yield the main thread.
 * 延迟执行指定时长以让出主线程。
 *
 * @param ms Delay duration in milliseconds / 延迟时长（毫秒）
 * @returns Promise that resolves after the delay / 延迟结束后完成的 Promise
 * @example
 * ```ts
 * await sleep(100)
 * ```
 */
export const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * Yields control to the main thread, preferring `MessageChannel` to avoid Chromium's 4ms `setTimeout(0)` clamp.
 * 让出主线程（优先使用 MessageChannel，避免 setTimeout(0) 被 Chromium 钳制到 4ms）。
 *
 * @returns Promise that resolves on the next macrotask / 在下一个宏任务中完成的 Promise
 * @example
 * ```ts
 * await yieldToMain()
 * ```
 */
export const yieldToMain = (): Promise<void> => {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== "undefined") {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.onmessage = null
        channel.port1.close()
        channel.port2.close()
        resolve()
      }
      channel.port2.postMessage(null)
    } else {
      window.setTimeout(resolve, 0)
    }
  })
}

/**
 * Creates a debounced version of a function that delays invocation until after `wait` milliseconds.
 * 创建防抖函数，在最后一次调用后等待指定毫秒数再执行。
 *
 * @param func Target function to debounce / 需要防抖的目标函数
 * @param wait Debounce delay in milliseconds / 防抖延迟时间（毫秒）
 * @returns Debounced wrapper function / 包装后的防抖函数
 * @example
 * ```ts
 * const save = debounce(() => persist(), 300)
 * ```
 */
export function debounce<T extends (...args: unknown[]) => unknown>(func: T, wait: number): (...args: Parameters<T>) => void {
  let timeout: number | null = null
  return function (this: unknown, ...args: Parameters<T>) {
    if (timeout) window.clearTimeout(timeout)
    timeout = window.setTimeout(() => {
      func.apply(this, args)
    }, wait)
  }
}

/**
 * Checks whether a URL uses the `ws://` or `wss://` protocol.
 * 判断 URL 是否为 `ws://` 或 `wss://` WebSocket 地址。
 *
 * @param url URL string to check / 待检查的 URL 字符串
 * @returns True if the URL starts with `ws://` or `wss://` / 若以 `ws://` 或 `wss://` 开头则返回 true
 * @example
 * ```ts
 * isWsUrl("wss://sync.example.com/ws") // true
 * ```
 */
export function isWsUrl(url: string): boolean {
  return /^wss?:\/\/.+/i.test(url)
}

/**
 * Appends random timestamp and nonce query parameters to a URL to prevent caching.
 * 为 URL 增加随机时间戳与随机参数以防止缓存。
 *
 * @param url Original URL string / 原始 URL 字符串
 * @returns URL string with cache-busting query parameters / 附加防缓存查询参数后的 URL 字符串
 * @example
 * ```ts
 * const freshUrl = addRandomParam("https://example.com/api")
 * ```
 */
export function addRandomParam(url: string): string {
  const separator = url.includes("?") ? "&" : "?"
  const randomStr = Math.random().toString(36).substring(2, 8)
  return `${url}${separator}_t=${Date.now()}&_r=${randomStr}`
}

/**
 * Generates a UUID v4 string with fallbacks for older environments.
 * 生成 UUID v4 字符串（含兼容性回退方案）。
 *
 * @returns Generated UUID v4 string / 生成的 UUID v4 字符串
 * @example
 * ```ts
 * const id = generateUUID()
 * ```
 */
export function generateUUID(): string {
  // Prefer the standard crypto.randomUUID API.
  // 优先使用标准 API。
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }

  // Compatibility fallback using crypto.getRandomValues.
  // 兼容性回退方案（使用 getRandomValues）。
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return (([1e7] as unknown as string) + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c: string) => {
      const cNum = parseInt(c);
      const randomValues = new Uint8Array(1);
      crypto.getRandomValues(randomValues);
      return (cNum ^ (randomValues[0] & (15 >> (cNum / 4)))).toString(16);
    })
  }

  // Final fallback using Math.random.
  // 最后的兜底方案（Math.random）。
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/**
 * Formats a byte count into a human-readable file size string.
 * 将字节数格式化为易读的文件大小字符串。
 *
 * @param bytes File size in bytes / 文件大小（字节）
 * @returns Formatted size string (e.g. "1.5 MB") / 格式化后的大小字符串（如 "1.5 MB"）
 * @example
 * ```ts
 * formatFileSize(1536) // "1.5 KB"
 * ```
 */
export const formatFileSize = function (bytes: number): string {
  if (typeof bytes !== "number" || isNaN(bytes)) return "0 B"
  if (bytes === 0) return "0 B"
  const k = 1024
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i]
}

/**
 * Checks whether the latest version is newer than the current version, ignoring pre-release suffixes like `-alpha`.
 * 检查最新版本是否高于当前版本（忽略 `-alpha` 等预发布后缀）。
 *
 * @param current Current semantic version string / 当前语义化版本号
 * @param latest Latest semantic version string / 最新语义化版本号
 * @returns True if `latest` is strictly greater than `current` / 若 `latest` 严格大于 `current` 则返回 true
 * @example
 * ```ts
 * isVersionNew("1.2.0", "1.3.0-alpha") // true
 * ```
 */
export const isVersionNew = function (current: string, latest: string): boolean {
  if (!current || !latest) return false
  const cleanCurrent = current.split("-")[0].split(".").map(Number)
  const cleanLatest = latest.split("-")[0].split(".").map(Number)

  for (let i = 0; i < Math.max(cleanCurrent.length, cleanLatest.length); i++) {
    const v1 = cleanCurrent[i] || 0
    const v2 = cleanLatest[i] || 0
    if (v2 > v1) return true
    if (v2 < v1) return false
  }
  return false
}

/**
 * Safely converts an unknown value to a string, avoiding `[object Object]`.
 * 安全地将未知类型转换为字符串，避免输出 `[object Object]`。
 *
 * @param value Value to stringify / 待转换的值
 * @returns String representation of `value` / 转换后的字符串表示
 * @example
 * ```ts
 * safeStringify({ ok: true }) // '{"ok":true}'
 * ```
 */
export function safeStringify(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (typeof value === 'object' || typeof value === 'function') {
    try {
      return JSON.stringify(value)
    } catch {
      return "[Unserializable]"
    }
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'symbol' || typeof value === 'bigint') {
    return String(value)
  }
  return ""
}
