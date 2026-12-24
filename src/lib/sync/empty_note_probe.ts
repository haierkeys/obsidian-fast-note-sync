import { normalizePath } from "obsidian";
import { dump, hashContent } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { getSyncRuntime, type SyncLifecycleParticipant } from "./sync_runtime";

/**
 * In-flight probe registration.
 * 在途探测的登记对象。
 */
interface EmptyNoteProbeEntry {
  /**
   * When this probe was registered (ms).
   * 本次查询的登记时间（毫秒）。
   */
  startedAt: number;
}

/**
 * Probe TTL: once a query has been outstanding this long without a verdict (lost reply,
 * plain server error), the same path may be probed again instead of being stuck
 * "in flight" forever within one connection.
 * 在途探测的有效期：查询发出后超过该时长仍没有结论（回复丢失、服务端回普通错误等），
 * 允许同一路径重新查询，避免一篇笔记在同一连接内永久卡在“探测在途”。
 */
const EMPTY_NOTE_PROBE_TTL_MS = 60_000;

/**
 * #205 empty-note probe state machine: tracks in-flight NoteRePush probes and one-shot
 * confirmed-absent marks per plugin instance.
 * #205 空白笔记探测状态机：管理正在通过 NoteRePush 探测服务端是否已有该笔记的在途记录，
 * 以及“已确认服务端缺失”的一次性放行标记。
 */
export class EmptyNoteProbe implements SyncLifecycleParticipant {
  private readonly probing = new Map<string, EmptyNoteProbeEntry>();
  private readonly confirmedAbsent = new Set<string>();

  /**
   * Normalize a note path into the map/set lookup key.
   * 将笔记路径归一化为映射与集合的查找键。
   * @param path Raw note path / 原始笔记路径
   * @returns Normalized lookup key / 归一化后的查找键
   */
  private key(path: string): string {
    return normalizePath(path);
  }

  /**
   * Clear in-flight probes and confirmed-absent marks on disconnect.
   * 断线重连后清空在途探测与“已确认缺失”标记。
   */
  onDisconnect(): void {
    this.clear();
  }

  /**
   * Clear in-flight probes and confirmed-absent marks on manual cancelSync.
   * 手动取消同步时清空在途探测与“已确认缺失”标记。
   */
  onCancel(): void {
    this.clear();
  }

  /**
   * #205: hold uploading a never-synced empty local note and probe the server with NoteRePush.
   * Intercepts when all three conditions hold (empty content, no baseline, not conflicted).
   * #205：本地空白笔记（如 Obsidian 自动创建的当日日记）在从未同步过（无同步基线）时，
   * 直接上传会覆盖服务端已有内容。满足三条件（内容为空、无基线、非冲突路径）时拦截上传，
   * 改发 NoteRePush 探测。返回 true 表示已拦截（调用方不再上传）。
   * @param plugin Plugin instance / 插件实例
   * @param path Vault-relative note path / 库内相对笔记路径
   * @param content Current note content / 当前笔记内容
   * @param baseHash Known sync baseline hash, or null if never synced / 已知同步基线哈希，从未同步则为 null
   * @returns True when the upload was intercepted / 已拦截上传时返回 true
   */
  probeInsteadOfUpload(plugin: FastSync, path: string, content: string, baseHash: string | null): boolean {
    const key = this.key(path);
    if (content.trim().length !== 0) {
      // Note is now non-empty; clear any stale confirmed-absent marker.
      // 笔记已变为非空，清掉可能滞留的“已确认缺失”一次性标记。
      this.confirmedAbsent.delete(key);
      return false;
    }
    if (baseHash !== null) return false;
    if (plugin.syncState.conflictedPaths.has(path) || plugin.syncState.conflictedPaths.has(key)) return false;
    // Probe already confirmed the server doesn't have this note: this upload lands the verdict.
    // 探测已确认服务端没有该笔记：本次上传就是探测结论的落地，直接放行。
    if (this.confirmedAbsent.has(key)) {
      this.confirmedAbsent.delete(key);
      return false;
    }
    const inFlight = this.probing.get(key);
    if (inFlight && Date.now() - inFlight.startedAt < EMPTY_NOTE_PROBE_TTL_MS) return true;
    // No registration or a timed-out one: register this attempt (a stale one is overwritten).
    // 没有登记或登记已超时：登记本次查询（超时的旧登记被直接覆盖）。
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
    // The 4th argument only runs when the message is really handed to the connection; if the
    // connection is closed the message is dropped and the callback never fires. If the send
    // finishes without it (or rejects), release this registration so the next scan can retry.
    // 第四个参数只在消息真正交给连接时才被调用；连接没打开时消息被丢弃、回调不会执行。
    // 发送结束后仍未发出（或被拒绝）就清掉本次登记，让下一次扫描可以重新查询。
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

  /**
   * #205: clear the in-flight marker when the probe verdict arrives (NoteSyncModify or NoteSyncDelete entry).
   * #205：探测结论到达（NoteSyncModify 或 NoteSyncDelete 处理入口）时清除在途标记。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  consume(path: string): void {
    this.probing.delete(this.key(path));
  }

  /**
   * #205: whether this path has an in-flight empty-note probe (allows contextless NoteRePush replies).
   * #205：该路径是否有在途的空白笔记探测（同步轮次进行中用于放行 NoteRePush 无 context 回包）。
   * @param path Vault-relative note path / 库内相对笔记路径
   * @returns True if a probe is currently in flight / 若存在在途探测则返回 true
   */
  isPending(path: string): boolean {
    return this.probing.has(this.key(path));
  }

  /**
   * #205: mark a path as confirmed absent on the server (one-shot pass for the next upload).
   * #205：记录某路径已确认服务端缺失（一次性放行下一次上传）。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  markConfirmedAbsent(path: string): void {
    this.confirmedAbsent.add(this.key(path));
  }

  /**
   * #205: clear a stale confirmed-absent mark when the note becomes non-empty, deleted, renamed, or remotely updated.
   * #205：清除某路径的“已确认缺失”一次性标记（笔记变为非空、删除、重命名或远端写入时调用）。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  clearConfirmedAbsent(path: string): void {
    this.confirmedAbsent.delete(this.key(path));
  }

  /**
   * #205: drop the in-flight probe registration without touching the confirmed-absent mark.
   * #205：主动放弃某路径的在途探测登记（服务端回了普通错误等），不影响“已确认缺失”标记。
   * @param path Vault-relative note path / 库内相对笔记路径
   */
  release(path: string): void {
    this.probing.delete(this.key(path));
  }

  /**
   * #205: clear all in-flight probe and confirmed-absent marks.
   * #205：清空在途探测与“已确认缺失”标记。
   */
  clear(): void {
    this.probing.clear();
    this.confirmedAbsent.clear();
  }
}

/**
 * Convenience wrapper delegating to the plugin's EmptyNoteProbe.probeInsteadOfUpload.
 * 委托给插件实例 EmptyNoteProbe.probeInsteadOfUpload 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 * @param content Current note content / 当前笔记内容
 * @param baseHash Known sync baseline hash, or null if never synced / 已知同步基线哈希，从未同步则为 null
 * @returns True when the upload was intercepted / 已拦截上传时返回 true
 */
export function probeEmptyNoteInsteadOfUpload(
  plugin: FastSync,
  path: string,
  content: string,
  baseHash: string | null,
): boolean {
  return getSyncRuntime(plugin).emptyNoteProbe.probeInsteadOfUpload(plugin, path, content, baseHash);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.consume.
 * 委托给 EmptyNoteProbe.consume 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 */
export function consumeEmptyNoteProbe(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.consume(path);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.isPending.
 * 委托给 EmptyNoteProbe.isPending 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 * @returns True if a probe is currently in flight / 若存在在途探测则返回 true
 */
export function isEmptyNoteProbePending(plugin: FastSync, path: string): boolean {
  return getSyncRuntime(plugin).emptyNoteProbe.isPending(path);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.markConfirmedAbsent.
 * 委托给 EmptyNoteProbe.markConfirmedAbsent 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 */
export function markEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.markConfirmedAbsent(path);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.clearConfirmedAbsent.
 * 委托给 EmptyNoteProbe.clearConfirmedAbsent 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 */
export function clearEmptyNoteConfirmedAbsent(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.clearConfirmedAbsent(path);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.release.
 * 委托给 EmptyNoteProbe.release 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 * @param path Vault-relative note path / 库内相对笔记路径
 */
export function releaseEmptyNoteProbe(plugin: FastSync, path: string): void {
  getSyncRuntime(plugin).emptyNoteProbe.release(path);
}

/**
 * Convenience wrapper delegating to EmptyNoteProbe.clear.
 * 委托给 EmptyNoteProbe.clear 的便捷函数。
 * @param plugin Plugin instance / 插件实例
 */
export function clearEmptyNoteProbes(plugin: FastSync): void {
  getSyncRuntime(plugin).emptyNoteProbe.clear();
}
