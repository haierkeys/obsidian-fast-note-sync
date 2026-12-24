/*
 * Diagnostic log redaction.
 * 诊断日志脱敏。
 *
 * Diagnostic logs pasted into issue reports regularly contain API tokens, Bearer/JWT
 * credentials, note bodies and attachment bytes. Redaction runs on both the write path and
 * the export/copy path: credentials become placeholders, bodies and binary payloads are
 * omitted, while an Error's name / message / stack survive (textually redacted) so the
 * diagnostics remain useful.
 *
 * 用户把调试日志复制/导出给开发者时，日志里常带有 API token、Bearer/JWT 凭据、
 * 笔记正文和附件二进制。这里在日志写入与导出出口统一脱敏：凭据替换为占位符，
 * 正文与二进制整段省略，但 Error 的 name / message / stack 仍然保留（仅做文本脱敏），
 * 以便排障信息不丢失。
 *
 * Reference: OPENSB obsidian-fast-note-sync-safety `src/lib/utils/redact_log.ts`
 * (Apache-2.0). This implementation keeps Error stacks and handles Map/Set and cycles.
 * 参考：OPENSB obsidian-fast-note-sync-safety `src/lib/utils/redact_log.ts`
 * （Apache-2.0）。本实现保留了 Error 调用栈，并处理了 Map/Set 与循环引用。
 */

/**
 * Replaced as a whole when a key matches.
 * 命中这些键名时整体替换。
 */
const SENSITIVE_KEY = /^(?:[a-z0-9]+[_-])*(?:api[_-]?token|access[_-]?token|authorization|password|passwd|pwd|secret|cookie|private[_-]?key|api[_-]?key|credentials?|token)$/i;

/**
 * Body content is omitted when a key matches.
 * 命中这些键名时省略正文。
 */
const CONTENT_KEY = /^(?:content|body|local[_-]?content|remote[_-]?content|note[_-]?content|diffs)$/i;

/**
 * Body fields inside pre-stringified JSON text (same string keys as CONTENT_KEY): the value is
 * omitted wholesale. The trailing `"?` deliberately allows an unterminated value (upstream text
 * was truncated) and then swallows the rest of the text.
 * 文本里嵌入的 JSON 正文字段：键名与 CONTENT_KEY 中的字符串型正文键一致，值整体省略。
 * 结尾的 `"?` 有意允许字符串没有闭合引号（上游文本已被截断），此时一直省略到文本末尾。
 */
const CONTENT_JSON_FIELD_RE = /("(?:content|body|local[_-]?content|remote[_-]?content|note[_-]?content)"\s*[:：]\s*)"(?:[^"\\]|\\.)*"?/gi;

/**
 * Vault-name keys (`vault`, `vaultName`, `vault_name`, `remoteVault`, etc.).
 * 库名字段：`vault` / `vaultName` / `vault_name` / `remoteVault` 等。
 */
const VAULT_KEY = /^(?:(?:remote|local|target|source)[_-]?)?vault(?:[_-]?name)?$/i;
/**
 * Vault-name fields inside pre-stringified JSON.
 * JSON 字符串里的库名字段。
 */
const VAULT_JSON_FIELD_RE = new RegExp(`("(?:(?:remote|local|target|source)[_-]?)?vault(?:[_-]?name)?"\\s*[:：]\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi");
/**
 * Vault-name query parameter in URLs.
 * URL 查询串里的库名参数。
 */
const VAULT_QUERY_RE = /([?&]vault=)([^&#\s"']+)/gi;

const PLACEHOLDER_VAULT_PATH = "[vault-path]";
const PLACEHOLDER_SERVER = "[server]";
const PLACEHOLDER_VAULT = "[vault]";
const PLACEHOLDER_USER = "[user]";

/**
 * Runtime redaction context (vault path, vault name, server hosts).
 * 脱敏时可用的运行时上下文（路径、库名、服务器地址）。
 */
export interface DiagnosticRedactionContext {
    /**
     * Vault base path; omitted on mobile.
     * 当前库的磁盘绝对路径；移动端取不到时留空。
     */
    vaultPath?: string;
    /**
     * Configured vault name.
     * 当前配置的库名。
     */
    vaultName?: string;
    /**
     * Server URLs or bare host names.
     * 服务地址（可带协议与路径）或裸主机名。
     */
    serverHosts?: readonly string[];
}

type DiagnosticRedactionContextProvider = () => DiagnosticRedactionContext | null | undefined;

let redactionContextProvider: DiagnosticRedactionContextProvider | null = null;

/**
 * Registers the redaction-context provider. It is read on every redaction, so mid-session
 * setting changes are honoured. Passing `null`/`undefined` restores credential-only redaction.
 * 注册脱敏上下文提供者。每次脱敏时现取，用户中途改设置也能按新值遮住。
 * 传 `null` / `undefined` 清除，回到只做凭据脱敏的旧行为。
 *
 * @param provider Callback returning the current redaction context, or `null`/`undefined` to clear / 返回当前脱敏上下文的回调，传 `null`/`undefined` 表示清除
 * @example
 * ```ts
 * setDiagnosticRedactionContext(() => ({ vaultName: plugin.settings.vault }))
 * ```
 */
export function setDiagnosticRedactionContext(provider?: DiagnosticRedactionContextProvider | null): void {
    redactionContextProvider = typeof provider === "function" ? provider : null;
}

/**
 * Reads the active redaction context safely, returning `null` if unset or throwing.
 * 安全读取当前脱敏上下文；未注册或抛错时返回 `null`。
 *
 * @returns Current context object or `null` / 当前上下文对象或 `null`
 */
function currentRedactionContext(): DiagnosticRedactionContext | null {
    if (!redactionContextProvider) return null;
    try {
        const context = redactionContextProvider();
        return context && typeof context === "object" ? context : null;
    } catch {
        return null;
    }
}

/**
 * Escapes regular expression metacharacters in a literal string.
 * 转义字符串中的正则表达式元字符。
 *
 * @param value Literal string to escape / 待转义的字面量字符串
 * @returns Regex-safe string / 可安全用于正则的字符串
 */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips trailing forward or backward path separators.
 * 移除路径末尾的正/反斜杠分隔符。
 *
 * @param value Path string / 路径字符串
 * @returns Path string without trailing separators / 去除尾部分隔符后的路径字符串
 */
function stripTrailingSeparators(value: string): string {
    return value.replace(/[\\/]+$/, "");
}

/**
 * Builds slash, percent-encoded, and drive-prefixed variants of an absolute vault path.
 * 生成库绝对路径的各种写法：正/反斜杠、百分号编码、盘符前缀等（`file://` 由正则统一处理）。
 *
 * @param vaultPath Absolute vault directory path / 库的磁盘绝对路径
 * @returns Deduplicated variants sorted longest-first / 按长度降序去重后的变体数组
 */
function buildVaultPathVariants(vaultPath: string): string[] {
    const raw = vaultPath.trim();
    if (!raw) return [];
    const forward = stripTrailingSeparators(raw.replace(/\\/g, "/"));
    const backward = stripTrailingSeparators(raw.replace(/\//g, "\\"));
    const variants = new Set<string>();
    const add = (value: string) => {
        if (!value || !value.trim()) return;
        // Skip root or drive-root prefixes to avoid replacing every slash in logs.
        // 根目录或盘符根做前缀会把日志里所有位置都替换掉。
        if (value === "/" || /^[a-z]:$/i.test(value)) return;
        variants.add(value);
    };
    for (const base of [forward, backward]) {
        add(base);
        // `file:///C:/...` adds an extra leading slash before drive paths.
        // `file:///C:/...` 在盘符路径前会多一个斜杠。
        if (/^[a-z]:[\\/]/i.test(base)) add(`/${base}`);
        const uriEncoded = encodeURI(base);
        const componentEncoded = encodeURIComponent(base);
        add(uriEncoded);
        add(componentEncoded);
        add(uriEncoded.replace(/%20/g, "+"));
        add(componentEncoded.replace(/%20/g, "+"));
        add(uriEncoded.replace(/%[0-9A-F]{2}/g, match => match.toLowerCase()));
        add(componentEncoded.replace(/%[0-9A-F]{2}/g, match => match.toLowerCase()));
    }
    // Prefer longer prefixes so a shorter path cannot match only part of a longer one.
    // 长前缀优先，避免短路径先命中长路径的一部分。
    return Array.from(variants).sort((left, right) => right.length - left.length);
}

/**
 * Replaces occurrences of the vault base path (and its encodings) with a placeholder.
 * 将文本中的库绝对路径及其编码形式替换为占位符。
 *
 * @param text Input text / 输入文本
 * @param vaultPath Absolute vault path to redact / 待脱敏的库绝对路径
 * @returns Redacted text / 脱敏后的文本
 */
function redactVaultPath(text: string, vaultPath: string): string {
    const variants = buildVaultPathVariants(vaultPath);
    if (variants.length === 0) return text;
    const alternation = variants.map(escapeRegExp).join("|");
    const re = new RegExp(
        `(^|[^A-Za-z0-9_.\\/-])(?:file:\\/\\/)?(?:${alternation})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
        "gi",
    );
    return text.replace(re, (_match, prefix: string) => `${prefix}${PLACEHOLDER_VAULT_PATH}`);
}

/**
 * Home directory usernames in non-vault paths (`/Users/x/`, `/home/x/`, `C:\Users\x\`, `C:/Users/x/`).
 * 非库路径里的用户名：`/Users/x/`、`/home/x/`、`C:\Users\x\`、`C:/Users/x/`。
 */
const POSIX_HOME_USER_RE = /(\/(?:Users|home)\/)(?!\[user\])([^\\/\s"'<>|:,;)\]}]+)/gi;
const WINDOWS_HOME_USER_RE = /([A-Za-z]:[\\/]Users[\\/])(?!\[user\])([^\\/\s"'<>|:,;)\]}]+)/gi;

/**
 * Replaces OS home-directory usernames with a placeholder.
 * 将操作系统用户主目录路径中的用户名替换为占位符。
 *
 * @param text Input text / 输入文本
 * @returns Redacted text / 脱敏后的文本
 */
function redactUserPaths(text: string): string {
    return text
        .replace(POSIX_HOME_USER_RE, (_match, prefix: string) => `${prefix}${PLACEHOLDER_USER}`)
        .replace(WINDOWS_HOME_USER_RE, (_match, prefix: string) => `${prefix}${PLACEHOLDER_USER}`);
}

/**
 * Normalizes a host name by stripping brackets, trailing dots, and casing.
 * 标准化主机名（去除方括号、尾部点号并转小写）。
 *
 * @param value Raw host string / 原始主机名字符串
 * @returns Normalized lowercase host / 标准化后的小写主机名
 */
function normalizeHost(value: string): string {
    return value.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

/**
 * Checks whether a string looks like a valid hostname or IPv6 literal.
 * 检查字符串是否为合理的主机名或 IPv6 字面量。
 *
 * @param host Normalized host candidate / 待校验的标准化主机名
 * @returns True if plausible / 若合理则返回 true
 */
function isPlausibleHost(host: string): boolean {
    if (host.length < 2 || /\s/.test(host)) return false;
    // IPv6 literal.
    // IPv6 字面量。
    if (host.includes(":")) return /^[0-9a-f:]+$/i.test(host);
    // Allow escaped regex metacharacters such as `+` and parentheses.
    // 允许 `+`、括号等字符，转义后进正则不会出错。
    return /^[a-z0-9][a-z0-9._+()%-]*[a-z0-9]$/i.test(host);
}

/**
 * Extracts a hostname from a URL, bare host, or configuration string (stripping scheme, path, and port).
 * 从地址、主机名或多行配置里取出主机名（去掉协议、路径、端口）。
 *
 * @param value Raw endpoint value / 原始服务地址值
 * @returns Normalized hostname or empty string / 标准化主机名或空字符串
 */
function extractServerHost(value: unknown): string {
    if (typeof value !== "string") return "";
    const raw = value.trim();
    if (!raw) return "";
    if (typeof URL === "function" && /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        try {
            return normalizeHost(new URL(raw).hostname);
        } catch {
            // Fall through to manual parsing.
            // 解析失败则回退到手动截取。
        }
    }
    let rest = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^\/\//, "");
    rest = rest.replace(/^[^@/?#\s]*@/, "");
    rest = rest.split(/[/?#\s]/)[0] || "";
    if (rest.startsWith("[")) {
        const end = rest.indexOf("]");
        if (end > 1) return normalizeHost(rest.slice(1, end));
    }
    const firstColon = rest.indexOf(":");
    if (firstColon > 0 && rest.indexOf(":", firstColon + 1) === -1 && /^\d+$/.test(rest.slice(firstColon + 1))) {
        rest = rest.slice(0, firstColon);
    }
    return normalizeHost(rest);
}

/**
 * Extracts, validates, deduplicates, and length-sorts configured server hostnames.
 * 从配置的服务地址列表提取、校验、去重并按长度降序排列主机名。
 *
 * @param serverHosts Optional list of server URLs or hosts / 可选的服务地址或主机名列表
 * @returns Sorted list of plausible hosts / 排序后的有效主机名列表
 */
function buildServerHosts(serverHosts: readonly string[] | undefined): string[] {
    const hosts = new Set<string>();
    for (const entry of serverHosts ?? []) {
        const host = extractServerHost(entry);
        if (isPlausibleHost(host)) hosts.add(host);
    }
    return Array.from(hosts).sort((left, right) => right.length - left.length);
}

/**
 * Replaces configured server URLs and bare hostnames with a placeholder.
 * 将文本中的配置服务器地址与裸主机名替换为占位符。
 *
 * @param text Input text / 输入文本
 * @param serverHosts Optional list of server URLs or hosts / 可选的服务地址或主机名列表
 * @returns Redacted text / 脱敏后的文本
 */
function redactServerHosts(text: string, serverHosts: readonly string[] | undefined): string {
    const hosts = buildServerHosts(serverHosts);
    if (hosts.length === 0) return text;
    let result = text;
    for (const host of hosts) {
        const pattern = host.includes(":") ? `\\[${escapeRegExp(host)}\\]` : escapeRegExp(host);
        // Replace scheme-prefixed URLs first while keeping scheme, userinfo, and path.
        // 先替换带协议头的地址，保留协议与后面的接口路径（userinfo 也保留）。
        const urlRe = new RegExp(
            `((?:https?|wss?):\\/\\/)([^\\/\\s"'<>@]*@)?(?:${pattern})(?::\\d{1,5})?(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
            "gi",
        );
        result = result.replace(urlRe, (_match, scheme: string, userinfo: string | undefined) =>
            `${scheme}${userinfo ?? ""}${PLACEHOLDER_SERVER}`);
        // Then replace bare hostnames (e.g. ENOTFOUND / ECONNREFUSED errors).
        // 再替换裸主机名（报错信息里的 ENOTFOUND / ECONNREFUSED 等）。
        const bareRe = new RegExp(
            `(^|[^A-Za-z0-9_.-])(?:${pattern})(?::\\d{1,5})?(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
            "gi",
        );
        result = result.replace(bareRe, (_match, prefix: string) => `${prefix}${PLACEHOLDER_SERVER}`);
    }
    return result;
}

/**
 * Checks whether a character is an ASCII/underscore/CJK word character.
 * 判断字符是否为字母、数字、下划线或中文字符。
 *
 * @param char Single character or `undefined` / 单个字符或 `undefined`
 * @returns True if it is a word character / 若为词字符则返回 true
 */
function isWordChar(char: string | undefined): boolean {
    return !!char && /[A-Za-z0-9_\u4e00-\u9fff]/.test(char);
}

/**
 * Replaces whole-word occurrences of the vault name in free text, skipping filenames/identifiers like `doge-notes.md`.
 * 自由文本里的库名：整词相等才替换。`doge-notes.md` 里只作为文件名一部分出现的库名不替换，
 * 单独出现的库名仍替换。
 *
 * @param text Input text / 输入文本
 * @param vaultName Configured vault name / 配置的库名
 * @returns Redacted text / 脱敏后的文本
 */
function redactVaultNameInText(text: string, vaultName: string): string {
    const name = vaultName.trim();
    if (!name) return text;
    const re = new RegExp(`(^|[^A-Za-z0-9_\\u4e00-\\u9fff])(${escapeRegExp(name)})(?![A-Za-z0-9_\\u4e00-\\u9fff])`, "g");
    return text.replace(re, (match: string, prefix: string, _name: string, offset: number) => {
        const start = offset + prefix.length;
        const end = start + name.length;
        const prev = start > 0 ? text[start - 1] : "";
        const prev2 = start > 1 ? text[start - 2] : "";
        const next = text[end] ?? "";
        const next2 = text[end + 1] ?? "";
        // Do not replace when embedded in a filename or identifier (e.g. `doge-notes.md`, `my-doge`).
        // 文件名/标识符的一部分（`doge-notes.md`、`my-doge`）不替换。
        if ((prev === "-" || prev === ".") && isWordChar(prev2)) return match;
        if ((next === "-" || next === ".") && isWordChar(next2)) return match;
        // Skip already-replaced placeholders to avoid turning `[vault]` into `[[vault]]`.
        // 已经是占位符，避免 `[vault]` 变成 `[[vault]]`。
        if (prev === "[" && next === "]") return match;
        // Skip JSON key names (`"vault":`); values are handled by the JSON field rule.
        // JSON 键名本身（`"vault":`）不替换；对应的值已由字段规则处理。
        if (prev === '"' && next === '"' && /^\s*[:：]/.test(text.slice(end + 1))) return match;
        return `${prefix}${PLACEHOLDER_VAULT}`;
    });
}

/**
 * Applies runtime-context redactions (vault path, usernames, server hosts, vault name).
 * 应用运行时上下文脱敏（库路径、用户名、服务器地址、库名）。
 *
 * @param text Input text / 输入文本
 * @param context Active redaction context or `null` / 当前脱敏上下文或 `null`
 * @returns Redacted text / 脱敏后的文本
 */
function redactWithContext(text: string, context: DiagnosticRedactionContext | null): string {
    if (!context) return text;
    const vaultPath = typeof context.vaultPath === "string" ? context.vaultPath : "";
    const vaultName = typeof context.vaultName === "string" ? context.vaultName.trim() : "";
    let result = text;
    if (vaultPath.trim()) result = redactVaultPath(result, vaultPath);
    result = redactUserPaths(result);
    result = redactServerHosts(result, context.serverHosts);
    if (vaultName) {
        result = result.replace(VAULT_QUERY_RE, `$1${PLACEHOLDER_VAULT}`);
        result = result.replace(VAULT_JSON_FIELD_RE, `$1"${PLACEHOLDER_VAULT}"`);
        result = redactVaultNameInText(result, vaultName);
        // A vault name with spaces or non-ASCII text appears URL-encoded in paths (`Private Vault` -> `Private%20Vault`).
        // 库名含空格 / 中文时，网址路径里出现的是编码形式（`Private Vault` -> `Private%20Vault`）。
        let encodedVaultName = "";
        try {
            encodedVaultName = encodeURIComponent(vaultName);
        } catch {
            // Skip unencodable vault names (e.g. lone surrogates).
            // 孤立代理项等无法编码的库名：跳过。
        }
        if (encodedVaultName && encodedVaultName !== vaultName) {
            result = result.replace(new RegExp(escapeRegExp(encodedVaultName), "gi"), PLACEHOLDER_VAULT);
        }
    }
    return result;
}

/**
 * Credential field names (optionally prefixed, e.g. `x-`). Authorization/Cookie are handled separately below.
 * 凭据类字段名（可带 `x-` 之类前缀）；Authorization/Cookie 单独处理，见下。
 */
const CREDENTIAL_NAME = "(?:[a-z0-9]+[_-])*(?:api[_-]?token|access[_-]?token|password|passwd|pwd|secret|private[_-]?key|api[_-]?key|credentials?|token)";

const URL_PARAM_RE = /([?&](?:token|api[_-]?token|access[_-]?token|authorization|password|passwd|secret|cookie|private[_-]?key|api[_-]?key)=)[^&#\s"']*/gi;
const JSON_FIELD_RE = new RegExp(`("(?:[a-z0-9]+[_-])*(?:api[_-]?token|access[_-]?token|authorization|password|passwd|pwd|secret|cookie|private[_-]?key|api[_-]?key|credentials?|token)"\\s*[:：]\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi");
/**
 * Redact the whole Cookie header value (a single header may contain multiple cookies).
 * Cookie 头整行值全部脱敏（一个头里可能带多个 cookie）。
 */
const COOKIE_HEADER_RE = /\b(cookie)\s*[:：][ \t]*[^\r\n]*/gi;
/**
 * Replace the whole credential after the Authorization scheme so no raw secret remains.
 * Authorization 头：方案名后的整段凭据替换，不能留下 `[redacted] <原凭据>`。
 */
const AUTH_SCHEME_RE = /\b(authorization)\s*[:：]\s*([A-Za-z][A-Za-z0-9._~+/-]*)[ \t]+([^\s,;"'&]+)/gi;
/**
 * Authorization header without a scheme (`Authorization: abc`); scheme forms are handled by `AUTH_SCHEME_RE`.
 * 无方案名的 Authorization 头（`Authorization: abc`）；已带方案名的由 `AUTH_SCHEME_RE` 处理。
 */
const AUTH_SINGLE_RE = /\b(authorization)\s*[:：]\s*(?!\[redacted\])(?![A-Za-z][A-Za-z0-9._~+/-]*\s)([^\s,;"'&]+)/gi;
/**
 * Colon-separated credential pairs (`token: xxx`, `apiToken：xxx`, `x-api-token: xxx`), including full-width colons.
 * `token: xxx` / `apiToken：xxx` / `x-api-token: xxx`，含全角冒号。
 */
const COLON_FIELD_RE = new RegExp(`\\b(${CREDENTIAL_NAME})([ \\t]*[:：][ \\t]*)(?![ \\t]*\\[redacted\\])(?![ \\t]*Bearer[ \\t]+\\[redacted\\])(?:"(?:[^"\\\\]|\\\\.)*"|[^\\s,;"'&]+)`, "gi");
/**
 * Only the password in URL userinfo (`//user:pass@host`) is replaced.
 * URL userinfo：`//user:pass@host` 只替换密码。
 */
const URL_USERINFO_RE = /(\/\/[^/\s:@]+:)([^/\s@]*)@/g;
const KEY_VALUE_RE = /\b(token|api[_-]?token|access[_-]?token|authorization|password|passwd|secret|cookie|private[_-]?key)\s*=\s*(?!\[redacted\])[^\s&#,;"'[\]]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

/**
 * Redacts credentials inside plain text (URL params/userinfo, JSON fields, Authorization/Cookie, Bearer, JWT, private keys).
 * 文本级脱敏：URL 参数与 userinfo、JSON 字段、Authorization/Cookie、Bearer、JWT、私钥块。
 *
 * @param text Input text / 输入文本
 * @returns Text with credentials redacted / 脱敏凭据后的文本
 */
function redactCredentialText(text: string): string {
    return text
        .replace(PRIVATE_KEY_BLOCK_RE, "[redacted private key]")
        .replace(CONTENT_JSON_FIELD_RE, '$1"[content omitted]"')
        .replace(URL_PARAM_RE, "$1[redacted]")
        .replace(URL_USERINFO_RE, "$1[redacted]@")
        .replace(JSON_FIELD_RE, (_match, prefix: string) => `${prefix}"[redacted]"`)
        .replace(COOKIE_HEADER_RE, (_match, name: string) => `${name}: [redacted]`)
        .replace(AUTH_SCHEME_RE, (_match, name: string, scheme: string) => `${name}: ${scheme} [redacted]`)
        .replace(AUTH_SINGLE_RE, (_match, name: string) => `${name}: [redacted]`)
        .replace(BEARER_RE, "Bearer [redacted]")
        .replace(JWT_RE, "[redacted token]")
        .replace(COLON_FIELD_RE, (_match, name: string, separator: string) => `${name}${separator}[redacted]`)
        .replace(KEY_VALUE_RE, "$1=[redacted]");
}

/**
 * Applies credential redaction followed by runtime-context redaction to a string.
 * 对字符串依次执行凭据脱敏与运行时上下文脱敏。
 *
 * @param text Input text / 输入文本
 * @param context Active redaction context or `null` / 当前脱敏上下文或 `null`
 * @returns Redacted text / 脱敏后的文本
 */
function redactDiagnosticTextWithContext(text: string, context: DiagnosticRedactionContext | null): string {
    if (typeof text !== "string") return text;
    return redactWithContext(redactCredentialText(text), context);
}

/**
 * Redacts credentials and runtime context (vault path, username, server hosts, vault name) from text.
 * Falls back to credential-only redaction when no context provider is registered.
 * 文本级脱敏：凭据 + 运行时上下文（库路径、用户名、服务器地址、库名）。
 * 未注册上下文时只做凭据脱敏，与原行为一致。
 *
 * @param text Input diagnostic text / 输入诊断文本
 * @returns Redacted diagnostic text / 脱敏后的诊断文本
 * @example
 * ```ts
 * const safe = redactDiagnosticText("Authorization: Bearer secret123")
 * ```
 */
export function redactDiagnosticText(text: string): string {
    return redactDiagnosticTextWithContext(text, currentRedactionContext());
}

/**
 * Formats an `Error` instance while preserving its name, redacted message, and redacted stack.
 * 格式化 `Error` 对象，保留错误名并对其 message 与 stack 执行文本脱敏。
 *
 * @param error Error instance / 错误对象
 * @param context Active redaction context or `null` / 当前脱敏上下文或 `null`
 * @returns Redacted error description with stack / 脱敏后的错误描述与调用栈
 */
function describeError(error: Error, context: DiagnosticRedactionContext | null): string {
    const name = error.name || "Error";
    const message = redactDiagnosticTextWithContext(error.message ?? "", context);
    const header = `${name}: ${message}`;
    let stack = error.stack ? redactDiagnosticTextWithContext(String(error.stack), context) : "";
    // Drop the duplicated header line from the start of the stack trace.
    // stack 的第一行通常就是错误头，去掉避免重复。
    if (stack.startsWith(header)) stack = stack.slice(header.length).replace(/^\n/, "");
    return stack ? `${header}\n${stack}` : header;
}

/**
 * Checks whether a value is an `ArrayBuffer` or typed-array view.
 * 判断值是否为 `ArrayBuffer` 或视图对象（TypedArray / DataView）。
 *
 * @param value Value to check / 待检查的值
 * @returns True if binary / 若为二进制对象则返回 true
 */
function isBinary(value: unknown): boolean {
    if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) return true;
    return typeof ArrayBuffer !== "undefined" && typeof ArrayBuffer.isView === "function" && ArrayBuffer.isView(value);
}

/**
 * Formats a diagnostic value without credentials, note bodies, or binary payloads.
 * 诊断对象转字符串：保留排障信息，同时去掉凭据、正文与二进制。
 *
 * @param value Any diagnostic value to format / 待格式化的诊断值
 * @returns Redacted string representation / 脱敏后的字符串表示
 * @example
 * ```ts
 * const line = formatDiagnostic({ token: "abc", ok: true })
 * ```
 */
export function formatDiagnostic(value: unknown): string {
    const seen = new WeakSet<object>();
    const context = currentRedactionContext();
    const vaultName = typeof context?.vaultName === "string" ? context.vaultName.trim() : "";
    const visit = (item: unknown, key = ""): unknown => {
        if (key && SENSITIVE_KEY.test(key)) return "[redacted]";
        if (key && CONTENT_KEY.test(key)) return "[content omitted]";
        if (key && vaultName && VAULT_KEY.test(key)) return PLACEHOLDER_VAULT;
        if (item instanceof Error) return describeError(item, context);
        if (isBinary(item)) return "[binary omitted]";
        if (typeof item === "string") {
            const trimmed = item.trimStart();
            // Objects in logs are often pre-stringified JSON: parse first so body fields can be omitted.
            // 日志里的对象通常已被 safeStringify 成 JSON：解析后再按字段脱敏，避免正文被当普通文本保留。
            if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
                try {
                    return visit(JSON.parse(item) as unknown);
                } catch {
                    // Treat as ordinary diagnostic text when JSON parsing fails.
                    // 解析失败则按普通诊断文本处理。
                }
            }
            return redactDiagnosticTextWithContext(item, context);
        }
        if (typeof item === "bigint") return String(item);
        if (typeof item === "function") {
            const fn = item as { name?: string };
            return `[Function ${fn.name || "anonymous"}]`;
        }
        if (item && typeof item === "object") {
            if (seen.has(item)) return "[circular]";
            seen.add(item);
            if (Array.isArray(item)) return item.map(entry => visit(entry));
            if (item instanceof Map) {
                return Array.from(item.entries()).map(([mapKey, mapValue]) =>
                    [visit(mapKey), visit(mapValue, typeof mapKey === "string" ? mapKey : "")]);
            }
            if (item instanceof Set) return Array.from(item.values()).map(entry => visit(entry));
            return Object.fromEntries(Object.entries(item).map(([entryKey, entryValue]) => [entryKey, visit(entryValue, entryKey)]));
        }
        return item;
    };
    const result = visit(value);
    if (typeof result === "string") return result;
    try {
        const serialized = JSON.stringify(result);
        return serialized === undefined ? String(result) : serialized;
    } catch {
        return "[unserializable]";
    }
}
