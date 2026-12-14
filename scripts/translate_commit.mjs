/**
 * Commit Message Bilingual Translator (LLM-based)
 * 提交信息中英双语翻译脚本（基于 OpenAI 兼容大模型 API，兼容 OpenRouter 与 SiliconFlow）
 *
 * Environment variables / 环境变量:
 *   TRANSLATE_API            (Required / 必填) API base URL or full /chat/completions endpoint
 *   TRANSLATE_MODEL          (Required / 必填) Model name / 模型名称
 *   TRANSLATE_TOKEN          (Required / 必填) API bearer token / API 密钥
 *   COMMIT_MSG               (Optional / 可选) Commit message text (or pass via CLI args)
 *   TRANSLATE_TIMEOUT_MS     (Optional / 可选) Request timeout in ms (default: 60000)
 *   TRANSLATE_RETRY_DELAY_MS (Optional / 可选) Base retry delay in ms (default: 2000)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = path.resolve(__dirname, "..");
const ENV_FILE = path.join(BASE_DIR, ".env");

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_RETRY_DELAY_MS = 2000;
const MAX_ATTEMPTS = 3;
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 422]);

const SYSTEM_PROMPT = `You are a professional technical translator for software release notes.
Convert the given Git commit message into a line-by-line bilingual (Simplified Chinese + English) release note.

STRICT RULES:
1. Process the input line by line and preserve the exact line order, blank lines, indentation, Markdown syntax (headings like \`###\`, list markers like \`-\` or \`*\`, bold/italic), and emojis.
2. For each non-empty line:
   - First, output the Simplified Chinese line (if the original line is already in Simplified Chinese, keep it verbatim without rewriting; if it is in English, translate it into natural, concise Simplified Chinese).
   - Immediately on the next line, output the English line (if the original line is already in English, keep it verbatim; if it is in Chinese, translate it into natural, concise technical English), preserving the exact same indentation, Markdown prefix, and emojis.
3. Preserve all inline code (\`\` \`...\` \`\`), file paths, config keys, CLI commands, identifiers, version numbers, URLs, and technical proper nouns (e.g., Git, WebSocket, MCP, OIDC, Docker, fnOS) verbatim without translating them.
4. Output ONLY the final bilingual Markdown content. Do NOT wrap the output in markdown code fences (\`\`\`), and do NOT add any explanations, preambles, or extra notes.

EXAMPLE INPUT:
### 🛠 修复
- 修复 \`localfs\` 路径校验中的漏洞。

EXAMPLE OUTPUT:
### 🛠 修复
### 🛠 Fixes
- 修复 \`localfs\` 路径校验中的漏洞。
- Fixed a vulnerability in \`localfs\` path validation.`;

/**
 * Load .env file from repository root without overriding existing env vars.
 * 从仓库根目录加载 .env 文件（不覆盖已有的环境变量）。
 */
function loadDotEnv() {
  if (!fs.existsSync(ENV_FILE)) return;
  const envContent = fs.readFileSync(ENV_FILE, "utf-8");
  for (const line of envContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([^=]+)=(.*)$/);
    if (!match) continue;
    const key = match[1].trim();
    const value = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

/**
 * Sanitize text into a single line and truncate for concise error reporting.
 * 将文本规范化为单行并截断，用于简洁的错误信息输出。
 */
function sanitizeSummary(text, maxLen = 500) {
  const normalized = String(text ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}...`;
}

/**
 * Print GitHub Actions error annotation to stderr and exit with code 1.
 * 向 stderr 输出 GitHub Actions 错误注解并以退出码 1 终止。
 */
function fail(reason) {
  const cleanReason = sanitizeSummary(reason, 800);
  console.error(`::error title=Release 翻译失败::${cleanReason}`);
  process.exit(1);
}

/**
 * Custom error marking whether a failure should skip retries.
 * 自定义错误类型，用于区分是否应立即终止而不重试。
 */
class TranslateError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.name = "TranslateError";
    this.retryable = retryable;
  }
}

/**
 * Normalize TRANSLATE_API into a valid /chat/completions endpoint URL.
 * 将 TRANSLATE_API 规范化为合法的 /chat/completions 请求地址。
 */
export function buildEndpoint(rawApi) {
  const trimmed = String(rawApi ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new TranslateError("环境变量 TRANSLATE_API 未配置或为空", { retryable: false });
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TranslateError(`TRANSLATE_API 不是合法的 URL: ${trimmed}`, { retryable: false });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TranslateError(`TRANSLATE_API 协议不支持: ${parsed.protocol}`, { retryable: false });
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (!/\/chat\/completions$/i.test(pathname)) {
    parsed.pathname = `${pathname}/chat/completions`;
  } else {
    parsed.pathname = pathname;
  }

  return parsed;
}

/**
 * Build request headers with OpenRouter-specific metadata when applicable.
 * 构造请求头；当目标为 openrouter.ai 时自动附加推荐的识别头。
 */
export function buildHeaders(parsedUrl, token) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };

  const host = parsedUrl.hostname.toLowerCase();
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    headers["HTTP-Referer"] = "https://github.com/haierkeys/obsidian-fast-note-sync";
    headers["X-Title"] = "obsidian-fast-note-sync-release";
  }

  return headers;
}

/**
 * Strip inline code spans and count English words (`[A-Za-z]{2,}`).
 * 剥离行内代码并统计英文单词数量。
 */
function countEnglishWords(text) {
  const withoutCode = text.replace(/`[^`]*`/g, " ");
  const matches = withoutCode.match(/[A-Za-z]{2,}/g);
  return {
    withoutCode,
    count: matches ? matches.length : 0,
  };
}

/**
 * Strip <think> blocks / outer markdown code fences and validate bilingual output.
 * 清理模型思考标签与外层代码围栏，并校验双语翻译结果有效性。
 */
export function cleanAndValidateOutput(rawContent, originalMsg) {
  let cleaned = String(rawContent ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();

  const fenceMatch = cleaned.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  if (!cleaned) {
    throw new TranslateError("模型返回内容为空", { retryable: true });
  }

  const origNonEmpty = originalMsg.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const outNonEmpty = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  if (outNonEmpty <= origNonEmpty) {
    throw new TranslateError(
      `译文行数校验失败（原文非空行 ${origNonEmpty}，输出非空行 ${outNonEmpty}，缺少双语对照行）`,
      { retryable: true }
    );
  }

  const origInfo = countEnglishWords(originalMsg);
  const outInfo = countEnglishWords(cleaned);
  const origHasChinese = /[\u4e00-\u9fff]/.test(origInfo.withoutCode);
  const outHasChinese = /[\u4e00-\u9fff]/.test(outInfo.withoutCode);

  if (origHasChinese) {
    if (outInfo.count === 0 || outInfo.count <= origInfo.count) {
      throw new TranslateError(
        `译文英文内容校验失败（原文英文词数 ${origInfo.count}，输出英文词数 ${outInfo.count}）`,
        { retryable: true }
      );
    }
  } else if (origInfo.count > 0 && !outHasChinese) {
    throw new TranslateError("译文中文内容校验失败（未检测到中文翻译内容）", { retryable: true });
  }

  return cleaned;
}

/**
 * Sleep helper for retry backoff.
 * 重试退避等待辅助函数。
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Send a single translation request to the OpenAI-compatible endpoint.
 * 向 OpenAI 兼容接口发送单次翻译请求。
 */
async function requestTranslation(endpointUrl, headers, model, commitMsg, timeoutMs) {
  let res;
  try {
    res = await fetch(endpointUrl.toString(), {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: commitMsg },
        ],
      }),
    });
  } catch (err) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const detail = isTimeout ? `请求超时（>${timeoutMs}ms）` : `网络请求异常: ${err?.message || err}`;
    throw new TranslateError(detail, { retryable: true });
  }

  const rawBody = await res.text();
  if (!res.ok) {
    const retryable = !NON_RETRYABLE_STATUS.has(res.status);
    throw new TranslateError(
      `API 返回 HTTP ${res.status}: ${sanitizeSummary(rawBody)}`,
      { retryable }
    );
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch (err) {
    throw new TranslateError(
      `API 返回非 JSON 响应 (HTTP ${res.status}): ${sanitizeSummary(rawBody)}`,
      { retryable: true }
    );
  }

  // OpenRouter may return HTTP 200 with a top-level error object.
  // OpenRouter 有时会返回 HTTP 200 且在 JSON 顶层携带 error 字段。
  if (data?.error) {
    const errCode = data.error.code ?? "";
    const errMsg = data.error.message || JSON.stringify(data.error);
    const numericCode = Number(errCode);
    const retryable = !NON_RETRYABLE_STATUS.has(numericCode);
    throw new TranslateError(
      `API 响应错误${errCode ? ` (code ${errCode})` : ""}: ${sanitizeSummary(errMsg)}`,
      { retryable }
    );
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new TranslateError(
      `API 响应缺少 choices[0].message.content: ${sanitizeSummary(rawBody)}`,
      { retryable: true }
    );
  }

  return cleanAndValidateOutput(content, commitMsg);
}

/**
 * Parse positive integer env var with fallback default.
 * 解析正整数环境变量，非法时回退默认值。
 */
function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(String(val ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main() {
  loadDotEnv();

  const api = process.env.TRANSLATE_API?.trim();
  const model = process.env.TRANSLATE_MODEL?.trim();
  const token = process.env.TRANSLATE_TOKEN?.trim();
  const cliMsg = process.argv.slice(2).join(" ");
  const commitMsg = (cliMsg || process.env.COMMIT_MSG || "").trim();

  if (!api) fail("缺少环境变量 TRANSLATE_API");
  if (!model) fail("缺少环境变量 TRANSLATE_MODEL");
  if (!token) fail("缺少环境变量 TRANSLATE_TOKEN");
  if (!commitMsg) fail("提交信息 COMMIT_MSG 为空");

  const timeoutMs = parsePositiveInt(process.env.TRANSLATE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const retryDelayMs = parsePositiveInt(process.env.TRANSLATE_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS);

  let endpointUrl;
  try {
    endpointUrl = buildEndpoint(api);
  } catch (err) {
    fail(err.message);
  }

  const headers = buildHeaders(endpointUrl, token);
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      console.error(`[translate_commit] 尝试第 ${attempt}/${MAX_ATTEMPTS} 次翻译 (model=${model}, host=${endpointUrl.host})...`);
      const translated = await requestTranslation(endpointUrl, headers, model, commitMsg, timeoutMs);
      process.stdout.write(`${translated}\n`);
      return;
    } catch (err) {
      lastError = err;
      const retryable = err instanceof TranslateError ? err.retryable : true;
      console.error(`[translate_commit] 第 ${attempt} 次尝试失败: ${sanitizeSummary(err.message)}`);

      if (!retryable || attempt === MAX_ATTEMPTS) {
        break;
      }

      const waitMs = retryDelayMs * attempt;
      console.error(`[translate_commit] ${waitMs}ms 后进行重试...`);
      await sleep(waitMs);
    }
  }

  fail(lastError?.message || "未知翻译错误");
}

/**
 * Safely resolve symlinks/junctions without throwing on synthetic argv[1] values.
 * 安全解析符号链接/目录联接，避免对虚拟 argv[1] 报错。
 */
function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return "";
  }
}

const resolvedArgv1 = process.argv[1] ? safeRealpath(process.argv[1]) : "";
const resolvedSelf = safeRealpath(fileURLToPath(import.meta.url));
const isEntrypoint =
  Boolean(resolvedArgv1 && resolvedSelf) &&
  (process.platform === "win32"
    ? resolvedArgv1.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedArgv1 === resolvedSelf);

if (isEntrypoint) {
  main().catch((err) => {
    fail(err?.message || String(err));
  });
}
