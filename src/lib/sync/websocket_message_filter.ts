import { dump } from "../utils/helpers";
import { isEmptyNoteProbePending } from "./empty_note_probe";
import * as WSAction from "./websocket_action";
import type { SyncLifecycleParticipant } from "./sync_runtime";
import type FastSync from "../../main";
import type { StructuredMessageData } from "./websocket_types";

export interface PreparedWebSocketDispatch {
  payload: unknown;
  detailKey: string | null;
}

const PAGED_FILE_DEDUP_ACTIONS = [
  WSAction.FileSyncUpdate,
  WSAction.FileUpload,
  WSAction.FileSyncMtime,
  WSAction.FileSyncDelete,
  WSAction.FileSyncRename,
];

/**
 * Filters incoming WebSocket messages by vault/context and deduplicates paged file retransmissions.
 * 负责入站 WebSocket 消息的库名/上下文过滤，以及分页文件重传去重。
 */
export class WebSocketMessageFilter implements SyncLifecycleParticipant {
  private receivedFileDetails = new Set<string>();
  private receivedFileContext: string | null = null;

  /**
   * Clears deduplication state.
   * 清空去重缓存状态。
   */
  public clear(): void {
    this.receivedFileDetails.clear();
    this.receivedFileContext = null;
  }

  /**
   * Resets deduplication state on WebSocket disconnect.
   * 在 WebSocket 断开连接时重置去重状态。
   */
  public onDisconnect(): void {
    this.clear();
  }

  /**
   * Checks vault and active sync context filters to decide whether the message should be accepted.
   * 校验 vault 与活跃同步上下文，判断消息是否应当被接受处理。
   * @param msgAction Incoming WebSocket action name / 入站 WebSocket 动作名称
   * @param data Parsed structured message envelope / 解析后的结构化消息信封
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @returns True if the message passes vault and context checks / 通过库名与上下文校验时返回 true
   */
  public shouldAcceptMessage(msgAction: string, data: StructuredMessageData, plugin: FastSync): boolean {
    if (typeof data === "object" && "vault" in data && data.vault != null && data.vault !== "" && data.vault !== plugin.settings.vault) {
      // Keep vault names as structured fields so the log redaction masks them as [vault].
      // 库名放进结构化字段，落日志时与脱敏口径一致地遮成 [vault]。
      dump("Service vault mismatch", {
        action: msgAction,
        remoteVault: data.vault,
        localVault: plugin.settings.vault,
      });
      return false;
    }

    // Filter based on Context: if there's an active sync context, incoming messages (including Acks) must match.
    // 基于 Context 进行过滤：如果处于活跃的同步中，必须完全匹配。
    if (plugin.syncState.activeSyncContext) {
      const isControlMsg = msgAction === WSAction.ClientReceiveAuth || msgAction === WSAction.ClientReceiveInfo;
      // Older servers omit context on the UpdateMtime response to NoteModify.
      // Only admit a contextless response for a pending upload in this client.
      // 旧版服务端在 NoteModify 的 UpdateMtime 应答中会省略 context，仅对本客户端在途上传放行。
      const isPendingMtimeAck = msgAction === WSAction.NoteSyncMtime && !data.context
        && typeof data.data?.path === "string"
        && plugin.pendingNoteModifies.has(data.data.path);
      if (!isControlMsg && !isPendingMtimeAck && data.context !== plugin.syncState.activeSyncContext) {
        // #205: the server's NoteRePush replies (NoteSyncModify / NoteSyncDelete) carry no
        // context (ws_note.go NoteRePush responds directly). While an empty-note probe is
        // in flight for that path, let the verdict through so it is not discarded by the
        // context filter during an active sync round.
        // #205：服务端 NoteRePush 的应答（NoteSyncModify / NoteSyncDelete）不带 context
        // （ws_note.go NoteRePush 直接 ToResponse）。探测在途时放行其应答，避免同步轮次
        // 进行中探测结论被 context 过滤丢弃，空白笔记永远补不上内容。
        const verdictPath = typeof data.data?.path === "string" ? data.data.path : null;
        const isProbeVerdict = verdictPath !== null
          && !data.context
          && (msgAction === WSAction.NoteSyncModify || msgAction === WSAction.NoteSyncDelete)
          && isEmptyNoteProbePending(plugin, verdictPath);
        if (!isProbeVerdict) {
          dump(`[SyncContext] Discard message ${msgAction} due to mismatched context. Expected: ${plugin.syncState.activeSyncContext}, Got: ${data.context}`);
          return false;
        }
        dump(`[SyncContext] Allow empty-note probe verdict ${msgAction} for ${verdictPath} (no matching context)`);
      }
    }

    return true;
  }

  /**
   * Normalizes 1-based pageIndex into 0-based payload.pageIndex and skips duplicate paged file deliveries.
   * 将线上 1-based pageIndex 转换为内部 0-based 并入 payload，同时去重重复下发的分页文件消息。
   * @param msgAction Incoming WebSocket action name / 入站 WebSocket 动作名称
   * @param data Parsed structured message envelope / 解析后的结构化消息信封
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @returns Prepared payload and deduplication key, or null when skipped as a duplicate / 准备后的载荷与去重键，若为重复消息则返回 null
   */
  public prepareHandlerDispatch(msgAction: string, data: StructuredMessageData, plugin: FastSync): PreparedWebSocketDispatch | null {
    // WSResponse envelope pageIndex conversion (design §4.3, the single conversion point):
    // wire value is 1-based. 0/undefined = non-paginated (not merged into payload, downstream
    // reads undefined and takes the legacy path); n>0 = download page n-1, converted to the
    // internal 0-based value and merged into payload.pageIndex.
    // WSResponse 信封 pageIndex 转换（设计稿 §4.3，唯一转换点）：线上 1-based，
    // 0/undefined = 非分页消息（不并入 payload，下游按 undefined 走旧路径）；
    // n>0 = 下载第 n-1 页，转换为内部 0-based 值并入 payload.pageIndex。
    const rawPageIndex = typeof data.pageIndex === "number" ? data.pageIndex : 0;
    const pageIndex = rawPageIndex > 0 ? rawPageIndex - 1 : undefined;

    let payload: unknown = data.data;
    if (typeof data.data === "object" && data.data !== null) {
      const merged = { ...data.data };
      delete merged.receipt;
      if (!data.context && typeof data.receipt === "string") merged.receipt = data.receipt;
      if (data.context) merged.context = data.context;
      if (pageIndex !== undefined) merged.pageIndex = pageIndex;
      payload = merged;
    }

    this.receivedFileDetails ??= new Set<string>();
    const context = plugin.syncState.activeSyncContext;
    if (this.receivedFileContext !== context) {
      this.receivedFileDetails.clear();
      this.receivedFileContext = context;
    }

    // Retransmission must not enqueue the same page item again while it is
    // waiting for a slot or already processed. Non-paged live edits bypass this.
    // 重传消息不得在等待槽位或已处理时重复入队；非分页的实时编辑绕过此去重。
    const path = (payload as { path?: string })?.path;
    const detailKey = context && pageIndex !== undefined && typeof path === "string"
      && PAGED_FILE_DEDUP_ACTIONS.includes(msgAction)
      ? JSON.stringify([context, pageIndex, msgAction, path]) : null;
    if (detailKey && this.receivedFileDetails.has(detailKey)) return null;
    if (detailKey) this.receivedFileDetails.add(detailKey);

    return { payload, detailKey };
  }

  /**
   * Releases a previously recorded deduplication key when a handler throws/rejects.
   * 当处理器执行失败时释放已登记的去重键，允许后续重传重试。
   * @param detailKey Deduplication key to remove, or null / 待释放的去重键，或 null
   */
  public releaseDetailKey(detailKey: string | null): void {
    if (detailKey) {
      this.receivedFileDetails.delete(detailKey);
    }
  }
}
