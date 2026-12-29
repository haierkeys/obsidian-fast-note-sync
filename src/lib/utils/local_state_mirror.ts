import { normalizePath, TFolder } from "obsidian";
import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";
import { getPluginDir, configAddPathExcluded } from "./path_rules";
import { sleep } from "./common_utils";

/*
 * Vault file mirror for localStorage-backed state and folder emptiness wait helper.
 * 用于 localStorage 状态兜底恢复的本地文件镜像器及等待目录为空工具。
 */

/**
 * Local state file mirror: mirrors a piece of localStorage-only state into a file inside the vault,
 * so it can be recovered after mobile WebView localStorage gets cleared by the system (file hash map /
 * config hash map / folder snapshot, etc). The mirror path lives under the plugin dir and is excluded
 * from config sync via `configAddPathExcluded` at construction time (in-memory exclusion, unaffected by
 * the same localStorage-clearing issue).
 * 本地状态文件镜像器：把某个纯 localStorage 状态额外镜像一份到 vault 内的文件，
 * 用于移动端 WebView localStorage 被系统清除后的兜底恢复（文件哈希表/配置哈希表/目录快照等）。
 * 镜像文件路径挂在插件目录下，构造时即通过 `configAddPathExcluded` 挡在配置同步之外
 * （内存级排除，不依赖 localStorage，因此不会被同样的清除问题连带影响）。
 */
export class LocalStateFileMirror {
  private plugin: FastSync;
  private mirrorPath: string;
  private latestData: string | null = null;
  // Whether `latestData` has not been persisted yet.
  // 是否存在尚未落盘的最新数据。
  private pendingWrite: boolean = false;
  // Write serialization: do not start a concurrent write while one is in-flight; mark to rerun once it finishes.
  // 写入串行化：写入在途时不并发发起新写入，仅记下需要在写完后重跑一次。
  private isWriting: boolean = false;
  private rerunAfterWrite: boolean = false;
  private writeTimer: number | null = null;
  private activeWrite: Promise<void> | null = null;
  private lastWriteOk: boolean = true;

  /**
   * Initializes the mirror under the plugin directory and excludes it from config sync.
   * 在插件目录下初始化镜像文件路径，并将其排除在配置同步之外。
   *
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param fileName Mirror file name under the plugin directory / 插件目录下的镜像文件名
   * @example
   * ```ts
   * const mirror = new LocalStateFileMirror(plugin, "fileHashMap.json");
   * ```
   */
  constructor(plugin: FastSync, fileName: string) {
    this.plugin = plugin;
    this.mirrorPath = `${getPluginDir(plugin)}/${fileName}`;
    // Exclude from config sync so the mirror file itself is never synced as a config item.
    // 挡在配置同步之外，防止镜像文件本身被当作配置项同步。
    configAddPathExcluded(this.mirrorPath, plugin);
  }

  /**
   * Reads the mirror file contents, returning `null` when missing or on error without showing a toast.
   * 读取镜像文件内容；不存在或异常均返回 `null`，绝不弹 toast。
   *
   * @returns Mirror file content string or `null` / 镜像文件内容字符串或 `null`
   * @example
   * ```ts
   * const raw = await mirror.read();
   * ```
   */
  async read(): Promise<string | null> {
    try {
      const exists = await this.plugin.app.vault.adapter.exists(this.mirrorPath);
      if (!exists) return null;
      return await this.plugin.app.vault.adapter.read(this.mirrorPath);
    } catch (error) {
      dump(`LocalStateFileMirror: failed to read mirror file: ${this.mirrorPath}`, error);
      return null;
    }
  }

  /**
   * Schedules a debounced write (2000ms) with latest-wins semantics across repeated calls.
   * 安排一次防抖写入（2000ms），采用 latest-wins：期间多次调用只保留最新一份数据。
   *
   * @param data Serialized state payload to mirror / 待镜像的序列化状态数据
   * @example
   * ```ts
   * mirror.scheduleWrite(JSON.stringify(hashMap));
   * ```
   */
  scheduleWrite(data: string): void {
    this.latestData = data;
    this.pendingWrite = true;
    if (this.writeTimer) window.clearTimeout(this.writeTimer);
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      this.doWrite();
    }, 2000);
  }

  /**
   * Persists the latest data serially; marks a rerun when a write is already in flight and only dumps failures.
   * 串行化落盘：写入在途时只标记需要重跑，绝不并发 `adapter.write`；写失败只 dump，不弹 toast。
   */
  private doWrite(): void {
    if (!this.pendingWrite || this.latestData === null) return;
    if (this.isWriting) {
      this.rerunAfterWrite = true;
      return;
    }
    this.isWriting = true;
    this.pendingWrite = false;
    const data = this.latestData;
    const writePromise = this.plugin.app.vault.adapter.write(this.mirrorPath, data)
      .then(() => {
        this.lastWriteOk = true;
      })
      .catch((error) => {
        this.lastWriteOk = false;
        dump(`LocalStateFileMirror: failed to write mirror file: ${this.mirrorPath}`, error);
      })
      .finally(() => {
        this.isWriting = false;
        if (this.activeWrite === writePromise) {
          this.activeWrite = null;
        }
        if (this.rerunAfterWrite) {
          this.rerunAfterWrite = false;
          this.pendingWrite = true;
          this.doWrite();
        }
      });
    this.activeWrite = writePromise;
  }

  /**
   * Cancels the debounce timer and triggers an immediate write if data is pending (fire-and-forget).
   * 若有未落盘的数据，取消防抖计时器并立即触发一次写入（同步上下文调用，忽略返回的 Promise）。
   *
   * @example
   * ```ts
   * mirror.flush();
   * ```
   */
  flush(): void {
    if (this.writeTimer) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!this.pendingWrite) return;
    this.doWrite();
  }

  /**
   * Cancels the debounce timer, triggers any pending write immediately, and awaits completion.
   * 取消防抖计时器，立即触发未落盘写入，并等待写入完成。
   *
   * @returns True if the final write succeeded (or nothing was pending), false on adapter error / 最终写入成功（或无待写数据）返回 true，写入异常返回 false
   */
  async flushAsync(): Promise<boolean> {
    this.flush();
    while (this.activeWrite || this.pendingWrite) {
      if (!this.activeWrite && this.pendingWrite) {
        this.doWrite();
      }
      if (this.activeWrite) {
        await this.activeWrite;
      }
    }
    return this.lastWriteOk;
  }
}

/**
 * Waits until a vault folder becomes empty or no longer exists, up to `timeoutMs`.
 * 等待文件夹变为空（或已不存在），最长等待 `timeoutMs` 毫秒。
 *
 * @param path Vault-relative folder path / 相对于 Vault 根目录的文件夹路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param timeoutMs Maximum wait time in milliseconds (default 10000) / 最大等待时间（毫秒，默认 10000）
 * @returns True if the folder is empty or gone before timeout; otherwise false / 超时前已空或已不存在则返回 true，否则返回 false
 * @example
 * ```ts
 * const empty = await waitForFolderEmpty("Archive", plugin, 5000)
 * ```
 */
export const waitForFolderEmpty = async function (path: string, plugin: FastSync, timeoutMs: number = 10000): Promise<boolean> {
  const startTime = Date.now()
  const normalizedPath = normalizePath(path)

  while (Date.now() - startTime < timeoutMs) {
    const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
    if (!(folder instanceof TFolder)) {
      // Folder no longer exists; treat as empty.
      // 文件夹已经不存在了，也算成功。
      return true
    }

    if (folder.children.length === 0) {
      // Folder is now empty.
      // 文件夹已空。
      return true
    }

    dump(`Waiting for folder to be empty: ${normalizedPath} (${folder.children.length} items remaining)`)
    // Retry after a short delay.
    // 短暂等待后重试。
    await sleep(100)
  }

  dump(`Timeout waiting for folder to be empty: ${normalizedPath}`)
  return false
}
