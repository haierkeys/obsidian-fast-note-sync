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
 * Feeds one byte slice into a rolling hash state shared with computeRollingHash.
 * 把一段字节喂入与 computeRollingHash 相同的滚动哈希状态。
 */
function feedRollingHash(hash: number, bytes: Uint8Array): number {
  let value = hash
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 5) - value + bytes[i]
    value &= value
  }
  return value
}

/**
 * Computes 31^exp modulo 2^32 for combining segment hashes.
 * 计算 31^exp mod 2^32，用于拼接各段哈希。
 */
function pow31(exp: number): number {
  let result = 1
  let base = 31
  let n = exp
  while (n > 0) {
    if (n & 1) result = Math.imul(result, base) >>> 0
    base = Math.imul(base, base) >>> 0
    n = Math.floor(n / 2)
  }
  return result >>> 0
}

/**
 * Incrementally computes the same rolling hash as hashArrayBuffer/hashFileAsync while chunks
 * arrive, without re-reading a possibly edited file from disk after writing it.
 * 边接收分片边计算与 hashArrayBuffer/hashFileAsync 一致的滚动哈希，
 * 避免写盘后重读被用户编辑过的本地文件得到错误哈希。
 */
export class StreamingFileHash {
  private readonly whole: boolean
  private readonly ranges: Array<{ start: number; end: number; hash: number; length: number }> = []
  private position = 0
  private fullHash = 0

  constructor(private readonly size: number) {
    this.whole = size <= FILE_HASH_THRESHOLD
    if (!this.whole) {
      const midStart = computeMidSliceStart(size)
      const headLen = Math.min(size, FILE_HASH_SLICE_SIZE)
      const midLen = Math.min(FILE_HASH_SLICE_SIZE, Math.max(0, size - midStart))
      const tailStart = Math.max(0, size - FILE_HASH_SLICE_SIZE)
      this.ranges = [
        { start: 0, end: headLen, hash: 0, length: 0 },
        { start: midStart, end: midStart + midLen, hash: 0, length: 0 },
        { start: tailStart, end: size, hash: 0, length: 0 },
      ]
    }
  }

  /**
   * Adds the next contiguous chunk of received bytes.
   * 追加接收到的下一段连续分片字节。
   */
  update(bytes: Uint8Array): void {
    const start = this.position
    this.position += bytes.byteLength
    if (this.whole) {
      this.fullHash = feedRollingHash(this.fullHash, bytes)
      return
    }
    for (const range of this.ranges) {
      const from = Math.max(start, range.start)
      const to = Math.min(this.position, range.end)
      if (to <= from) continue
      range.hash = feedRollingHash(range.hash, bytes.subarray(from - start, to - start))
      range.length += to - from
    }
  }

  /**
   * Returns the decimal rolling hash string matching hashFileAsync for the same bytes.
   * 返回与同内容 hashFileAsync 一致的十进制滚动哈希字符串。
   */
  digest(): string {
    if (this.whole) return String(this.fullHash | 0)
    let combined = 0
    for (const range of this.ranges) {
      combined = (Math.imul(combined >>> 0, pow31(range.length)) + (range.hash >>> 0)) >>> 0
    }
    return String(combined | 0)
  }
}

/**
 * Give up a range read after this long without receiving any data.
 * 连续这么久没有收到数据即放弃范围读取。
 */
const RANGE_READ_IDLE_TIMEOUT_MS = 30000

/**
 * Reads byte ranges of a vault file via `fetch` with a `Range` header, without keeping the whole file in memory.
 *
 * Platforms answer the Range request differently, and the status code alone does not tell which bytes came back:
 * - desktop (Electron) returns just the requested range, but with status 200;
 * - iOS returns 206 for audio and video only; for other types it ignores Range and returns 200 with the whole file.
 * A 200 reply is therefore judged by its length: exactly the requested length is the range, anything longer is the
 * whole file, in which the range has to be located. For a whole-file reply, later reads further on in the file
 * continue the same stream instead of requesting the file again.
 *
 * 通过 `fetch` + `Range` 读取 vault 文件的字节范围，不把整个文件留在内存里。
 * 各平台对 Range 请求的应答不同，不能只看状态码：桌面端（Electron）只返回所请求的那一段，状态码却是 200；
 * iOS 只有影音文件返回 206，其他类型忽略 Range，返回 200 和整个文件。
 * 因此 200 应答要看长度：正好是所请求的长度就是那一段，更长则是整个文件，须自行定位。
 * 遇到整个文件时，之后向后的读取沿用同一条数据流，不重新请求。
 */
class FileRangeReader {
  private controller: AbortController | null = null
  private next: (() => Promise<Uint8Array | null>) | null = null
  private rest: Uint8Array = new Uint8Array(0)
  /**
   * Position in the file of the stream's next byte.
   * 数据流下一个字节在文件中的位置。
   */
  private position = 0

  constructor(private readonly app: App, private readonly path: string) {}

  /**
   * Read exactly `length` bytes at `offset`; throws if they are not available.
   * 在 `offset` 处读取恰好 `length` 个字节；读不满时抛错。
   */
  async read(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0)
    try {
      if (this.next && this.position <= offset) {
        try {
          await this.skip(offset - this.position)
          return await this.take(length)
        } catch {
          // The stream broke off: request the range once more
          // 数据流中断：重新请求一次
        }
      }
      return await this.request(offset, length)
    } catch (e) {
      this.close()
      throw e
    }
  }

  close(): void {
    this.controller?.abort()
    this.controller = null
    this.next = null
    this.rest = new Uint8Array(0)
  }

  private async request(offset: number, length: number): Promise<Uint8Array> {
    this.close()
    const controller = (this.controller = new AbortController())
    const response = await this.withTimeout(
      nativeFetch(this.app.vault.adapter.getResourcePath(this.path), {
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        signal: controller.signal,
      }),
    )
    if (response.status !== 200 && response.status !== 206) {
      throw new Error(`Failed to read file range via fetch (${response.status}): ${this.path}`)
    }
    const body = response.body?.getReader()
    if (body) {
      this.next = async () => {
        const { done, value } = await this.withTimeout(body.read())
        return done ? null : value
      }
    } else {
      let buffer: Uint8Array | null = new Uint8Array(await this.withTimeout(response.arrayBuffer()))
      this.next = async () => {
        const all = buffer
        buffer = null
        return all
      }
    }

    if (response.status === 206) {
      const start = /^bytes (\d+)-/.exec(response.headers.get("Content-Range") ?? "")
      if (start && Number(start[1]) !== offset) throw new Error(`Unexpected range in reply: ${this.path}`)
      const range = await this.take(length)
      this.close()
      return range
    }

    const first = await this.take(length)
    if (!(await this.fill())) {
      // The reply is exactly this long: it is the requested range
      // 应答正好这么长：就是所请求的那一段
      this.close()
      return first
    }
    // The whole file: `first` is its beginning
    // 整个文件：`first` 是文件开头
    this.position = length
    if (offset === 0) return first
    const overlap = first.subarray(Math.min(offset, length))
    if (offset > length) await this.skip(offset - length)
    const range = new Uint8Array(length)
    range.set(overlap)
    range.set(await this.take(length - overlap.length), overlap.length)
    return range
  }

  /**
   * Make sure `rest` holds data; returns false at the end of the stream.
   * 保证 `rest` 里有数据；数据流结束时返回 false。
   */
  private async fill(): Promise<boolean> {
    while (this.rest.length === 0) {
      const chunk = await this.next?.()
      if (!chunk) return false
      this.rest = chunk
    }
    return true
  }

  private async take(length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length)
    let done = 0
    while (done < length) {
      if (!(await this.fill())) throw new Error(`File ended early: ${this.path}`)
      const part = this.rest.subarray(0, length - done)
      out.set(part, done)
      done += part.length
      this.rest = this.rest.subarray(part.length)
    }
    this.position += length
    return out
  }

  private async skip(length: number): Promise<void> {
    let left = length
    while (left > 0) {
      if (!(await this.fill())) throw new Error(`File ended early: ${this.path}`)
      const step = Math.min(left, this.rest.length)
      this.rest = this.rest.subarray(step)
      left -= step
    }
    this.position += length
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T> {
    let timer = 0
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => {
            this.controller?.abort()
            reject(new Error(`Read file range timeout (${RANGE_READ_IDLE_TIMEOUT_MS / 1000}s without data) for: ${this.path}`))
          }, RANGE_READ_IDLE_TIMEOUT_MS)
        }),
      ])
    } finally {
      window.clearTimeout(timer)
    }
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
    const reader = new FileRangeReader(app, path)
    try {
      view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
      view.set(await reader.read(0, FILE_HASH_SLICE_SIZE), 0)
      view.set(await reader.read(midOffset, Math.min(FILE_HASH_SLICE_SIZE, size - midOffset)), FILE_HASH_SLICE_SIZE)
      view.set(await reader.read(Math.max(0, size - FILE_HASH_SLICE_SIZE), FILE_HASH_SLICE_SIZE), FILE_HASH_SLICE_SIZE * 2)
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
    } finally {
      reader.close()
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
  return String(hash)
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
