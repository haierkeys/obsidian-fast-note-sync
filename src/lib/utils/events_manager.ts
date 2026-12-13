import { TAbstractFile, Platform, TFile, TFolder, Menu, MenuItem, normalizePath, EventRef } from "obsidian";

import { noteModify, noteDelete, noteRename, noteDeleteByPath } from "../sync/operator_note";
import { fileModify, fileDelete, fileRename, fileDeleteByPath } from "../sync/operator_file";
import { folderModify, folderDelete, folderRename } from "../sync/operator_folder";
import { NoteHistoryModal } from "../../views/note-history/history-modal";
import { dump, getConfigSyncCustomDirs, isPathInConfigSyncDirs } from "./helpers";
import { ShareModal } from "../../views/share-modal";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

interface VaultWithRawEvent {
  on(name: "raw", callback: (path: string) => void): EventRef;
}

interface AdapterWithHiddenWatch {
  watchHiddenRecursive: (path: string) => Promise<void> | void;
}

function hasWatchHiddenRecursive(adapter: unknown): adapter is AdapterWithHiddenWatch {
  return (
    adapter !== null &&
    typeof adapter === "object" &&
    "watchHiddenRecursive" in adapter &&
    typeof (adapter as { watchHiddenRecursive?: unknown }).watchHiddenRecursive === "function"
  );
}

export class EventManager {
  private static readonly REGISTER_RETRY_INTERVAL_MS = 1000
  private static readonly MAX_REGISTER_RETRIES = 1800
  private static readonly AUTH_RETRY_INTERVAL_MS = 1500
  private static readonly MAX_AUTH_RETRIES = 40

  private plugin: FastSync
  private rawEventTimers: Map<string, number> = new Map()
  private authRetryTimers: Map<string, number> = new Map()
  // 保存待处理的重命名文件的路径，用于跳过同时触发的 modify 事件
  private pendingRenamePaths: Set<string> = new Set()
  // 追踪链式重命名的原始路径映射 (newPath -> originalOldPath)，用于 A -> B -> C 折叠为 A -> C
  private pendingRenameOrigin: Map<string, string> = new Map()
  private blurTimer: number | null = null
  private resumeTimer: number | null = null
  private registerRetryTimer: number | null = null
  private registerRetryCount: number = 0
  private isRegistered: boolean = false
  private cleanupRegistered: boolean = false
  private windowListenersAttached: boolean = false

  constructor(plugin: FastSync) {
    this.plugin = plugin
  }

  public registerEvents() {
    if (this.isRegistered) return

    if (!this.cleanupRegistered) {
      this.cleanupRegistered = true
      this.plugin.register(() => {
        dump("EventManager: cleaning up")
        this.stop()
        if (this.windowListenersAttached) {
          window.removeEventListener("focus", this.onWindowFocus)
          window.removeEventListener("blur", this.onWindowBlur)
          document.removeEventListener("visibilitychange", this.onVisibilityChange)
          window.removeEventListener("online", this.onOnline)
          window.removeEventListener("offline", this.onOffline)
          this.windowListenersAttached = false
        }
      })
    }

    // 哈希表未就绪时定时重试，而非永久放弃事件注册
    if (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
      if (this.registerRetryCount >= EventManager.MAX_REGISTER_RETRIES) {
        dump("EventManager: 文件哈希管理器等待超时，停止重试事件注册")
        return
      }
      if (this.registerRetryTimer === null) {
        this.registerRetryCount++
        dump(`EventManager: 文件哈希管理器未就绪, 安排第 ${this.registerRetryCount} 次重试注册`)
        this.registerRetryTimer = window.setTimeout(() => {
          this.registerRetryTimer = null
          this.registerEvents()
        }, EventManager.REGISTER_RETRY_INTERVAL_MS)
      }
      return
    }

    if (this.registerRetryTimer !== null) {
      window.clearTimeout(this.registerRetryTimer)
      this.registerRetryTimer = null
    }
    this.registerRetryCount = 0
    this.isRegistered = true

    const { app } = this.plugin

    // --- Vault Events ---
    this.plugin.registerEvent(app.vault.on("create", this.watchModify))
    this.plugin.registerEvent(app.vault.on("modify", this.watchModify))
    this.plugin.registerEvent(app.vault.on("delete", this.watchDelete))
    this.plugin.registerEvent(app.vault.on("rename", this.watchRename))
    this.plugin.registerEvent((app.vault as unknown as VaultWithRawEvent).on("raw", this.watchRaw))

    // --- Workspace Events ---
    this.plugin.registerEvent(app.workspace.on("file-menu", this.watchFileMenu))

    // --- Window / Document Events ---
    window.addEventListener("focus", this.onWindowFocus)
    window.addEventListener("blur", this.onWindowBlur)
    document.addEventListener("visibilitychange", this.onVisibilityChange)
    window.addEventListener("online", this.onOnline)
    window.addEventListener("offline", this.onOffline)
    this.windowListenersAttached = true

    // --- Custom Hidden Config Sync Dirs (Issue #288) ---
    this.watchCustomHiddenDirs()
  }

  /**
   * 为自定义配置同步中的隐藏目录 (如 .agents) 启用递归文件监听 (桌面端 adapter 支持时)
   */
  public watchCustomHiddenDirs(): void {
    if (!this.plugin.settings.configSyncEnabled) return
    const adapter = this.plugin.app.vault.adapter
    if (!hasWatchHiddenRecursive(adapter)) return

    const customDirs = getConfigSyncCustomDirs(this.plugin)
    for (const dir of customDirs) {
      const normalizedDir = normalizePath(dir)
      const hasHiddenSegment = normalizedDir.split("/").some((segment) => segment.startsWith("."))
      if (!hasHiddenSegment) continue

      void (async () => {
        try {
          if (await adapter.exists(normalizedDir)) {
            await adapter.watchHiddenRecursive(normalizedDir)
            dump(`EventManager: watching hidden config sync dir: ${normalizedDir}`)
          }
        } catch (error) {
          dump(`EventManager: failed to watch hidden config dir ${normalizedDir}`, error)
        }
      })()
    }
  }

  /**
   * 停止所有定时器并清除任务状态
   * Stop all timers and clear task status
   */
  public stop() {
    this.rawEventTimers.forEach((timer) => window.clearTimeout(timer))
    this.rawEventTimers.clear()
    this.authRetryTimers.forEach((timer) => window.clearTimeout(timer))
    this.authRetryTimers.clear()
    this.pendingRenamePaths.clear()
    this.pendingRenameOrigin.clear()
    if (this.registerRetryTimer !== null) {
      window.clearTimeout(this.registerRetryTimer)
      this.registerRetryTimer = null
    }
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.resumeTimer !== null) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
  }

  /**
   * 回到前台后的重连：focus 与 visibilitychange 通常会连着各触发一次，
   * 这里做 1s 去抖并只在连接确实断开时才重连，避免一次切前台触发两轮同步。
   * Foreground resume reconnect: focus and visibilitychange usually both fire, so debounce
   * for 1s and only reconnect when the socket is actually down — one resume, one sync.
   */
  private scheduleResumeReconnect(source: string) {
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer)
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null
      if (this.plugin.websocket?.isConnected()) {
        dump(`Resume reconnect skipped (${source}): connection still alive`)
        return
      }
      this.plugin.websocket?.triggerReconnect()
    }, 1000)
  }

  private onOnline = () => {
    dump(`Network restored (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.triggerReconnect()
    }
  }

  private onOffline = () => {
    dump(`Network lost (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.unRegister()
    }
  }

  private onWindowFocus = () => {
    if (Platform.isMobile) {
      dump("Obsidian Mobile Focus")
      if (this.blurTimer !== null) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
        dump("Obsidian Mobile Focus (Timer cancelled)")
      }
      dump("Obsidian Mobile Plugin Focus")
      // 回到前台重置退避计数器并重连（与 visibilitychange 合并去抖）
      // Reset backoff counter and reconnect on foreground (debounced with visibilitychange)
      this.scheduleResumeReconnect("focus")
    }
  }

  private onWindowBlur = () => {
    dump("Obsidian Mobile Blur")
    if (Platform.isMobile) {
      if (this.plugin.settings.mobileBlurPauseEnabled) {
        dump("Obsidian Mobile Plugin Blur (Waiting 30s)")
        if (this.blurTimer !== null) window.clearTimeout(this.blurTimer)
        this.blurTimer = window.setTimeout(() => {
          dump("Obsidian Mobile Blur (Executing)")
          this.plugin.websocket?.unRegister()
          this.blurTimer = null
        }, 30000)
      }
    }
  }

  private onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      if (this.plugin.settings.autoPauseMinimized) {
        dump("Obsidian 已最小化，自动暂停同步")
        this.plugin.websocket?.unRegister()
      }
    } else {
      if (this.blurTimer !== null) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
      }
      // 恢复可见时重置退避计数器并重连（与 focus 合并去抖）
      // Reset backoff counter and reconnect when visible again (debounced with focus)
      this.scheduleResumeReconnect("visibilitychange")
      // 恢复前台时刷新分享状态（覆盖短暂后台期间其他设备变更分享的场景）
      // Refresh share state on foreground resume (covers share changes by other devices during brief background)
      void this.plugin.shareIndicatorManager?.syncWithServer()
    }
  }

  private clearAuthRetryTimer(key: string) {
    const existing = this.authRetryTimers.get(key)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      this.authRetryTimers.delete(key)
    }
  }

  private scheduleAuthRetry(key: string, action: () => void, attempt: number = 0) {
    this.clearAuthRetryTimer(key)
    if (attempt >= EventManager.MAX_AUTH_RETRIES) {
      dump(`EventManager: auth retry limit reached, dropping queued event for ${key}`)
      this.pendingRenameOrigin.delete(key)
      return
    }
    const timer = window.setTimeout(() => {
      this.authRetryTimers.delete(key)
      // 重试时重新校验同步模式设置
      if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) {
        this.pendingRenameOrigin.delete(key)
        return
      }
      if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
        this.scheduleAuthRetry(key, action, attempt + 1)
        return
      }
      action()
    }, EventManager.AUTH_RETRY_INTERVAL_MS)
    this.authRetryTimers.set(key, timer)
  }

  private isMarkdownPath(path: string): boolean {
    return path.toLowerCase().endsWith(".md")
  }

  private extractExtension(path: string): string {
    const baseName = path.split(/[\\/]/).pop() ?? ""
    const dotIndex = baseName.lastIndexOf(".")
    if (dotIndex <= 0 || dotIndex === baseName.length - 1) return ""
    return baseName.substring(dotIndex + 1).toLowerCase()
  }

  private watchModify = (file: TAbstractFile, ctx?: unknown) => {
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // 检查 WebSocket 认证状态：未认证时排队重试，避免断连/重连瞬间静默丢事件
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      dump(`EventManager: WebSocket not authenticated, queuing modify retry for ${file.path}`)
      this.scheduleAuthRetry(file.path, () => this.watchModify(file, ctx))
      return
    }
    this.clearAuthRetryTimer(file.path)

    // 重命名会同时触发 rename 和 modify 事件，但只需要发送 rename 消息即可完成处理，因此跳过 modify 事件
    if (this.pendingRenamePaths.has(file.path)) {
      dump(`Modify skipped due to pending rename: ${file.path}`)
      return
    }

    this.runWithDelay(file.path, async () => {
      if (file instanceof TFile) {
        if (this.isMarkdownPath(file.path)) {
          await noteModify(file, this.plugin, true)
        } else {
          await fileModify(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        await folderModify(file, this.plugin, true)
      }
    })
  }

  private watchDelete = (file: TAbstractFile, ctx?: unknown) => {
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // 检查 WebSocket 认证状态：未认证时排队重试，避免断连/重连瞬间静默丢事件
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      dump(`EventManager: WebSocket not authenticated, queuing delete retry for ${file.path}`)
      this.scheduleAuthRetry(file.path, () => this.watchDelete(file, ctx))
      return
    }
    this.clearAuthRetryTimer(file.path)

    this.runWithDelay(file.path, async () => {
      if (file instanceof TFile) {
        if (this.isMarkdownPath(file.path)) {
          await noteDelete(file, this.plugin, true)
        } else {
          await fileDelete(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        await folderDelete(file, this.plugin, true)
      }
    })
  }

  private watchRename = (file: TAbstractFile, oldFile: string, ctx?: unknown) => {
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // 解析链式重命名起点 (A -> B -> C 折叠为 A -> C)
    const effectiveOldPath = this.pendingRenameOrigin.get(oldFile) ?? oldFile

    // 检查 WebSocket 认证状态：未认证时排队重试，并保留链式重命名起点
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.clearAuthRetryTimer(oldFile)
      this.pendingRenameOrigin.delete(oldFile)
      if (effectiveOldPath === file.path) {
        this.clearAuthRetryTimer(file.path)
        return
      }
      this.pendingRenameOrigin.set(file.path, effectiveOldPath)
      dump(`EventManager: WebSocket not authenticated, queuing rename retry for ${effectiveOldPath} -> ${file.path}`)
      this.scheduleAuthRetry(file.path, () => {
        const origin = this.pendingRenameOrigin.get(file.path) ?? effectiveOldPath
        this.pendingRenameOrigin.delete(file.path)
        this.watchRename(file, origin, ctx)
      })
      return
    }

    this.clearAuthRetryTimer(oldFile)
    this.clearAuthRetryTimer(file.path)

    // 清除旧路径和新路径上可能存在的定时器，并释放旧目标路径的 pendingRenamePaths
    this.clearTimer(oldFile)
    this.clearTimer(file.path)

    // A -> B -> A 改回原路径，无需发送重命名
    if (effectiveOldPath === file.path) {
      return
    }

    // 记录待处理重命名起点与路径，用于跳过同时触发的 modify 事件及折叠后续链式重命名
    this.pendingRenameOrigin.set(file.path, effectiveOldPath)
    this.pendingRenamePaths.add(file.path)

    const delay = this.plugin.settings.syncUpdateDelay || 0

    const executeRename = async () => {
      try {
        if (file instanceof TFile) {
          // 对比新文件名和旧文件名后缀是否一致（基于 basename，忽略目录中的点），不一致时按删除 + 新建处理
          const oldExt = this.extractExtension(effectiveOldPath)
          const newExt = (file.extension || "").toLowerCase()
          const isDiffFileType = newExt !== oldExt
          if (isDiffFileType) {
            // 修复：rename 完成后旧路径的 TFile 已不存在，直接使用路径字符串避免空指针崩溃
            this.runWithDelay(
              effectiveOldPath,
              async () => {
                if (this.isMarkdownPath(effectiveOldPath)) await noteDeleteByPath(effectiveOldPath, this.plugin)
                else await fileDeleteByPath(effectiveOldPath, this.plugin)
              },
              0,
            )

            this.runWithDelay(
              file.path,
              async () => {
                // 如果新文件是 markdown 文件，则发送笔记创建消息，否则发送文件创建消息
                if (this.isMarkdownPath(file.path)) await noteModify(file, this.plugin, true)
                else await fileModify(file, this.plugin, true)
              },
              0,
            )
          } else {
            if (this.isMarkdownPath(file.path)) {
              await noteRename(file, effectiveOldPath, this.plugin, true)
            } else {
              await fileRename(file, effectiveOldPath, this.plugin, true)
            }
          }
        } else if (file instanceof TFolder) {
          await folderRename(file, effectiveOldPath, this.plugin, true)
        }
      } finally {
        // 重命名任务完成后，移除待处理标志
        this.pendingRenamePaths.delete(file.path)
        if (this.pendingRenameOrigin.get(file.path) === effectiveOldPath) {
          this.pendingRenameOrigin.delete(file.path)
        }
      }
    }

    if (delay <= 0) {
      this.pendingRenameOrigin.delete(file.path)
      void executeRename()
    } else {
      const timer = window.setTimeout(() => {
        this.rawEventTimers.delete(file.path)
        this.pendingRenameOrigin.delete(file.path)
        void executeRename()
      }, delay)
      this.rawEventTimers.set(file.path, timer)
    }
  }

  private watchRaw = (path: string, ctx?: unknown) => {
    if (!path) return

    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    // 路径安全性校验
    if (!isPathInConfigSyncDirs(path, this.plugin)) return

    this.runWithDelay(
      path,
      async () => {
        if (this.plugin.configManager) {
          await this.plugin.configManager.handleRawEvent(normalizePath(path), true)
        }
      },
      300,
    )
  }

  /**
   * 清除指定 key 的定时器及关联的待处理重命名标记
   * @param key 定时器的 key（文件路径）
   */
  private clearTimer(key: string) {
    const existing = this.rawEventTimers.get(key)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      this.rawEventTimers.delete(key)
    }
    this.pendingRenamePaths.delete(key)
    this.pendingRenameOrigin.delete(key)
  }

  /**
   * 延迟执行同步任务（由各 operator 内部管理文件锁，避免外层重复加锁造成自竞争）
   * @param key 任务唯一标识（通常是文件路径）
   * @param task 待执行的任务（支持 async）
   * @param delayset 额外延迟时间
   */
  private runWithDelay(key: string, task: () => void | Promise<void>, delayset: number = 0) {
    // 如果已有相同 key 的定时器，先清除
    this.clearTimer(key)

    const delay = (this.plugin.settings.syncUpdateDelay || 0) + delayset

    if (delay <= 0) {
      void Promise.resolve(task()).catch((error) => {
        dump(`EventManager: task failed for ${key}`, error)
      })
      return
    }

    const timer = window.setTimeout(() => {
      this.rawEventTimers.delete(key)
      void Promise.resolve(task()).catch((error) => {
        dump(`EventManager: delayed task failed for ${key}`, error)
      })
    }, delay)

    this.rawEventTimers.set(key, timer)
  }

  private watchFileMenu = (menu: Menu, file: TAbstractFile) => {
    if (!(file instanceof TFile) || !this.isMarkdownPath(file.path)) return

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.history.title"))
        .setIcon("history")
        .onClick(() => {
          new NoteHistoryModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.share.title"))
        .setIcon("share-2")
        .onClick(() => {
          new ShareModal(this.plugin.app, this.plugin, file.path).open()
        })
    })

  }
}
