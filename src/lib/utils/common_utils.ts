/**
 * Shared stateless utility helpers (time, async yield, debounce, URL, UUID, formatting, stringify).
 * 通用无状态工具函数（时间、让出主线程、防抖、URL、UUID、格式化、安全序列化）。
 */

/**
 * 获取安全的 ctime (如果不存在则回退到 mtime)
 */
export const getSafeCtime = function (stat: { ctime?: number; mtime?: number }): number {
  return stat.ctime && stat.ctime > 0 ? stat.ctime : stat.mtime || Date.now()
}

/**
 * =============================================================================
 * 日期与时间相关 (Date & Time)
 * =============================================================================
 */



/**
 * 延迟执行 (让出主线程)
 */
export const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * 让出主线程 (优先 MessageChannel, 避免 setTimeout(0) 被 Chromium 钳制到 4ms)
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
 * 防抖函数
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

export function isWsUrl(url: string): boolean {
  return /^wss?:\/\/.+/i.test(url)
}

/**
 * 为 URL 增加随机参数以防止缓存
 */
export function addRandomParam(url: string): string {
  const separator = url.includes("?") ? "&" : "?"
  const randomStr = Math.random().toString(36).substring(2, 8)
  return `${url}${separator}_t=${Date.now()}&_r=${randomStr}`
}

/**
 * 生成 UUID v4 (兼容性更好的版本)
 */
export function generateUUID(): string {
  // 优先使用标准 API
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }

  // 兼容性回退方案 (使用 getRandomValues)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return (([1e7] as unknown as string) + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c: string) => {
      const cNum = parseInt(c);
      const randomValues = new Uint8Array(1);
      crypto.getRandomValues(randomValues);
      return (cNum ^ (randomValues[0] & (15 >> (cNum / 4)))).toString(16);
    })
  }

  // 最后的兜底方案 (Math.random)
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/**
 * 格式化文件大小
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
 * 检查版本是否有更新 (忽略后缀如 -alpha)
 * Check if version is new (ignore suffixes like -alpha)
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
 * 安全地将未知类型转换为字符串，避免 [object Object]
 * Safely convert unknown to string, avoiding [object Object]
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
