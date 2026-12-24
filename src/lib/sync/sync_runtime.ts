import type FastSync from "../../main";
import { EmptyNoteProbe } from "./empty_note_probe";
import { FileDownloadGuard } from "./file/file_download_guard";
import { FileDownloadCommitStore } from "./file/file_download_commit";
import { FileDownloadStorage } from "./file/file_download_storage";
import { FileUploadTracker } from "./file/file_upload_tracker";
import { SyncWatchdog } from "./sync_watchdog";
import { BatchSessionRegistry } from "./batch_sender";

/**
 * Lifecycle participant contract for stateful sync sub-modules.
 * Registering with SyncRuntime lets disconnect/cancel/vault-reset events clean up
 * every stateful module through one central point without editing entry files.
 * 同步子模块生命周期参与接口。
 * 各有状态子模块实现该接口并注册到 SyncRuntime 后，断线/取消/切库时可统一收口清理，
 * 无需在 websocket_manager、operator、main、setting 等入口逐个点名维护。
 */
export interface SyncLifecycleParticipant {
  /**
   * Reset connection-scoped state on WebSocket close.
   * 连接断开时清理连接级状态。
   */
  onDisconnect?(): void;
  /**
   * Reset session-scoped state on manual cancelSync.
   * 手动取消同步时清理会话级状态。
   */
  onCancel?(): void;
  /**
   * Reset vault-scoped state on vault change or re-import.
   * 切换远端库或重新导入配置时清理库级状态。
   */
  onVaultReset?(plugin: FastSync): void;
}

/**
 * Runtime container holding stateful sync sub-modules and dispatching lifecycle hooks.
 * 同步运行时容器：聚合有状态子模块并统一分发生命周期事件。
 */
export class SyncRuntime {
  private readonly participants: SyncLifecycleParticipant[] = [];
  private readonly participantSet = new Set<SyncLifecycleParticipant>();

  /**
   * Empty-note probe state machine (#205).
   * 空白笔记探测状态机（#205）。
   */
  readonly emptyNoteProbe: EmptyNoteProbe;
  /**
   * Download commit race guard.
   * 下载提交竞态守卫。
   */
  readonly downloadGuard: FileDownloadGuard;
  /**
   * Persisted interrupted download-commit store.
   * 大文件下载中断标记持久化存储。
   */
  readonly downloadCommits: FileDownloadCommitStore;
  /**
   * Download chunk storage and stalled-session watchdog.
   * 下载分片存储与看门狗。
   */
  readonly downloadStorage: FileDownloadStorage;
  /**
   * Attachment upload session tracker.
   * 附件上传会话追踪器。
   */
  readonly uploadTracker: FileUploadTracker;
  /**
   * Sync stall watchdog.
   * 同步停滞看门狗。
   */
  readonly watchdog: SyncWatchdog;
  /**
   * Active batch-send session registry.
   * 上行批发送会话注册表。
   */
  readonly batchSessions: BatchSessionRegistry;

  /**
   * Creates a SyncRuntime instance, initializes stateful sub-modules, and registers lifecycle hooks.
   * 创建 SyncRuntime 实例，初始化各有状态子模块并注册生命周期钩子。
   */
  constructor() {
    this.emptyNoteProbe = new EmptyNoteProbe();
    this.downloadGuard = new FileDownloadGuard();
    this.downloadCommits = new FileDownloadCommitStore();
    this.downloadStorage = new FileDownloadStorage();
    this.uploadTracker = new FileUploadTracker();
    this.watchdog = new SyncWatchdog();
    this.batchSessions = new BatchSessionRegistry();
    this.register(this.emptyNoteProbe);
    this.register(this.downloadGuard);
    this.register(this.downloadCommits);
    this.register(this.uploadTracker);
    this.register(this.batchSessions);
    setLatestSyncRuntime(this);
  }

  /**
   * Register a lifecycle participant (idempotent).
   * 注册一个生命周期参与者（幂等去重）。
   * @param participant Lifecycle participant to register / 待注册的生命周期参与者
   */
  register(participant: SyncLifecycleParticipant): void {
    if (this.participantSet.has(participant)) return;
    this.participantSet.add(participant);
    this.participants.push(participant);
  }

  /**
   * Unified disconnect cleanup (invoked from WebSocketManager.onClose).
   * 断线统一清理入口（由 WebSocketManager.onClose 调用）。
   */
  onDisconnect(): void {
    for (const participant of this.participants) {
      participant.onDisconnect?.();
    }
  }

  /**
   * Unified cancel cleanup (invoked from cancelSync).
   * 取消同步统一清理入口（由 cancelSync 调用）。
   */
  onCancel(): void {
    for (const participant of this.participants) {
      participant.onCancel?.();
    }
  }

  /**
   * Unified vault-reset cleanup (invoked on vault change or config re-import).
   * 切换库/重新导入配置统一清理入口。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  onVaultReset(plugin: FastSync): void {
    for (const participant of this.participants) {
      participant.onVaultReset?.(plugin);
    }
  }
}

const fallbackRuntimes = new WeakMap<FastSync, SyncRuntime>();
let latestRuntime: SyncRuntime | null = null;

/**
 * Updates the module-level reference to the most recently active SyncRuntime.
 * 更新模块级记录的最近活跃 SyncRuntime 引用。
 * @param runtime Active SyncRuntime instance / 当前活跃的 SyncRuntime 实例
 */
function setLatestSyncRuntime(runtime: SyncRuntime): void {
  latestRuntime = runtime;
}

/**
 * Return the most recently active SyncRuntime (solely for legacy parameterless exports).
 * 获取最近活跃的 SyncRuntime（仅用于兼容无参历史导出函数）。
 * @returns Most recently active SyncRuntime or null / 最近活跃的 SyncRuntime 或 null
 */
export function getLatestSyncRuntime(): SyncRuntime | null {
  return latestRuntime;
}

/**
 * Get the SyncRuntime attached to a plugin instance, falling back to a WeakMap-cached
 * instance for lightweight unit-test mock objects that don't construct FastSync directly.
 * 获取插件实例对应的 SyncRuntime；对于未经过 FastSync.onload 的轻量测试 mock 对象，
 * 自动通过 WeakMap 懒创建并缓存，保持单测向后兼容。
 * @param plugin FastSync plugin instance or test mock / FastSync 插件实例或测试 mock 对象
 * @returns Associated SyncRuntime instance / 对应的 SyncRuntime 实例
 */
export function getSyncRuntime(plugin: FastSync): SyncRuntime {
  const attached = (plugin as { syncRuntime?: SyncRuntime }).syncRuntime;
  if (attached) {
    latestRuntime = attached;
    return attached;
  }
  let runtime = fallbackRuntimes.get(plugin);
  if (!runtime) {
    runtime = new SyncRuntime();
    fallbackRuntimes.set(plugin, runtime);
  }
  latestRuntime = runtime;
  return runtime;
}
