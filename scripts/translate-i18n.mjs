import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";

/**
 * i18n Translation Script using OpenAI-compatible API
 * 使用 OpenAI 兼容 API 的 i18n 翻译脚本
 *
 * Batch Atomic Sync Mode / 批次原子同步模式:
 * 1. The dictionary (.translate-dict.json) stores source (zh-CN) key -> content MD5.
 *    字典 (.translate-dict.json) 记录 zh-CN 的 Key -> 内容 MD5。
 * 2. The dictionary is updated only after a batch (70 entries) succeeds across all target languages.
 *    只有当一个批次 (70 条) 在所有目标语言中都翻译成功后，才更新字典。
 * 3. This guarantees strong synchronization consistency across all target locales.
 *    这保证了跨语言间的高度同步性。
 *
 * Usage / 用法:
 *   node scripts/translate-i18n.mjs [options]
 *
 * Options / 选项:
 *   --model <model_name>   Model name to use (default: qwen3.5-27b)
 *                          指定使用的模型 (默认: qwen3.5-27b)
 *   --lang <lang_code>     Target language codes separated by commas (e.g. --lang en,ja)
 *                          指定要翻译的目标语言，多个语言用逗号分隔 (例如: --lang en,ja)
 *   --force                Force re-translation of all entries, ignoring dictionary cache
 *                          强制重新翻译所有内容，忽略字典缓存
 *   --zh, --cn             Switch CLI output language to Simplified Chinese (default: English)
 *                          将命令行输出语言切换为简体中文 (默认: 英文)
 *   --cli-lang <en|zh>     Explicitly specify CLI output language (default: en)
 *                          显式指定命令行输出语言 (默认: en)
 *
 * Environment Variables / 环境变量:
 *   Configure in the root .env file or pass directly via shell environment:
 *   可以在根目录下的 .env 文件中配置，或直接在命令行传入:
 *   OPENAI_API_KEY         (Required / 必填) API key / API 密钥
 *   OPENAI_BASE_URL        (Optional / 可选) API base URL / API 基础路径 (default / 默认: https://www.dmxapi.cn/v1)
 *
 * Examples / 示例:
 *   # Translate all changed entries using .env (English CLI output by default)
 *   # 默认翻译所有变更 (依赖 .env 中的环境变量，命令行默认英文输出)
 *   node scripts/translate-i18n.mjs
 *
 *   # Output CLI logs in Simplified Chinese
 *   # 使用中文输出命令行日志
 *   node scripts/translate-i18n.mjs --zh
 *   node scripts/translate-i18n.mjs --cn
 *   node scripts/translate-i18n.mjs --cli-lang zh
 *
 *   # Force re-translation for English and Japanese
 *   # 强制重新翻译英文和日文
 *   node scripts/translate-i18n.mjs --lang en,ja --force
 *
 *   # Translate using a specific model
 *   # 使用指定的模型进行翻译
 *   node scripts/translate-i18n.mjs --model gpt-4o
 */

// ──────────────────────────── Config / 配置 ────────────────────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(__dirname, "../src/i18n/locales");
const DICT_FILE = path.resolve(__dirname, "../src/i18n/locales/.translate-dict.json");
const ENV_FILE = path.resolve(__dirname, "../.env");

// Load environment variables from .env without overriding existing ones
// 从 .env 加载环境变量（不覆盖已存在的环境变量）
if (fs.existsSync(ENV_FILE)) {
  const envContent = fs.readFileSync(ENV_FILE, "utf-8");
  envContent.split(/\r?\n/).forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const match = trimmed.match(/^([^=]+)=(.*)$/);
      if (match) {
        const key = match[1].trim();
        const value = match[2].trim().replace(/^(['"])(.*)\1$/, "$2"); // Strip surrounding quotes / 去除首尾引号
        if (!process.env[key]) process.env[key] = value;
      }
    }
  });
}

const SOURCE_LANG = "zh-CN";

const TARGET_LANGS = {
  en: "English",
  ja: "Japanese (日本語)",
  ko: "Korean (한국어)",
  ru: "Russian (Русский)",
  "zh-TW": "Traditional Chinese (繁體中文)",
};

const BATCH_SIZE = 70;

const args = process.argv.slice(2);

/**
 * Get the value of a CLI option (`--name value`).
 * 获取命令行参数值 (`--name value`)。
 */
function getArg(name) {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : null;
}

/**
 * Check whether a boolean CLI flag (`--name`) is present.
 * 检查命令行布尔开关 (`--name`) 是否存在。
 */
function hasFlag(name) {
  return args.includes(`--${name}`);
}

// ──────────────────────────── CLI i18n / 命令行输出多语言 ────────────────────────────
const cliLangArg = getArg("cli-lang")?.toLowerCase();
const useZh =
  hasFlag("zh") ||
  hasFlag("cn") ||
  cliLangArg === "zh" ||
  cliLangArg === "zh-cn" ||
  cliLangArg === "cn";

// CLI output message templates (English by default, switchable to Simplified Chinese)
// 命令行输出文案模板（默认英文，可通过参数切换为简体中文）
const MESSAGES = {
  en: {
    missingApiKey: "❌ Please set the environment variable OPENAI_API_KEY",
    dictParseFailed: (errMsg) => `⚠️  Failed to parse dictionary file: ${errMsg}. Rebuilding...`,
    dictSaveFailed: (errMsg) => `❌ Failed to save dictionary: ${errMsg}`,
    streamingProgress: (received, total, chars, elapsed) =>
      `     ⏳ Streaming... ${received}/${total} keys | ${chars} chars | ${elapsed}`,
    streamReceived: "     ✅ Stream response received",
    jsonParseRetry: "     ⚠️  JSON parse failed, retrying...",
    bannerTitle: "  i18n Translation Script (OpenAI) - Batch Atomic Sync Mode",
    modelLabel: (model) => `  Model:      ${model}`,
    apiBaseLabel: (url) => `  API Base:   ${url}`,
    sourceLabel: (lang, count) => `📖 Source: ${lang} (${count} keys)`,
    dictCached: (count) => `📚 Dict: ${count} cached key fingerprints`,
    targetLangs: (list) => `🌐 Target languages: ${list}\n`,
    allSynced: "✨ Everything is already up to date.",
    detectedChanges: (count, lang) => `📊 Detected ${count} changed keys (${lang})`,
    batchHeader: (current, total, progress) => `\n📦 [Batch ${current}/${total}] ${progress}`,
    langFailed: (langName, errMsg) => `     ❌ ${langName} failed: ${errMsg}`,
    batchDone: (duration) => `  ✅ Batch completed | 💾 Dictionary updated | ⏱️ ${duration}`,
    batchPartialFailed: (success, total) =>
      `  ⚠️  Some languages failed (${success}/${total}), dictionary not updated.`,
    summaryDone: (duration, apiCalls, keys) =>
      `  ✅ Finished | ⏱️ ${duration} | 🔄 API: ${apiCalls} | 📝 Keys: ${keys}`,
    fatalError: "❌ Fatal error:",
  },
  zh: {
    missingApiKey: "❌ 请设置环境变量 OPENAI_API_KEY",
    dictParseFailed: (errMsg) => `⚠️  字典文件解析失败: ${errMsg}，将重建`,
    dictSaveFailed: (errMsg) => `❌ 字典保存失败: ${errMsg}`,
    streamingProgress: (received, total, chars, elapsed) =>
      `     ⏳ 流式接收中... ${received}/${total} keys | ${chars} chars | ${elapsed}`,
    streamReceived: "     ✅ 流式响应接收完成",
    jsonParseRetry: "     ⚠️  JSON 解析失败，正在重试...",
    bannerTitle: "  i18n 翻译脚本 (OpenAI) - 批次原子同步模式",
    modelLabel: (model) => `  模型:       ${model}`,
    apiBaseLabel: (url) => `  接口地址:   ${url}`,
    sourceLabel: (lang, count) => `📖 源语言: ${lang} (${count} keys)`,
    dictCached: (count) => `📚 字典: 已缓存 ${count} 个 Key 的同步指纹`,
    targetLangs: (list) => `🌐 目标语言: ${list}\n`,
    allSynced: "✨ 所有内容均已同步。",
    detectedChanges: (count, lang) => `📊 检测到 ${count} 条 Key 发生变更 (${lang})`,
    batchHeader: (current, total, progress) => `\n📦 [批次 ${current}/${total}] ${progress}`,
    langFailed: (langName, errMsg) => `     ❌ ${langName} 失败: ${errMsg}`,
    batchDone: (duration) => `  ✅ 批次完成 | 💾 字典已更新 | ⏱️ ${duration}`,
    batchPartialFailed: (success, total) =>
      `  ⚠️  部分语言失败 (${success}/${total})，字典未更新。`,
    summaryDone: (duration, apiCalls, keys) =>
      `  ✅ 任务结束 | ⏱️ ${duration} | 🔄 API: ${apiCalls} | 📝 Key: ${keys}`,
    fatalError: "❌ 致命错误:",
  },
};

const msg = useZh ? MESSAGES.zh : MESSAGES.en;

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || "https://www.dmxapi.cn/v1";
const MODEL = getArg("model") || "qwen3.5-27b";
const langFilter = getArg("lang");
const forceAll = hasFlag("force");

if (!OPENAI_API_KEY) {
  console.error(msg.missingApiKey);
  process.exit(1);
}

// ──────────────────────────── Core / 核心逻辑 ────────────────────────────

/**
 * Compute the MD5 hash of a string.
 * 计算字符串的 MD5 摘要。
 */
function md5(str) {
  return crypto.createHash("md5").update(str, "utf-8").digest("hex");
}

/**
 * Load the translation fingerprint dictionary (flat map: key -> md5).
 * 读取翻译指纹字典（扁平结构: key -> md5）。
 */
function loadDict() {
  if (fs.existsSync(DICT_FILE)) {
    try {
      const content = fs.readFileSync(DICT_FILE, "utf-8").trim();
      return content ? JSON.parse(content) : {};
    } catch (e) {
      console.warn(msg.dictParseFailed(e.message));
    }
  }
  return {};
}

/**
 * Persist the translation fingerprint dictionary to disk.
 * 将翻译指纹字典保存到磁盘。
 */
function saveDict(dict) {
  try {
    fs.writeFileSync(DICT_FILE, JSON.stringify(dict, null, 2), "utf-8");
  } catch (e) {
    console.error(msg.dictSaveFailed(e.message));
  }
}

// ──────────────────────────── Helpers / 辅助函数 ────────────────────────────

/**
 * Format duration in milliseconds into a human-readable string.
 * 将毫秒耗时格式化为可读字符串。
 */
function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${s % 60}s`;
}

/**
 * Render an ASCII progress bar string.
 * 渲染命令行进度条字符串。
 */
function renderProgressBar(current, total, barWidth = 30) {
  if (total === 0) return "█".repeat(barWidth) + " 100% (0/0)";
  const pct = Math.round((current / total) * 100);
  const filled = Math.round((current / total) * barWidth);
  const empty = barWidth - filled;
  const bar = "█".repeat(filled) + "░".repeat(empty);
  return `${bar} ${pct}% (${current}/${total})`;
}

/**
 * Overwrite the current terminal line with progress text.
 * 在当前终端行原地刷新进度文本。
 */
function writeProgress(text) {
  if (process.stdout.clearLine) {
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
  }
  process.stdout.write(text);
}

/**
 * Parse a TypeScript locale file (`export default { ... }`) into a JS object.
 * 解析 TypeScript 语言包文件 (`export default { ... }`) 为 JS 对象。
 */
function parseLocaleFile(filePath) {
  const content = fs.readFileSync(filePath, "utf-8");
  const match = content.match(/export\s+default\s+(\{[\s\S]*\})\s*;?\s*$/);
  if (!match) throw new Error(`Cannot parse locale file: ${filePath}`);
  return new Function(`return ${match[1]}`)();
}

/**
 * Write translated entries to a locale file while preserving the source file layout and comments.
 * 按源文件行结构与注释格式将翻译结果写入目标语言包文件。
 */
function writeLocaleFile(filePath, translations, sourceContent) {
  const lines = sourceContent.split(/\r?\n/);
  const outputLines = [];
  for (const line of lines) {
    const match = line.match(/^(\s*)"(.+?)":\s*"(.*)"(,?)(\s*)$/);
    if (match) {
      const [, indent, key, , comma] = match;
      if (key in translations) {
        const val = translations[key]
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"')
          .replace(/\n/g, "\\n");
        outputLines.push(`${indent}"${key}": "${val}"${comma}`);
      } else {
        outputLines.push(line);
      }
    } else {
      outputLines.push(line);
    }
  }
  fs.writeFileSync(filePath, outputLines.join("\n"), "utf-8");
}

/**
 * Load existing translations for a given language code if the file exists.
 * 若目标语言包文件已存在，则加载其中已有的翻译内容。
 */
function loadExistingTranslations(langCode) {
  const filePath = path.join(LOCALES_DIR, `${langCode}.ts`);
  if (fs.existsSync(filePath)) {
    try {
      return parseLocaleFile(filePath);
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Call the OpenAI-compatible chat completions API with SSE streaming.
 * 以 SSE 流式方式调用 OpenAI 兼容的聊天补全接口。
 */
async function callOpenAIStream(messages, { onToken } = {}) {
  const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.3,
      stream: true,
      messages,
      thinking: { type: "disabled" },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`API error: ${res.status} ${body}`);
  }

  let fullContent = "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data: ")) continue;
      const data = trimmed.slice(6);
      if (data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          fullContent += delta;
          onToken?.(delta, fullContent);
        }
      } catch { }
    }
  }
  return fullContent;
}

/**
 * Call the OpenAI-compatible chat completions API without streaming (used for retries).
 * 以非流式方式调用 OpenAI 兼容的聊天补全接口（用于失败重试）。
 */
async function callOpenAI(messages) {
  const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.3,
      messages,
      thinking: { type: "disabled" },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`API error: ${res.status} ${body}`);
  }
  const data = await res.json();
  return data.choices[0].message.content;
}

/**
 * Build the system prompt instructing the model to translate UI strings into the target language.
 * 构建系统提示词，指导模型将界面文案翻译为指定目标语言。
 */
function buildSystemPrompt(targetLangName) {
  return `You are a professional translator for software UI localization.
Translate the following JSON key-value pairs from Chinese (Simplified) to ${targetLangName}.

CRITICAL RULES:
1. Preserve ALL HTML tags exactly as-is (e.g. <a href="...">, <b>, <u>, <br/>, <div>, <ul>, <li>, etc.)
2. Preserve ALL template variables exactly as-is (e.g. {{count}}, {{title}}, {{size}}, {{uid}}, {{version}}, {{scheme}})
3. Preserve ALL escape sequences (e.g. \\n, \\", &nbsp;, &amp;)
4. Preserve ALL CSS class names in HTML attributes
5. Preserve ALL URLs and links unchanged
6. Do NOT translate brand names like "Fast Note Sync", "Obsidian", "WebDAV", "MinIO", "Cloudflare", "Ngrok", "GitHub", "Telegram", "Golang", "Websocket", "Sqlite", "React", "PostgreSQL", "MySQL", "SQLite", "S3", "OSS", "R2", "Git", "Cron", "GC", "PDF", "FNS", "CNB"
7. Keep technical terms like "Endpoint", "Access Key", "Token", "WebSocket", "Host", "Port", "UID" etc. in their original form
8. For "zh-TW" target, convert Simplified Chinese to Traditional Chinese accurately
9. Return ONLY a valid JSON object with the same keys, no markdown fences, no explanation

Output a valid JSON object ONLY.`;
}

/**
 * Extract and parse a JSON object from raw LLM response text.
 * 从大模型原始响应文本中提取并解析 JSON 对象。
 */
function extractJSON(content) {
  let jsonStr = content.trim();
  // 1. Try matching a Markdown fenced JSON code block / 尝试匹配 Markdown 代码块
  const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    jsonStr = fenceMatch[1].trim();
  } else {
    // 2. Fallback to locating the outermost `{` and `}` / 退回查找第一个 `{` 和最后一个 `}`
    const firstBrace = jsonStr.indexOf("{");
    const lastBrace = jsonStr.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
    }
  }
  return JSON.parse(jsonStr);
}

/**
 * Translate a batch of `[key, value]` entries into the specified target language.
 * 将一批 `[key, value]` 条目翻译为指定的目标语言。
 */
async function translateBatch(entries, targetLangName) {
  if (entries.length === 0) return {};
  const jsonPayload = JSON.stringify(Object.fromEntries(entries), null, 2);
  const systemPrompt = buildSystemPrompt(targetLangName);
  const batchStart = Date.now();
  let charCount = 0;
  let hasStreamed = false;

  const content = await callOpenAIStream(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: jsonPayload },
    ],
    {
      onToken: (delta, full) => {
        hasStreamed = true;
        charCount += delta.length;
        const elapsed = formatDuration(Date.now() - batchStart);
        const keysReceived = (full.match(/"[^"]+"\s*:/g) || []).length;
        writeProgress(msg.streamingProgress(keysReceived, entries.length, charCount, elapsed));
      },
    }
  );

  // Move to a new line after inline progress updates before logging completion
  // 在原地进度条输出结束后先换行，再打印接收完成提示
  if (hasStreamed) process.stdout.write("\n");
  console.log(msg.streamReceived);

  try {
    return extractJSON(content);
  } catch (e) {
    console.error(msg.jsonParseRetry);
    const retryContent = await callOpenAI([
      { role: "system", content: systemPrompt },
      { role: "user", content: jsonPayload },
      { role: "user", content: "Your previous response was not valid JSON. Please return ONLY a valid JSON object." },
    ]);
    return extractJSON(retryContent);
  }
}

// ──────────────────────────── Main / 主流程 ────────────────────────────

/**
 * Main entry point: detect source changes, translate in atomic batches, and update locale files and dictionary.
 * 主入口函数：检测源语言变更、按批次原子翻译并更新目标语言包与同步字典。
 */
async function main() {
  console.log("═══════════════════════════════════════════════");
  console.log(msg.bannerTitle);
  console.log("═══════════════════════════════════════════════");
  console.log(msg.modelLabel(MODEL));
  console.log(msg.apiBaseLabel(OPENAI_BASE_URL));

  const sourceFile = path.join(LOCALES_DIR, `${SOURCE_LANG}.ts`);
  const sourceContent = fs.readFileSync(sourceFile, "utf-8");
  const sourceTranslations = parseLocaleFile(sourceFile);
  const sourceKeys = Object.keys(sourceTranslations);
  console.log(msg.sourceLabel(SOURCE_LANG, sourceKeys.length));

  let dict = forceAll ? {} : loadDict();
  console.log(msg.dictCached(Object.keys(dict).length));

  let targetLangs = Object.entries(TARGET_LANGS);
  if (langFilter) {
    const filter = langFilter.split(",").map((s) => s.trim());
    targetLangs = targetLangs.filter(([code]) => filter.includes(code));
  }

  const allMergedTranslations = {};
  for (const [langCode] of targetLangs) {
    allMergedTranslations[langCode] = loadExistingTranslations(langCode);
  }
  console.log(msg.targetLangs(targetLangs.map(l => l[1]).join(", ")));

  // Detect changed entries and split into batches / 检测变更条目并分批
  const changedSourceEntries = [];
  for (const [key, val] of Object.entries(sourceTranslations)) {
    if (forceAll || dict[key] !== md5(val)) {
      changedSourceEntries.push([key, val]);
    }
  }

  if (changedSourceEntries.length === 0) {
    console.log(msg.allSynced);
    process.exit(0);
  }

  console.log(msg.detectedChanges(changedSourceEntries.length, SOURCE_LANG));

  const batches = [];
  for (let i = 0; i < changedSourceEntries.length; i += BATCH_SIZE) {
    batches.push(changedSourceEntries.slice(i, i + BATCH_SIZE));
  }

  const globalStart = Date.now();
  let totalApiCalls = 0;
  let totalKeysTranslated = 0;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx];
    const progress = renderProgressBar(bIdx, batches.length, 20);
    console.log(msg.batchHeader(bIdx + 1, batches.length, progress));
    console.log("─".repeat(50));

    const batchStart = Date.now();
    let batchSuccessCount = 0;

    for (let lIdx = 0; lIdx < targetLangs.length; lIdx++) {
      const [langCode, langName] = targetLangs[lIdx];
      console.log(`  🌐 ${langName} (${lIdx + 1}/${targetLangs.length})`);
      try {
        const result = await translateBatch(batch, langName);
        totalApiCalls++;
        for (const [key] of batch) {
          if (result[key]) allMergedTranslations[langCode][key] = result[key];
          else if (!(key in allMergedTranslations[langCode])) allMergedTranslations[langCode][key] = sourceTranslations[key];
        }
        writeLocaleFile(path.join(LOCALES_DIR, `${langCode}.ts`), allMergedTranslations[langCode], sourceContent);
        batchSuccessCount++;
      } catch (err) {
        console.error(msg.langFailed(langName, err.message));
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    // Update dictionary only when all target languages succeed for this batch
    // 仅当该批次在所有目标语言中均成功时才更新字典
    if (batchSuccessCount === targetLangs.length) {
      for (const [key, val] of batch) dict[key] = md5(val);
      saveDict(dict);
      totalKeysTranslated += batch.length;
      console.log(msg.batchDone(formatDuration(Date.now() - batchStart)));
    } else {
      console.warn(msg.batchPartialFailed(batchSuccessCount, targetLangs.length));
    }
  }

  console.log("\n═══════════════════════════════════════════════");
  console.log(msg.summaryDone(formatDuration(Date.now() - globalStart), totalApiCalls, totalKeysTranslated));
  console.log("═══════════════════════════════════════════════\n");
}

main().catch((err) => {
  console.error(msg.fatalError, err);
  process.exit(1);
});
