import type { App } from "obsidian";
import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";

/*
 * API endpoint/vault/token persistence, obfuscation, and redirect domain allowlist helpers.
 * API 地址/库名/令牌读写与混淆，以及重定向域名白名单校验工具。
 */

/**
 * Saves the API URL directly to LocalStorage.
 * 保存 ApiUrl：直接使用 LocalStorage 存储。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param apiUrl Server API URL to persist / 待保存的服务端 API 地址
 * @example
 * ```ts
 * await saveApiUrl(app, plugin, "https://sync.example.com")
 * ```
 */
export async function saveApiUrl(app: App, plugin: FastSync, apiUrl: string): Promise<void> {
  plugin.localStorageManager.setMetadata("apiUrl", apiUrl)
}

/**
 * Loads the API URL from LocalStorage, falling back to `data.json` when absent.
 * 获取 ApiUrl：从 LocalStorage 获取，不存在时回退至 `data.json`。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param dataJsonApi Fallback API URL from `data.json` / 来自 `data.json` 的兜底 API 地址
 * @returns Stored API URL or empty string / 已存储的 API 地址或空字符串
 * @example
 * ```ts
 * const apiUrl = await loadApiUrl(app, plugin, plugin.settings.api)
 * ```
 */
export async function loadApiUrl(app: App, plugin: FastSync, dataJsonApi?: string): Promise<string> {
  const apiUrl = plugin.localStorageManager.getMetadata("apiUrl")
  if (!apiUrl && dataJsonApi) {
    return dataJsonApi
  }
  return (apiUrl as string) || ""
}

/**
 * Saves the vault name directly to LocalStorage.
 * 保存 Vault 名称：直接使用 LocalStorage 存储。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param vault Vault name to persist / 待保存的库名
 * @example
 * ```ts
 * await saveVault(app, plugin, "MyVault")
 * ```
 */
export async function saveVault(app: App, plugin: FastSync, vault: string): Promise<void> {
  plugin.localStorageManager.setMetadata("vault", vault)
}

/**
 * Loads the vault name from LocalStorage, falling back to `data.json` when absent.
 * 获取 Vault 名称：从 LocalStorage 获取，不存在时回退至 `data.json`。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param dataJsonVault Fallback vault name from `data.json` / 来自 `data.json` 的兜底库名
 * @returns Stored vault name or empty string / 已存储的库名或空字符串
 * @example
 * ```ts
 * const vault = await loadVault(app, plugin, plugin.settings.vault)
 * ```
 */
export async function loadVault(app: App, plugin: FastSync, dataJsonVault?: string): Promise<string> {
  const vault = plugin.localStorageManager.getMetadata("vault")
  if (!vault && dataJsonVault) {
    return dataJsonVault
  }
  return (vault as string) || ""
}

/**
 * Saves the auto-redirect setting directly to LocalStorage.
 * 保存自动重定向设置：直接使用 LocalStorage 存储。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param enabled Whether auto-redirect is enabled / 是否启用自动重定向
 * @example
 * ```ts
 * await saveAutoRedirect(app, plugin, true)
 * ```
 */
export async function saveAutoRedirect(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("autoRedirectEnabled", enabled)
}

/**
 * Loads the auto-redirect setting from LocalStorage, defaulting to `true` when absent.
 * 获取自动重定向设置：从 LocalStorage 获取，不存在时默认开启。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param dataJsonEnabled Fallback setting from `data.json` / 来自 `data.json` 的兜底开关值
 * @returns Whether auto-redirect is enabled / 是否启用自动重定向
 * @example
 * ```ts
 * const autoRedirect = await loadAutoRedirect(app, plugin)
 * ```
 */
export async function loadAutoRedirect(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("autoRedirectEnabled")
  if (enabled === "") {
    return dataJsonEnabled !== undefined ? dataJsonEnabled : true;
  }
  return enabled === true || enabled === "true"
}

/**
 * Saves the WebSocket pre-probe setting directly to LocalStorage.
 * 保存 WS 连接前探测设置：直接使用 LocalStorage 存储。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param enabled Whether WebSocket pre-probe is enabled / 是否启用 WS 连接前探测
 * @example
 * ```ts
 * await saveWsPreProbe(app, plugin, true)
 * ```
 */
export async function saveWsPreProbe(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("wsPreProbeEnabled", enabled)
}

/**
 * Loads the WebSocket pre-probe setting from LocalStorage.
 * 获取 WS 连接前探测设置：从 LocalStorage 获取。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param dataJsonEnabled Fallback setting from `data.json` / 来自 `data.json` 的兜底开关值
 * @returns Whether WebSocket pre-probe is enabled / 是否启用 WS 连接前探测
 * @example
 * ```ts
 * const preProbe = await loadWsPreProbe(app, plugin)
 * ```
 */
export async function loadWsPreProbe(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("wsPreProbeEnabled")
  if (enabled === "" && dataJsonEnabled !== undefined) {
    return dataJsonEnabled
  }
  return enabled === "" || enabled === true || enabled === "true"
}

/**
 * Derives a numeric obfuscation key from an arbitrary string.
 * 从任意字符串派生数值混淆 Key。
 *
 * @param val Input seed string / 输入种子字符串
 * @returns Positive non-zero hash key / 正的非零哈希 Key
 */
function hashToKey(val: string): number {
  let hash = 0;
  for (let i = 0; i < val.length; i++) {
    hash = (hash << 5) - hash + val.charCodeAt(i);
    hash &= hash;
  }
  return Math.abs(hash) || 987654321;
}

/*
 * Stable obfuscation key independent of vault name/configDir and iCloud renames.
 * Obfuscation is not true encryption (the key is derivable from source); it only prevents
 * plaintext storage on disk and allows tokens in `data.json` to decode across devices.
 * 稳定混淆 Key：不依赖 vault 名/configDir，跨 iCloud 改名恒定。
 * 混淆本非真加密（key 从源码可推），此处目的仅是「不明文落盘」，用固定盐即可，
 * 且能让 data.json 里的 token 在多设备间正常解码（同步兜底所需）。
 */
const STABLE_OBFUSCATION_SALT = "fast-note-sync-stable-obf-v1";

/**
 * Returns the stable cross-device obfuscation key derived from a fixed salt.
 * 返回由固定盐派生的跨设备稳定混淆 Key。
 *
 * @returns Numeric obfuscation key / 数值混淆 Key
 */
function getStableObfuscationKey(): number {
  return hashToKey(STABLE_OBFUSCATION_SALT);
}

/**
 * Returns the legacy obfuscation key bound to the vault display name and config directory.
 * Used only to decode historical `fns-enc:` values; new writes always use the stable key (`fns-enc2:`).
 * 旧版混淆 Key：绑定 vault 显示名与配置目录。仅用于兼容解码历史 `fns-enc:` 密文。
 * 注意：vault 一旦被 iCloud 改名，此 key 就变了 → 旧密文解出乱码（这正是配置丢失根因之一），
 * 因此新写入一律走稳定 key（fns-enc2:），此函数只在读旧值时兜底。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @returns Legacy numeric obfuscation key / 旧版数值混淆 Key
 */
function getLegacyObfuscationKey(app: App): number {
  return hashToKey(app.vault.getName() + "_" + app.vault.configDir);
}

/**
 * XOR-encodes a string into a lowercase hexadecimal string using the given key.
 * 使用指定 Key 将字符串按字节异或编码为小写十六进制字符串。
 *
 * @param input Plaintext input string / 待编码的明文字符串
 * @param key Numeric XOR key / 数值异或 Key
 * @returns Hex-encoded obfuscated string / 十六进制混淆字符串
 */
function xorHex(input: string, key: number): string {
  let result = "";
  for (let i = 0; i < input.length; i++) {
    const charCode = input.charCodeAt(i) ^ (key % 256);
    result += ("0" + charCode.toString(16)).slice(-2);
  }
  return result;
}

/**
 * Decodes a hexadecimal string previously XOR-encoded with the given key.
 * 使用指定 Key 解码此前经过异或编码的十六进制字符串。
 *
 * @param rawHex Hex-encoded obfuscated string / 十六进制混淆字符串
 * @param key Numeric XOR key / 数值异或 Key
 * @returns Decoded plaintext string / 解码后的明文字符串
 */
function unxorHex(rawHex: string, key: number): string {
  let result = "";
  for (let i = 0; i < rawHex.length; i += 2) {
    const charCode = parseInt(rawHex.substring(i, i + 2), 16) ^ (key % 256);
    result += String.fromCharCode(charCode);
  }
  return result;
}

/**
 * Obfuscates an API token using the stable key and emits the `fns-enc2:` format.
 * 对 Token 进行混淆加密（稳定 key，跨 vault 改名/多设备恒定），输出 `fns-enc2:` 格式。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param token Plaintext API token / 明文 API 令牌
 * @returns Obfuscated token string or empty string / 混淆后的令牌字符串或空字符串
 * @example
 * ```ts
 * const encoded = obfuscateToken(app, "my-secret-token")
 * ```
 */
export function obfuscateToken(app: App, token: string): string {
  if (!token) return "";
  return "fns-enc2:" + xorHex(token, getStableObfuscationKey());
}

/**
 * Deobfuscates an encoded API token supporting both `fns-enc2:` (stable key) and legacy `fns-enc:` (vault key).
 * 解密混淆 Token：
 * - `fns-enc2:` 新格式 → 稳定 key 解码
 * - `fns-enc:`  旧格式 → 旧版 vault 名 key 解码（vault 未改名时可恢复；已改名则为乱码，需重输）
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param encryptedToken Obfuscated token string / 混淆后的令牌字符串
 * @returns Decoded plaintext token or empty string / 解码后的明文令牌或空字符串
 * @example
 * ```ts
 * const token = deobfuscateToken(app, storedValue)
 * ```
 */
export function deobfuscateToken(app: App, encryptedToken: string): string {
  if (!encryptedToken) return "";
  if (encryptedToken.startsWith("fns-enc2:")) {
    return unxorHex(encryptedToken.substring(9), getStableObfuscationKey());
  }
  if (encryptedToken.startsWith("fns-enc:")) {
    return unxorHex(encryptedToken.substring(8), getLegacyObfuscationKey(app));
  }
  return "";
}

/**
 * Matches a domain against an exact or wildcard pattern (e.g. `*.example.com`).
 * 通配符域名匹配（支持 `*.example.com` 格式）。
 *
 * @param domain Domain hostname to test / 待校验的域名
 * @param pattern Exact or wildcard domain pattern / 精确或通配符域名模式
 * @returns True if the domain matches the pattern / 匹配成功则返回 true
 * @example
 * ```ts
 * matchDomainWildcard("api.example.com", "*.example.com") // true
 * ```
 */
export function matchDomainWildcard(domain: string, pattern: string): boolean {
  const d = domain.toLowerCase().trim();
  const p = pattern.toLowerCase().trim();
  if (d === p) return true;
  if (p.startsWith("*.")) {
    const suffix = p.substring(1); // e.g. .example.com
    return d.endsWith(suffix) || d === p.substring(2);
  }
  return false;
}

/**
 * Checks whether redirecting from `originalUrl` to `targetUrl` is permitted by same-host rules or the whitelist.
 * 检查是否允许从原始 URL 重定向至目标 URL（同域名或命中白名单）。
 *
 * @param originalUrl Original request URL / 原始请求 URL
 * @param targetUrl Redirect destination URL / 重定向目标 URL
 * @param whitelistString Delimited whitelist patterns (newlines, commas, semicolons) / 分隔的白名单规则字符串（换行、逗号或分号分隔）
 * @returns True if the redirect is allowed / 若允许重定向则返回 true
 * @example
 * ```ts
 * isAllowedRedirect("https://a.example.com", "https://b.example.com", "*.example.com") // true
 * ```
 */
export function isAllowedRedirect(originalUrl: string, targetUrl: string, whitelistString: string): boolean {
  try {
    const originalHost = new URL(originalUrl).hostname;
    const targetHost = new URL(targetUrl).hostname;
    // Same hostname is always allowed.
    // 相同域名始终允许。
    if (originalHost === targetHost) return true;
    
    if (!whitelistString) return false;
    
    const patterns = whitelistString
      .split(/[\n,;]+/)
      .map(p => p.trim())
      .filter(Boolean);
      
    return patterns.some(pattern => matchDomainWildcard(targetHost, pattern));
  } catch {
    return false;
  }
}

/**
 * Saves the API token to LocalStorage using obfuscated encoding.
 * 保存 ApiToken：采用混淆加密存储至 LocalStorage。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param token Plaintext API token to persist / 待保存的明文 API 令牌
 * @example
 * ```ts
 * await saveApiToken(app, plugin, "my-secret-token")
 * ```
 */
export async function saveApiToken(app: App, plugin: FastSync, token: string): Promise<void> {
  dump(`[ApiToken] Saving token (length: ${token?.length}) to LocalStorage...`)
  const encrypted = obfuscateToken(app, token);
  plugin.localStorageManager.setMetadata("apiToken", encrypted)
  dump("[ApiToken] Saved to LocalStorage (obfuscated)")
}

/**
 * Loads the API token from LocalStorage with backward compatibility and automatic migration to stable obfuscation.
 * 获取 ApiToken：从 LocalStorage 获取，支持向前兼容与自动升级混淆加密。
 *
 * @param app Obsidian App instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param dataJsonToken Fallback token from `data.json` / 来自 `data.json` 的兜底令牌
 * @returns Decoded API token or empty string / 解码后的 API 令牌或空字符串
 * @example
 * ```ts
 * const token = await loadApiToken(app, plugin, plugin.settings.apiToken)
 * ```
 */
export async function loadApiToken(app: App, plugin: FastSync, dataJsonToken?: string): Promise<string> {
  // 1. Try LocalStorage first.
  // 1. 优先尝试从 LocalStorage 获取。
  let token = plugin.localStorageManager.getMetadata("apiToken") as string;

  if (!token && dataJsonToken) {
    token = dataJsonToken;
  }

  if (token) {
    // Legacy SafeStorage format can no longer be decrypted after feature removal.
    // 如果是旧的 SafeStorage 加密格式，由于已移除特性，将无法解密。
    if (token.startsWith("encrypted:")) {
      dump("[ApiToken] Found legacy encrypted token, but SafeStorage is removed. Please re-input token.");
      return "";
    }

    // New stable obfuscation format: decode directly.
    // 新版稳定混淆格式：直接解码。
    if (token.startsWith("fns-enc2:")) {
      return deobfuscateToken(app, token);
    }

    // Legacy vault-keyed format: decode and upgrade to stable format (recoverable if vault was not renamed).
    // 旧版 vault 名混淆格式：解码后自动升级为稳定格式（vault 未改名时可恢复，已改名则解出乱码，用户需重输）。
    if (token.startsWith("fns-enc:")) {
      const decoded = deobfuscateToken(app, token);
      if (decoded) {
        dump("[ApiToken] Migrating legacy vault-keyed token to stable obfuscation...");
        void saveApiToken(app, plugin, decoded);
      }
      return decoded;
    }

    // Otherwise treat as a legacy plaintext token:
    // 1. Read for compatibility
    // 否则，说明是历史保存的明文 Token：
    // 1. 兼容性读取
    const plainToken = token;
    dump("[ApiToken] Found legacy plain text token, automatically upgrading to obfuscated storage...");
    // 2. Automatically upgrade and persist in obfuscated format.
    // 2. 自动将其安全升级保存。
    void saveApiToken(app, plugin, plainToken);
    return plainToken;
  }

  dump("[ApiToken] No token found in any storage")
  return ""
}
