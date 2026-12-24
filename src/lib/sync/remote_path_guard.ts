import { TFolder, normalizePath, type TAbstractFile, type Vault } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncLogManager } from "./sync_log_manager";

// getRealPath is a desktop adapter capability, not part of the portable API.
// getRealPath 是桌面端适配器能力，不属于通用 API。
type PathAwareAdapter = Vault["adapter"] & { getRealPath?: (path: string) => string };

/**
 * Check identities before a destructive operation.
 * 在执行破坏性操作前校验路径身份。
 *
 * Paths are compared in Obsidian's canonical form (normalizePath: separators, NFC, no-break
 * spaces). Comparing the raw server path with the already-normalized vault path blocked every
 * remote delete/rename of NFD or no-break-space names (common on iOS), leaving deleted files on
 * the device to be uploaded again. Only a physical path that resolves to a different canonical
 * path (symlink, case alias) is treated as an alias.
 * 路径统一使用 Obsidian 的规范形式（normalizePath：分隔符、NFC、不间断空格）进行比对。
 * 直接将服务端原始路径与已规范化的 Vault 路径比对会拦截 iOS 常见的 NFD 或不间断空格文件名，
 * 导致已删除文件滞留本地并被重新上传。仅当物理路径解析为不同的规范路径（如符号链接、大小写别名）时才视为别名。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param file Vault file or folder to inspect / 待检查的 Vault 文件或文件夹
 * @param requestedPath Remote path requested by the server / 服务端请求的远端路径
 * @param action Mutation action label used in logs / 用于日志记录的操作名称
 * @returns True if an alias mismatch blocks the mutation / 若检测到别名不匹配需要拦截则返回 true
 */
export function blockAliasedRemoteMutation(
  plugin: FastSync,
  file: TAbstractFile | null,
  requestedPath: string,
  action: string,
): boolean {
  if (!file) return false;
  const adapter = plugin.app.vault.adapter as PathAwareAdapter;
  const canonical = (path: string) => normalizePath(path.replace(/\\/g, "/"));
  const pending = [file];
  const visited = new Set<TAbstractFile>();
  while (pending.length) {
    const current = pending.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const expected = current === file ? requestedPath : current.path;
    const physical = adapter.getRealPath?.(current.path) ?? current.path;
    if (canonical(current.path) !== canonical(expected) || canonical(physical) !== canonical(expected)) {
      SyncLogManager.getInstance().addLog(
        "receive", `${action}PathAliasBlocked`,
        $("ui.log.path_alias_blocked"),
        "error", requestedPath,
      );
      return true;
    }
    // A folder overwrite can recursively delete an aliased descendant.
    // 文件夹覆盖操作可能会递归删除包含别名的子节点。
    if (current instanceof TFolder) pending.push(...current.children);
  }
  return false;
}
