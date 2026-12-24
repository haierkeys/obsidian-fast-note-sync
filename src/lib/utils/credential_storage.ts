import type { App } from "obsidian";
import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";

/**
 * API endpoint/vault/token persistence, obfuscation, and redirect domain allowlist helpers.
 * API 地址/库名/令牌读写与混淆，以及重定向域名白名单校验工具。
 */

/**
 * 保存 ApiUrl：直接使用 LocalStorage 存储 (Save ApiUrl to LocalStorage)
 */
export async function saveApiUrl(app: App, plugin: FastSync, apiUrl: string): Promise<void> {
  plugin.localStorageManager.setMetadata("apiUrl", apiUrl)
}

/**
 * 获取 ApiUrl：从 LocalStorage 获取 (Load ApiUrl from LocalStorage)
 */
export async function loadApiUrl(app: App, plugin: FastSync, dataJsonApi?: string): Promise<string> {
  const apiUrl = plugin.localStorageManager.getMetadata("apiUrl")
  if (!apiUrl && dataJsonApi) {
    return dataJsonApi
  }
  return (apiUrl as string) || ""
}

/**
 * 保存 Vault：直接使用 LocalStorage 存储 (Save Vault name to LocalStorage)
 */
export async function saveVault(app: App, plugin: FastSync, vault: string): Promise<void> {
  plugin.localStorageManager.setMetadata("vault", vault)
}

/**
 * 获取 Vault：从 LocalStorage 获取 (Load Vault name from LocalStorage)
 */
export async function loadVault(app: App, plugin: FastSync, dataJsonVault?: string): Promise<string> {
  const vault = plugin.localStorageManager.getMetadata("vault")
  if (!vault && dataJsonVault) {
    return dataJsonVault
  }
  return (vault as string) || ""
}

/**
 * 保存 自动重定向设置：直接使用 LocalStorage 存储 (Save AutoRedirect setting to LocalStorage)
 */
export async function saveAutoRedirect(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("autoRedirectEnabled", enabled)
}

/**
 * 获取 自动重定向设置：从 LocalStorage 获取，如果不存在默认开启 (Load AutoRedirect setting from LocalStorage, default true)
 */
export async function loadAutoRedirect(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("autoRedirectEnabled")
  if (enabled === "") {
    return dataJsonEnabled !== undefined ? dataJsonEnabled : true;
  }
  return enabled === true || enabled === "true"
}

/**
 * 保存 WS连接前探测设置：直接使用 LocalStorage 存储 (Save WsPreProbe setting to LocalStorage)
 */
export async function saveWsPreProbe(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("wsPreProbeEnabled", enabled)
}

/**
 * 获取 WS连接前探测设置：从 LocalStorage 获取 (Load WsPreProbe setting from LocalStorage)
 */
export async function loadWsPreProbe(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("wsPreProbeEnabled")
  if (enabled === "" && dataJsonEnabled !== undefined) {
    return dataJsonEnabled
  }
  return enabled === "" || enabled === true || enabled === "true"
}

/**
 * 从任意字符串派生混淆 Key
 */
function hashToKey(val: string): number {
  let hash = 0;
  for (let i = 0; i < val.length; i++) {
    hash = (hash << 5) - hash + val.charCodeAt(i);
    hash &= hash;
  }
  return Math.abs(hash) || 987654321;
}

/**
 * 稳定混淆 Key：不依赖 vault 名/configDir，跨 iCloud 改名恒定。
 * 混淆本非真加密（key 从源码可推），此处目的仅是「不明文落盘」，用固定盐即可，
 * 且能让 data.json 里的 token 在多设备间正常解码（同步兜底所需）。
 */
const STABLE_OBFUSCATION_SALT = "fast-note-sync-stable-obf-v1";
function getStableObfuscationKey(): number {
  return hashToKey(STABLE_OBFUSCATION_SALT);
}

/**
 * 旧版混淆 Key：绑定 vault 显示名。仅用于兼容解码历史 `fns-enc:` 密文。
 * 注意：vault 一旦被 iCloud 改名，此 key 就变了 → 旧密文解出乱码（这正是配置丢失根因之一），
 * 因此新写入一律走稳定 key（fns-enc2:），此函数只在读旧值时兜底。
 */
function getLegacyObfuscationKey(app: App): number {
  return hashToKey(app.vault.getName() + "_" + app.vault.configDir);
}

function xorHex(input: string, key: number): string {
  let result = "";
  for (let i = 0; i < input.length; i++) {
    const charCode = input.charCodeAt(i) ^ (key % 256);
    result += ("0" + charCode.toString(16)).slice(-2);
  }
  return result;
}

function unxorHex(rawHex: string, key: number): string {
  let result = "";
  for (let i = 0; i < rawHex.length; i += 2) {
    const charCode = parseInt(rawHex.substring(i, i + 2), 16) ^ (key % 256);
    result += String.fromCharCode(charCode);
  }
  return result;
}

/**
 * 对 Token 进行混淆加密（稳定 key，跨 vault 改名/多设备恒定），输出 `fns-enc2:` 格式
 */
export function obfuscateToken(app: App, token: string): string {
  if (!token) return "";
  return "fns-enc2:" + xorHex(token, getStableObfuscationKey());
}

/**
 * 解密混淆 Token：
 * - `fns-enc2:` 新格式 → 稳定 key 解码
 * - `fns-enc:`  旧格式 → 旧版 vault 名 key 解码（vault 未改名时可恢复；已改名则为乱码，需重输）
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
 * 通配符域名匹配 (支持 *.example.com 格式)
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
 * 检查是否允许重定向至目标 URL
 */
export function isAllowedRedirect(originalUrl: string, targetUrl: string, whitelistString: string): boolean {
  try {
    const originalHost = new URL(originalUrl).hostname;
    const targetHost = new URL(targetUrl).hostname;
    if (originalHost === targetHost) return true; // 相同域名始终允许
    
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
 * 保存 ApiToken：采用混淆加密存储
 */
export async function saveApiToken(app: App, plugin: FastSync, token: string): Promise<void> {
  dump(`[ApiToken] Saving token (length: ${token?.length}) to LocalStorage...`)
  const encrypted = obfuscateToken(app, token);
  plugin.localStorageManager.setMetadata("apiToken", encrypted)
  dump("[ApiToken] Saved to LocalStorage (obfuscated)")
}

/**
 * 获取 ApiToken：从 LocalStorage 获取，支持向前兼容与自动升级混淆加密
 */
export async function loadApiToken(app: App, plugin: FastSync, dataJsonToken?: string): Promise<string> {
  // 1. 优先尝试从 LocalStorage 获取
  let token = plugin.localStorageManager.getMetadata("apiToken") as string;

  if (!token && dataJsonToken) {
    token = dataJsonToken;
  }

  if (token) {
    // 如果是旧的 SafeStorage 加密格式，由于已移除特性，将无法解密。
    if (token.startsWith("encrypted:")) {
      dump("[ApiToken] Found legacy encrypted token, but SafeStorage is removed. Please re-input token.");
      return "";
    }

    // 新版稳定混淆格式：直接解码
    if (token.startsWith("fns-enc2:")) {
      return deobfuscateToken(app, token);
    }

    // 旧版 vault 名混淆格式：解码后自动升级为稳定格式（vault 未改名时可恢复，已改名则解出乱码，用户需重输）
    if (token.startsWith("fns-enc:")) {
      const decoded = deobfuscateToken(app, token);
      if (decoded) {
        dump("[ApiToken] Migrating legacy vault-keyed token to stable obfuscation...");
        void saveApiToken(app, plugin, decoded);
      }
      return decoded;
    }

    // 否则，说明是历史保存的明文 Token：
    // 1. 兼容性读取
    const plainToken = token;
    dump("[ApiToken] Found legacy plain text token, automatically upgrading to obfuscated storage...");
    // 2. 自动将其安全升级保存
    void saveApiToken(app, plugin, plainToken);
    return plainToken;
  }

  dump("[ApiToken] No token found in any storage")
  return ""
}
