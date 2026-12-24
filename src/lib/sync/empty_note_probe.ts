import { normalizePath } from "obsidian";
import { dump, hashContent } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { getSyncRuntime, type SyncLifecycleParticipant } from "./sync_runtime";

/** 在途探测的登记对象 / In-flight probe registration */
interface EmptyNoteProbeEntry {
  /** 本次查询的登记时间（毫秒） / When this probe was registered (ms) */
  startedAt: number;
}

/**
 * 在途探测的有效期：查询发出后超过该时长仍没有结论（回复丢失、服务端回普通错误等），
 * 允许同一路径重新查询，避免一篇笔记在同一连接内永久卡在“探测在途”。
 * Probe TTL: once a query has been outstanding this long without a verdict (lost reply,
 * plain server error), the same path may be probed again instead of being stuck
 * "in flight" forever within one connection.
 */
const EMPTY_NOTE_PROBE_TTL_MS = 60_000;

/**
 * #205 空白笔记探测状态机：管理正在通过 NoteRePush 探测服务端是否已有该笔记的在途记录，
 * 以及“已确认服务端缺失”的一次性放行标记。
 * #205 empty-note probe state machine: tracks in-flight NoteRePush probes and one-shot
 * confirmed-absent marks per plugin instance.
 */
export class EmptyNoteProbe implements SyncLifecycleParticipant {
  private readonly probing = new Map<string, EmptyNoteProbeEntry>();
  private readonly confirmedAbsent = new Set<string>();

  private key(path: string): string {
    return normalizePath(path);
  }

  /**
   * 断线重连后清空在途探测与“已确认缺失”标记
   * Clear in-flight probes and confirmed-absent marks on disconnect.
   */
  onDisconnect(): void {
    this.clear();
  }

  /**
   * 手动取消同步时清空在途探测与“已确认缺失”标记
   * Clear in-flight probes and confirmed-absent marks on manual cancelSync.
   */
  onCancel(): void {
    this.clear();
  }

  /**
   * #205：本地空白笔记（如 Obsidian 自动创建的当日日记）在从未同步过（无同步基线）时，
   * 直接上传会覆盖服务端已有内容。满足三条件（内容为空 / 无基线 / 非冲突路径）时拦截上传，
   * 改发 NoteRePush 探测。返回 true 表示已拦截（调用方不再上传）。
   *
   * #205: hold uploading a never-synced empty local note and probe the server with NoteRePush.
   * Returns true when the upload was intercepted.
   */
  probeInsteadOfUpload(plugin: FastSync, path: string, content: string, baseHash: string | null): boolean {
    const key = this.key(path);
    if (content.trim().length !== 0) {
      // 笔记已变为非空，清掉可能滞留的“已确认缺失”一次性标记
      // Note is now non-empty; clear any stale confirmed-absent marker
      this.confirmedAbsent.delete(key);
      return false;
    }
    if (baseHash !== null) return false;
    if (plugin.syncState.conflictedPaths.has(path) || plugin.syncState.conflictedPaths.has(key)) return false;
    // 探测已确认服务端没有该笔记：本次上传就是探测结论的落地，直接放行
    // Probe already confirmed the server doesn't have this note: this upload lands the verdict
    if (this.confirmedAbsent.has(key)) {
      this.confirmedAbsent.delete(key);
      return false;
    }
    const inFlight = this.probing.get(key);
    if (inFlight && Date.now() - inFlight.startedAt < EMPTY_NOTE_PROBE_TTL_MS) return true;
    // 没有登记或登记已超时：登记本次查询（超时的旧登记被直接覆盖）
    // No registration or a timed-out one: register this attempt (a stale one is overwritten)
    const entry: EmptyNoteProbeEntry = { startedAt: Date.now() };
    this.probing.set(key, entry);
    dump(`Empty unsynced note, probing server instead of uploading: ${path}`);
    SyncLogManager.getInstance().addLog(
      "send",
      "NoteEmptyProbe",
      `本地空白笔记尚未同步，先探测服务端是否已有该笔记: ${path}`,
      "cancelled",
      path,
    );
    // 第四个参数只在消息真正交给连接时才被调用；连接没打开时消息被丢弃、回调不会执行。
    // 发送结束后仍未发出（或被拒绝）就清掉本次登记，让下一次扫描可以重新查询。
    // The 4th argument only runs when the message is really handed to the connection; if the
    // connection is closed the message is dropped and the callback never fires. If the send
    // finishes without it (or rejects), release this registration so the next scan can retry.
    let sent = false;
    const release = (): void => {
      if (this.probing.get(key) === entry) this.probing.delete(key);
    };
    void Promise.resolve(
      plugin.websocket.SendMessage(
        "NoteRePush",
        {
          vault: plugin.settings.vault,
          path,
          pathHash: hashContent(path),
        },
        undefined,
        () => {
          sent = true;
        },
      ),
    ).then(
      () => {
        if (!sent) release();
      },
      () => release(),
    );
    return true;
  }

  /** #205：探测结论到达（NoteSyncModify / NoteSyncDelete 处理入口）时清除在途标记 */
  consume(path: string): void {
    this.probing.delete(this.key(path));
  }

  /**
   * #205：该路径是否有在途的空白笔记探测（同步轮次进行中用于放行 NoteRePush 无 context 回包）
   * #205: whether this path has an in-flight empty-note probe (allows contextless NoteRePush replies).
   */
  isPending(path: string): boolean {
    return this.probing.has(this.key(path));
  }

  /**
   * #205：记录某路径已确认服务端缺失（一次性放行下一次上传）
   * #205: mark a path as confirmed absent on the server (one-shot pass for the next upload).
   */
  markConfirmedAbsent(path: string): void {
    this.confirmedAbsent.add(this.key(path));
  }

  /**
   * #205：清除某路径的“已确认缺失”一次性标记（笔记变为非空、删除、重命名或远端写入时调用）
   * #205: clear a stale confirmed-absent mark when the note becomes non-empty, deleted, renamed, or remotely updated.
   */
  clearConfirmedAbsent(path: string): void {
    this.confirmedAbsent.delete(this.key(path));
  }

  /**
   * #205：主动放弃某路径的在途探测登记（服务端回了普通错误等），不影响“已确认缺失”标记
   * #205: drop the in-flight probe registration without touching the confirmed-absent mark.
   */
  release(path: string): void {
    this.probing.delete(this.key(path));
  }

  /**
   * #205：清空在途探测与“已确认缺失”标记
   * #205: clear all in-flight probe and confirmed-absent marks.
   */
  clear(): void {
    this.probing.clear();
    this.confirmedAbsent.clear();
  }
}

export function probeEmptyNoteInsteadOfUpload(
  plugin: FastSync,
  path: string,
  content: string,
  baseHash: string | null,
): boolean {
  return getSyncRuntime(plugin).emptyNoteProbe.probeInsteadOfUpload(plugin, path, content, baseHash);
}

export function consumeEmptyNoteProbe(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.consume(path);
}

export function isEmptyNoteProbePending(plugin: FastSync, path: string): boolean {
  return getSyncRuntime(plugin).emptyNoteProbe.isPending(path);
}

export function markEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.markConfirmedAbsent(path);
}

export function clearEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.clearConfirmedAbsent(path);
}

export function releaseEmptyNoteProbe(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.release(path);
}

export function clearEmptyNoteProbes(plugin: FastSync): void {
  getSyncRuntime(plugin).emptyNoteProbe.clear();
}
