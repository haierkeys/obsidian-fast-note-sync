import type { App } from "obsidian";
import type FastSync from "../../main";
import { nativeFetch, dump, logLevel } from "../helpers_obsidian_bypass";
import { formatFileSize } from "./common_utils";

/*
 * Content/file hashing helpers, large binary sync limits, and memory snapshot logging.
 * 内容/文件哈希计算、大附件同步限制与内存快照日志工具。
 */

/**
 * Computes a synchronous rolling hash for a string (suitable for short strings such as paths).
 * 对字符串内容进行同步哈希计算（适用于路径等短字符串）。
 *
 * @param content Input string to hash / 待计算哈希的字符串
 * @returns Decimal string representation of the 32-bit hash / 32 位哈希值的十进制字符串
 * @example
 * ```ts
 * const hash = hashContent("Notes/Daily.md")
 * ```
 */
export const hashContent = function (content: string): string {
  let hash = 0
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash
  }
  return String(hash)
}

/**
 * Computes an asynchronous rolling hash for a string, yielding the main thread for large inputs.
 * 对字符串内容进行异步哈希计算（支持大字符串分段让出主线程，防止 UI 卡顿）。
 *
 * @param content Input string to hash / 待计算哈希的字符串
 * @returns Promise resolving to the hash string / 解析为哈希字符串的 Promise
 * @example
 * ```ts
 * const hash = await hashContentAsync(markdownBody)
 * ```
 */
export const hashContentAsync = async function (content: string): Promise<string> {
  let hash = 0
  const len = content.length
  // Yield to the main thread every 256K characters.
  // 每 256K 字符让出一次主线程。
  const yieldSize = 256 * 1024

  for (let i = 0; i < len; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  return String(hash)
}

const FILE_HASH_THRESHOLD = 10 * 1024 * 1024 // 10MB
const FILE_HASH_SLICE_SIZE = 5 * 1024 * 1024 // 5MB

/**
 * Calculates the start offset of the middle sample slice for large files, centered on the
 * file's midpoint and clamped to a valid range.
 * 计算大文件中段采样起始偏移：以文件中点为中心取一个切片长度的区间，并夹紧到有效范围内。
 *
 * @param size Total file size in bytes / 文件总大小（字节）
 * @returns Clamped byte offset for the middle slice / 夹紧后的中段采样起始字节偏移
 */
function computeMidSliceStart(size: number): number {
  const idealStart = Math.floor(size / 2) - Math.floor(FILE_HASH_SLICE_SIZE / 2)
  const maxStart = Math.max(0, size - FILE_HASH_SLICE_SIZE)
  return Math.min(Math.max(0, idealStart), maxStart)
}

/**
 * Hashes an `ArrayBuffer` using the consistent JS rolling hash algorithm.
 * For buffers over 10MB, hashes only the first 5MB, middle 5MB, and last 5MB in chunks
 * while yielding to the main thread to avoid UI freezes.
 * 对 `ArrayBuffer` 进行哈希（统一采用 JS 数字滚动哈希以保持一致性）。
 * 对于超过 10MB 的数据，仅计算前 5MB、中间 5MB（以文件中点为中心）和后 5MB 的哈希值，
 * 分段计算并适时让出主线程，防止大文件导致 UI 卡顿。
 *
 * @param buffer Binary data buffer to hash / 待计算哈希的二进制缓冲区
 * @returns Promise resolving to the hash string / 解析为哈希字符串的 Promise
 * @example
 * ```ts
 * const hash = await hashArrayBuffer(arrayBuffer)
 * ```
 */
export const hashArrayBuffer = async function (buffer: ArrayBuffer): Promise<string> {
  const size = buffer.byteLength
  let view: Uint8Array | null

  if (size <= FILE_HASH_THRESHOLD) {
    view = new Uint8Array(buffer)
  } else {
    // Large file optimization: sample the first, middle, and last 5MB slices.
    // 大文件优化：拼接前 5MB、中间 5MB 和后 5MB。
    view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
    const fullView = new Uint8Array(buffer)

    // Boundary protection: ensure each subarray fits inside the reserved view buffer.
    // 添加边界保护：确保 subarray 不会超出 view 的预留空间。
    const headLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailStart = Math.max(0, size - tailLen)
    const midStart = computeMidSliceStart(size)
    const midLen = Math.min(FILE_HASH_SLICE_SIZE, size - midStart)

    view.set(fullView.subarray(0, headLen), 0)
    view.set(fullView.subarray(midStart, midStart + midLen), FILE_HASH_SLICE_SIZE)
    view.set(fullView.subarray(tailStart, size), FILE_HASH_SLICE_SIZE * 2)
  }

  return await computeRollingHash(view)
}

/**
 * Internal helper that reads a byte range from a vault file via `fetch` with a `Range` header.
 * 内部工具函数：使用 `fetch` + `Range` 协议读取文件的指定字节范围。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param path Vault-relative file path / Vault 相对文件路径
 * @param offset Start byte offset / 起始字节偏移
 * @param length Number of bytes to read / 要读取的字节长度
 * @returns Promise resolving to the read `ArrayBuffer` slice / 解析为读取到的 `ArrayBuffer` 切片
 */
async function readRange(app: App, path: string, offset: number, length: number): Promise<ArrayBuffer> {
  const url = app.vault.adapter.getResourcePath(path)

  const controller = new AbortController()
  // Abort range reads after 5 seconds.
  // 5 秒超时。
  const timeoutId = window.setTimeout(() => controller.abort(), 5000)

  try {
    const response = await nativeFetch(url, {
      headers: {
        'Range': `bytes=${offset}-${offset + length - 1}`
      },
      signal: controller.signal
    })

    if (response.status === 206 || response.status === 200) {
      let buffer = await response.arrayBuffer()
      // If server doesn't support 206 (returns 200) or returns more data than expected, slice to maintain consistency.
      // 如果服务器不支持 206 返回了 200（全量），或返回数据量超过预期，则进行截取以保持一致性。
      if (buffer.byteLength > length) {
        return buffer.slice(0, length)
      }
      return buffer
    }
    throw new Error(`Failed to read file range via fetch: ${response.status}`)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`Read file range timeout (5s) for: ${path}`)
    }
    throw error
  } finally {
    window.clearTimeout(timeoutId)
  }
}

/**
 * Calculates a file hash directly from its vault path, reading only head/middle/tail slices for large files to avoid OOM.
 * 直接通过文件路径计算哈希（优化：大文件仅读取头/中/尾切片，避免 OOM）。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param path Vault-relative file path / Vault 相对文件路径
 * @returns Promise resolving to the file hash string, or `"0"` if missing / 解析为文件哈希字符串，文件不存在时返回 `"0"`
 * @example
 * ```ts
 * const hash = await hashFileAsync(app, "Attachments/photo.png")
 * ```
 */
export const hashFileAsync = async function (app: App, path: string): Promise<string> {
  const stat = await app.vault.adapter.stat(path)
  if (!stat) return "0"

  const size = stat.size
  let view: Uint8Array

  if (size <= FILE_HASH_THRESHOLD) {
    // Read small files directly.
    // 小文件直接读取。
    const buffer = await app.vault.adapter.readBinary(path)
    view = new Uint8Array(buffer)
  } else {
    // Large file optimization: prefer fetch + Range to read only head/middle/tail 5MB slices.
    // 大文件优化：优先使用 fetch + Range 仅读取前 5MB、中间 5MB 和后 5MB。
    const midOffset = computeMidSliceStart(size)
    try {
      const head = await readRange(app, path, 0, FILE_HASH_SLICE_SIZE)
      const mid = await readRange(app, path, midOffset, Math.min(FILE_HASH_SLICE_SIZE, size - midOffset))
      const tailOffset = Math.max(0, size - FILE_HASH_SLICE_SIZE)
      const tail = await readRange(app, path, tailOffset, FILE_HASH_SLICE_SIZE)

      view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
      const headUint8 = new Uint8Array(head)
      const midUint8 = new Uint8Array(mid)
      const tailUint8 = new Uint8Array(tail)

      // Clamp to standard slice size to prevent `Uint8Array.set` RangeError.
      // 强制截断至标准切片大小，防止 `Uint8Array.set` 越界。
      view.set(headUint8.subarray(0, Math.min(headUint8.length, FILE_HASH_SLICE_SIZE)), 0)
      view.set(midUint8.subarray(0, Math.min(midUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE)
      view.set(tailUint8.subarray(0, Math.min(tailUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE * 2)
    } catch (e) {
      dump(`hashFileAsync: readRange failed or timeout, falling back to full read for ${path}: ${(e as Error).message}`);
      // Fallback: read the full file into memory.
      // 兜底方案：加载完整文件内容。
      const buffer = await app.vault.adapter.readBinary(path)
      const fullView = new Uint8Array(buffer)
      view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)

      const headLen = Math.min(size, FILE_HASH_SLICE_SIZE)
      const tailLen = Math.min(size, FILE_HASH_SLICE_SIZE)
      const tailStart = Math.max(0, size - tailLen)
      const midLen = Math.min(FILE_HASH_SLICE_SIZE, size - midOffset)

      view.set(fullView.subarray(0, headLen), 0)
      view.set(fullView.subarray(midOffset, midOffset + midLen), FILE_HASH_SLICE_SIZE)
      view.set(fullView.subarray(tailStart, size), FILE_HASH_SLICE_SIZE * 2)
    }
  }

  const hash = await computeRollingHash(view)
  dump(`[HashFile] [Calc] path=${path} size=${formatFileSize(size)} hash=${hash}`)
  return hash
}

/**
 * Shared internal rolling hash computation over a `Uint8Array` view.
 * 内部统一滚动哈希计算逻辑。
 *
 * @param view Byte view to hash, or `null` / 待计算哈希的字节视图，可为 `null`
 * @returns Promise resolving to the decimal hash string / 解析为十进制哈希字符串的 Promise
 */
async function computeRollingHash(view: Uint8Array | null): Promise<string> {
  if (!view) return "0"
  let hash = 0
  const len = view.length
  // Yield to the main thread every 512KB.
  // 每 512KB 让出一次主线程。
  const yieldSize = 512 * 1024

  for (let i = 0; i < len; i++) {
    const byte = view[i]
    hash = (hash << 5) - hash + byte
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  const result = String(hash)
  // Explicitly release the buffer reference for GC.
  // 显式释放引用。
  view = null
  return result
}


export const MAX_IN_MEMORY_FILE_SYNC_BYTES = 128 * 1024 * 1024


/**
 * Checks whether a binary file size exceeds the configured attachment sync limit.
 * 检查二进制文件大小是否超过配置的附件同步限制。
 *
 * @param size File size in bytes / 文件大小（字节）
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the file exceeds the active limit / 若超过当前启用的限制则返回 true
 * @example
 * ```ts
 * if (isLargeBinarySyncRisk(file.stat.size, plugin)) return
 * ```
 */
export const isLargeBinarySyncRisk = function (size: number, plugin: FastSync): boolean {
  if (plugin.settings.binarySyncLimitEnabled === false) return false
  const limitMb = plugin.settings.attachmentSyncLimit ?? 50
  return typeof size === "number" && size > limitMb * 1024 * 1024
}

/**
 * Returns a human-readable description of the configured binary sync size limit.
 * 返回当前配置的二进制附件同步大小限制的可读描述。
 *
 * @param plugin Optional FastSync plugin instance / 可选的 FastSync 插件实例
 * @returns Formatted limit string (e.g. "50 MB") / 格式化后的限制字符串（如 "50 MB"）
 * @example
 * ```ts
 * const limitLabel = describeBinarySyncLimit(plugin)
 * ```
 */
export const describeBinarySyncLimit = function (plugin?: FastSync): string {
  const limitMb = plugin?.settings?.attachmentSyncLimit ?? 50
  return formatFileSize(limitMb * 1024 * 1024)
}

/**
 * Logs a JS heap memory snapshot when logging is enabled and `performance.memory` is available.
 * 在日志开启时记录当前 JS 堆内存快照（若环境支持 `performance.memory`）。
 *
 * @param label Descriptive label for the snapshot / 快照描述标签
 * @example
 * ```ts
 * logMemorySnapshot("after-full-sync")
 * ```
 */
export const logMemorySnapshot = function (label: string): void {
  if (logLevel === "off") return
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory
  if (memory) {
    dump("[FastNoteSync][Memory]", label, {
      used: formatFileSize(memory.usedJSHeapSize),
      total: formatFileSize(memory.totalJSHeapSize),
      limit: formatFileSize(memory.jsHeapSizeLimit),
    })
  } else {
    dump("[FastNoteSync][Memory]", label)
  }
}
