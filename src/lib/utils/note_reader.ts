import type { App, TFile } from "obsidian";
import { $ } from "../../i18n/lang";
import { formatFileSize } from "./common_utils";

/**
 * 当磁盘上非空文件（size > 0）无法读取或读出空文本时抛出的显式错误，避免被误当成空文件同步或写入空哈希。
 */
export class UnreadableNonEmptyFileError extends Error {
  readonly path: string
  readonly size: number

  constructor(path: string, size: number, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : ""
    const sizeLabel = size > 0 ? formatFileSize(size) : "unknown"
    const baseMessage = $("ui.conflict.non_empty_unreadable_desc", { size: sizeLabel })
    super(detail ? `${baseMessage}: ${detail}` : baseMessage)
    this.name = "UnreadableNonEmptyFileError"
    this.path = path
    this.size = size
  }
}

/**
 * 读取库内文本笔记并防范“非空文件读出空串或读取失败”被静默当成空文件。
 */
export async function readVaultNoteText(app: App, file: TFile): Promise<string> {
  const size = typeof file.stat?.size === "number" ? file.stat.size : 0
  const statSize = async (): Promise<number | null> => {
    const adapter = app?.vault?.adapter
    if (!adapter || typeof adapter.stat !== "function") return null
    try {
      const live = await adapter.stat(file.path)
      return live && typeof live.size === "number" ? live.size : null
    } catch {
      return null
    }
  }
  let content: string
  try {
    content = await app.vault.read(file)
  } catch (error) {
    const liveSize = (await statSize()) ?? size
    if (liveSize > 0) throw new UnreadableNonEmptyFileError(file.path, liveSize, error)
    throw error
  }
  if (typeof content !== "string") {
    throw new UnreadableNonEmptyFileError(file.path, size)
  }
  if (content.length === 0) {
    const liveSize = await statSize()
    if ((liveSize ?? size) === 0) return ""
    const effectiveSize = liveSize ?? size
    // 兼容仅含 BOM 字节（2/3 字节）的空文本文件，避免误判为不可读
    if ((effectiveSize === 3 || effectiveSize === 2) && typeof app?.vault?.readBinary === "function") {
      try {
        const buf = await app.vault.readBinary(file)
        const bytes = new Uint8Array(buf)
        const isUtf8BomOnly = bytes.length === 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        const isUtf16BomOnly = bytes.length === 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
        if (isUtf8BomOnly || isUtf16BomOnly) return ""
      } catch {
        // Fall through and report unreadable non-empty file
      }
    }
    throw new UnreadableNonEmptyFileError(file.path, effectiveSize)
  }
  return content
}

// A failed read supplies no merge input. Keep the status separate from valid empty text.
export async function readConflictSide(read: () => Promise<string>) {
  try {
    return { content: await read(), unreadable: false }
  } catch {
    return { content: "", unreadable: true }
  }
}
