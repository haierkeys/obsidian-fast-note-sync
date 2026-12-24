import type FastSync from "../../main";
import { EmptyNoteProbe } from "./empty_note_probe";
import { FileDownloadGuard } from "./file/file_download_guard";
import { FileDownloadCommitStore } from "./file/file_download_commit";
import { FileDownloadStorage } from "./file/file_download_storage";
import { FileUploadTracker } from "./file/file_upload_tracker";
import { SyncWatchdog } from "./sync_watchdog";
import { BatchSessionRegistry } from "./batch_sender";

/**
 * 同步子模块生命周期参与接口。
 * 各有状态子模块实现该接口并注册到 SyncRuntime 后，断线/取消/切库时可统一收口清理，
 * 无需在 websocket_manager / operator / main / setting 等入口逐个点名维护。
 *
 * Lifecycle participant contract for stateful sync sub-modules.
 * Registering with SyncRuntime lets disconnect/cancel/vault-reset events clean up
 * every stateful module through one central point without editing entry files.
 */
export interface SyncLifecycleParticipant {
  /** 连接断开时清理连接级状态 / Reset connection-scoped state on WebSocket close */
  onDisconnect?(): void;
  /** 手动取消同步时清理会话级状态 / Reset session-scoped state on manual cancelSync */
  onCancel?(): void;
  /** 切换远端库或重新导入配置时清理库级状态 / Reset vault-scoped state on vault change or re-import */
  onVaultReset?(plugin: FastSync): void;
}

/**
 * 同步运行时容器：聚合有状态子模块并统一分发生命周期事件。
 * Runtime container holding stateful sync sub-modules and dispatching lifecycle hooks.
 */
export class SyncRuntime {
  private readonly participants: SyncLifecycleParticipant[] = [];
  private readonly participantSet = new Set<SyncLifecycleParticipant>();

  /** 空白笔记探测状态机（#205） / Empty-note probe state machine (#205) */
  readonly emptyNoteProbe: EmptyNoteProbe;
  /** 下载提交竞态守卫 / Download commit race guard */
  readonly downloadGuard: FileDownloadGuard;
  /** 大文件下载中断标记持久化存储 / Persisted interrupted download-commit store */
  readonly downloadCommits: FileDownloadCommitStore;
  /** 下载分片存储与看门狗 / Download chunk storage and stalled-session watchdog */
  readonly downloadStorage: FileDownloadStorage;
  /** 附件上传会话追踪器 / Attachment upload session tracker */
  readonly uploadTracker: FileUploadTracker;
  /** 同步停滞看门狗 / Sync stall watchdog */
  readonly watchdog: SyncWatchdog;
  /** 上行批发送会话注册表 / Active batch-send session registry */
  readonly batchSessions: BatchSessionRegistry;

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
   * 注册一个生命周期参与者（幂等去重）
   * Register a lifecycle participant (idempotent).
   */
  register(participant: SyncLifecycleParticipant): void {
    if (this.participantSet.has(participant)) return;
    this.participantSet.add(participant);
    this.participants.push(participant);
  }

  /**
   * 断线统一清理入口（由 WebSocketManager.onClose 调用）
   * Unified disconnect cleanup (invoked from WebSocketManager.onClose).
   */
  onDisconnect(): void {
    for (const participant of this.participants) {
      participant.onDisconnect?.();
    }
  }

  /**
   * 取消同步统一清理入口（由 cancelSync 调用）
   * Unified cancel cleanup (invoked from cancelSync).
   */
  onCancel(): void {
    for (const participant of this.participants) {
      participant.onCancel?.();
    }
  }

  /**
   * 切换库/重新导入配置统一清理入口
   * Unified vault-reset cleanup (invoked on vault change or config re-import).
   */
  onVaultReset(plugin: FastSync): void {
    for (const participant of this.participants) {
      participant.onVaultReset?.(plugin);
    }
  }
}

const fallbackRuntimes = new WeakMap<FastSync, SyncRuntime>();
let latestRuntime: SyncRuntime | null = null;

function setLatestSyncRuntime(runtime: SyncRuntime): void {
  latestRuntime = runtime;
}

/**
 * 获取最近活跃的 SyncRuntime（仅用于兼容无参历史导出函数）
 * Return the most recently active SyncRuntime (solely for legacy parameterless exports).
 */
export function getLatestSyncRuntime(): SyncRuntime | null {
  return latestRuntime;
}

/**
 * 获取插件实例对应的 SyncRuntime；对于未经过 FastSync.onload 的轻量测试 mock 对象，
 * 自动通过 WeakMap 懒创建并缓存，保持单测向后兼容。
 *
 * Get the SyncRuntime attached to a plugin instance, falling back to a WeakMap-cached
 * instance for lightweight unit-test mock objects that don't construct FastSync directly.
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
