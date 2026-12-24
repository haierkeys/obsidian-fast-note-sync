import type FastSync from "../../main";

// Paths kept and re-uploaded on the current connection because they had no sync baseline.
// A new connection (a new socket object) starts over.
// 每个连接内因"无同步基线"被保留并已重新上传过的路径。连接对象更换（重连）后重新计。
const keptWithoutBaseline = new WeakMap<FastSync, { conn: unknown; paths: Set<string> }>();

/**
 * Registers one keep for a local file without a sync baseline that received a remote delete.
 * true: first time on this connection, the caller keeps it and uploads it again; false: already
 * re-uploaded on this connection, the caller keeps it without uploading. A server that refuses the
 * re-upload (content equals the tombstone) acks first and then deletes again: the ack records the
 * baseline, so that delete is carried out as an unchanged copy and the exchange always terminates.
 * A copy that was never acked is always kept.
 * 无同步基线的本地文件收到远端删除时登记一次保留。
 * 返回 true：本连接内首次，调用方保留并重新上传；false：本连接内已重传过，调用方只保留、不再上传。
 * 服务端拒收重传（内容与墓碑相同）时先回 Ack 再下发删除：Ack 写入基线后，那次删除按"内容与基线一致"
 * 照常执行，所以往返一定终止；没等到 Ack 的副本始终保留，不会删掉服务端未确认过的内容
 * （haierkeys/fast-note-sync-service#514 #391）。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param path Normalized file path / 规范化文件路径
 * @returns True on the first keep for this connection / 本连接内首次保留时返回 true
 */
export function firstKeepWithoutBaseline(plugin: FastSync, path: string): boolean {
  const conn: unknown = plugin.websocket?.ws ?? null;
  let state = keptWithoutBaseline.get(plugin);
  if (!state || state.conn !== conn) {
    state = { conn, paths: new Set<string>() };
    keptWithoutBaseline.set(plugin, state);
  }
  if (state.paths.has(path)) return false;
  state.paths.add(path);
  return true;
}

/**
 * Remote delete decision outcome.
 * 远端删除决策结果。
 */
export type RemoteDeleteDecision = "delete" | "keep-and-reupload" | "keep-only";

/**
 * Decide how to handle a remote delete for a local note/attachment (#277, #514 #391):
 * - read-only devices always delete;
 * - pending upload or local hash differing from baseline: keep and re-upload;
 * - no sync baseline: keep and re-upload once per connection, otherwise keep only.
 * 统一评估收到远端删除时对本地文件应采取的动作（#277、#514 #391）：
 * - 只读端以服务端为准，直接删除；
 * - 存在 pending 上传或本地哈希与同步基线不一致：保留并重新上传；
 * - 无同步基线：本连接内首次保留并重新上传，已重传过则仅保留等待确认。
 * @param options Evaluation context including plugin, path, pending edit state, and hash loader / 包含插件实例、规范化路径、待上传状态和哈希计算的评估参数
 * @returns Decision indicating whether to delete, keep and re-upload, or keep only / 返回删除、保留重传或仅保留的决策结果
 */
export async function decideRemoteDeleteAction(options: {
  plugin: FastSync;
  normalizedPath: string;
  hasPendingEdit: boolean;
  computeLocalHash: () => Promise<string | null>;
}): Promise<RemoteDeleteDecision> {
  const { plugin, normalizedPath, hasPendingEdit, computeLocalHash } = options;
  if (plugin.settings.readonlySyncEnabled) {
    return "delete";
  }

  const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
  if (hasPendingEdit) {
    return "keep-and-reupload";
  }

  if (baseHash !== null) {
    const localHash = await computeLocalHash();
    return localHash !== baseHash ? "keep-and-reupload" : "delete";
  }

  return firstKeepWithoutBaseline(plugin, normalizedPath) ? "keep-and-reupload" : "keep-only";
}
