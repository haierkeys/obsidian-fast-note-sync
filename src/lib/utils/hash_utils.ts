import type { App } from "obsidian";
import type FastSync from "../../main";
import { nativeFetch, dump, logLevel } from "../helpers_obsidian_bypass";
import { formatFileSize } from "./common_utils";

/**
 * Content/file hashing helpers, large binary sync limits, and memory snapshot logging.
 * 内容/文件哈希计算、大附件同步限制与内存快照日志工具。
 */

/**
 * 对字符串内容进行哈希 (同步版本，适用于小字符串如路径)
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
 * 对字符串内容进行异步哈希 (支持大字符串分段处理，防止 UI 挂起)
 * Async version of hashContent that yields the thread for large strings
 */
export const hashContentAsync = async function (content: string): Promise<string> {
  let hash = 0
  const len = content.length
  // 每 256K 字符让出一次主线程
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
 * 计算大文件中段采样起始偏移：以文件中点为中心取一个切片长度的区间，并夹紧到有效范围内
 * Calculate the start offset of the middle sample slice for large files: centered on the
 * file's midpoint, clamped to a valid range.
 */
function computeMidSliceStart(size: number): number {
  const idealStart = Math.floor(size / 2) - Math.floor(FILE_HASH_SLICE_SIZE / 2)
  const maxStart = Math.max(0, size - FILE_HASH_SLICE_SIZE)
  return Math.min(Math.max(0, idealStart), maxStart)
}

/**
 * 对 ArrayBuffer 进行哈希 (统一采用 JS 数字滚动哈希以保持一致性)
 * 对于超过 10MB 的数据，仅计算前 5MB、中间 5MB (以文件中点为中心) 和后 5MB 的哈希值。
 * 分段计算并适时让出主线程，防止大文件导致 UI 卡顿 (Processed in chunks to yield main thread)
 */
export const hashArrayBuffer = async function (buffer: ArrayBuffer): Promise<string> {
  const size = buffer.byteLength
  let view: Uint8Array | null

  if (size <= FILE_HASH_THRESHOLD) {
    view = new Uint8Array(buffer)
  } else {
    // 大文件优化：拼接前 5MB、中间 5MB 和后 5MB (Optimize for large files: slice first, middle, and last 5MB)
    view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
    const fullView = new Uint8Array(buffer)

    // 添加边界保护：确保 subarray 不会超出 view 的预留空间 (Boundary protection: ensure subarray fits in view)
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
 * 内部工具函数：使用 fetch + Range 协议读取文件的指定范围 (Internal helper: Read file range using fetch + Range)
 */
async function readRange(app: App, path: string, offset: number, length: number): Promise<ArrayBuffer> {
  const url = app.vault.adapter.getResourcePath(path)

  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), 5000) // 5 秒超时

  try {
    const response = await nativeFetch(url, {
      headers: {
        'Range': `bytes=${offset}-${offset + length - 1}`
      },
      signal: controller.signal
    })

    if (response.status === 206 || response.status === 200) {
      let buffer = await response.arrayBuffer()
      // 如果服务器不支持 206 返回了 200 (全量)，或返回数据量超过预期，则进行截取以保持一致性
      // If server doesn't support 206 (returns 200) or returns more data than expected, slice to maintain consistency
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
 * 直接通过文件路径计算哈希 (优化：大文件仅读取头/中/尾，避免 OOM)
 * Calculate hash directly from file path (Optimization: read only head/tail for large files to avoid OOM)
 */
export const hashFileAsync = async function (app: App, path: string): Promise<string> {
  const stat = await app.vault.adapter.stat(path)
  if (!stat) return "0"

  const size = stat.size
  let view: Uint8Array

  if (size <= FILE_HASH_THRESHOLD) {
    // 小文件直接读取 (Read small files directly)
    const buffer = await app.vault.adapter.readBinary(path)
    view = new Uint8Array(buffer)
  } else {
    // 大文件优化：优先使用 fetch + Range 仅读取前 5MB、中间 5MB 和后 5MB (Large file optimization: try fetch head/middle/tail 5MB)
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

      // 强制截断至标准切片大小，防止 Uint8Array.set 越界 (Force slice to standard size to prevent RangeError)
      view.set(headUint8.subarray(0, Math.min(headUint8.length, FILE_HASH_SLICE_SIZE)), 0)
      view.set(midUint8.subarray(0, Math.min(midUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE)
      view.set(tailUint8.subarray(0, Math.min(tailUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE * 2)
    } catch (e) {
      dump(`hashFileAsync: readRange failed or timeout, falling back to full read for ${path}: ${(e as Error).message}`);
      // 兜底方案：加载完整文件内容 (Fallback: read full file)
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
 * 内部统一哈希计算逻辑 (Internal unified hashing logic)
 */
async function computeRollingHash(view: Uint8Array | null): Promise<string> {
  if (!view) return "0"
  let hash = 0
  const len = view.length
  const yieldSize = 512 * 1024 // 每 512KB 让出一次主线程 (Yield every 512KB)

  for (let i = 0; i < len; i++) {
    const byte = view[i]
    hash = (hash << 5) - hash + byte
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  const result = String(hash)
  view = null // 显式释放引用 (Explicitly release reference)
  return result
}


export const MAX_IN_MEMORY_FILE_SYNC_BYTES = 128 * 1024 * 1024


export const isLargeBinarySyncRisk = function (size: number, plugin: FastSync): boolean {
  if (plugin.settings.binarySyncLimitEnabled === false) return false
  const limitMb = plugin.settings.attachmentSyncLimit ?? 50
  return typeof size === "number" && size > limitMb * 1024 * 1024
}

export const describeBinarySyncLimit = function (plugin?: FastSync): string {
  const limitMb = plugin?.settings?.attachmentSyncLimit ?? 50
  return formatFileSize(limitMb * 1024 * 1024)
}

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
