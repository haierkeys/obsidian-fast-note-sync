import zhTW from "src/i18n/locales/zh-TW";
import zhCN from "src/i18n/locales/zh-CN";
import ru from "src/i18n/locales/ru";
/*
Disabled optional locale imports (group 1).
已禁用的可选语言包导入（第 1 组）。
import ptBR from "src/i18n/locales/pt-br";
import vi from "src/i18n/locales/vi";
import uk from "src/i18n/locales/uk";
import tr from "src/i18n/locales/tr";
import th from "src/i18n/locales/th";
import pt from "src/i18n/locales/pt";
import pl from "src/i18n/locales/pl";
*/
import ko from "src/i18n/locales/ko";
import ja from "src/i18n/locales/ja";
/*
Disabled optional locale imports (group 2).
已禁用的可选语言包导入（第 2 组）。
import it from "src/i18n/locales/it";
import id from "src/i18n/locales/id";
//import fa from "src/lang/locale/fa";
import fr from "src/i18n/locales/fr";
import es from "src/i18n/locales/es";
*/
import en from "src/i18n/locales/en";
/*
Disabled optional locale imports (group 3).
已禁用的可选语言包导入（第 3 组）。
import de from "src/i18n/locales/de";
import ar from "src/i18n/locales/ar";
*/
import { moment } from "obsidian";


/**
 * Locale dictionary type mapping translation keys to string values.
 * 假设每个 locale 文件均为键到字符串的映射，使用更严格的类型定义。
 */
export type LangMap = Record<string, string>;

export const localeMap: { [k: string]: Partial<typeof en> } = {
    // ar,
    // de,
    en,
    // es,
    // fa,
    // fr,
    // hu,
    // id,
    // it,
    ja,
    ko,
    // Disabled locale: ne.
    // 已禁用语言：ne。
    // pl,
    // pt,
    // "pt-br": ptBR,
    ru,
    // th,
    // tr,
    // uk,
    // vi,
    "zh-cn": zhCN,
    "zh-tw": zhTW,
};

// Use a string variable first to avoid computed property name resolution warnings.
// 先用字符串变量缓存，避免静态分析无法解析计算属性名。
const _moment = moment as unknown as { locale?: () => string };

/**
 * Returns the active Obsidian locale code, falling back to "en".
 * 获取当前 Obsidian 语言区域代码，默认回退到 "en"。
 * @returns Active locale code string / 当前语言区域代码字符串
 * @example
 * ```ts
 * const current = getLocale(); // e.g. "zh-cn" or "en"
 * ```
 */
export const getLocale = () => typeof _moment.locale === 'function' ? _moment.locale() : "en";
const locale = (localeMap as Record<string, Partial<typeof en>>)[getLocale()] as Partial<LangMap> | undefined;


/**
 * Safely reads a nested value from an object using dot or bracket path notation.
 * 使用点号或方括号路径安全地读取对象中的嵌套值。
 * @param root Source object to traverse / 要遍历的源对象
 * @param path Dot or bracket notation path / 点号或方括号表示的路径
 * @returns Resolved property value, or undefined if missing / 解析出的属性值，不存在则返回 undefined
 */
function getValueFromPath(root: Record<string, unknown>, path: string): unknown {
    const normalized = path
        .replace(/\[(?:'([^']*)'|"([^"]*)"|([^'\]"[\]]+))\]/g, (_m: string, g1: string | undefined, g2: string | undefined, g3: string | undefined) => {
            const key = g1 ?? g2 ?? g3;
            return "." + key;
        })
        .replace(/^\./, "");

    if (normalized === "") return undefined;

    const parts = normalized.split(".");
    let cur: unknown = root;
    for (const part of parts) {
        if (cur == null) return undefined;
        if (part === "") return undefined;
        if (typeof cur === "object") {
            cur = (cur as Record<string, unknown>)[part];
        } else {
            return undefined;
        }
    }
    return cur;
}


/**
 * Replaces `${path}` placeholders in a translation string with values from `params`.
 * 使用 `params` 中的值替换翻译文本中的 `${path}` 占位符。
 * @param str Translation template string / 翻译模板字符串
 * @param params Interpolation parameter map / 插值参数对象
 * @returns Interpolated string / 插值后的字符串
 */
function interpolate(str: string, params: Record<string, unknown>): string {
    if (!str || typeof str !== "string") return String(str ?? "");
    return str.replace(/\$\{([^}]+)\}/g, (_match: string, expression: string) => {
        const path = expression.trim();
        if (!/^[A-Za-z0-9_.[\]'"\s-]+$/.test(path)) {
            return "";
        }
        const val = getValueFromPath(params, path);
        if (val === undefined || val === null) return "";
        if (typeof val === "string") return val;
        if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
            return String(val);
        }
        try {
            return JSON.stringify(val);
        } catch {
            return "";
        }
    });
}


/**
 * Looks up a localized string by key and optionally interpolates template variables.
 * 根据键查找本地化文本，并可选地对模板变量执行插值替换。
 * @param str Translation key defined in the English locale map / 英文语言包中定义的翻译键
 * @param params Optional interpolation parameters / 可选的插值参数
 * @returns Localized and interpolated text, falling back to English or the key itself / 本地化并插值后的文本，缺失时回退到英文或键名本身
 * @example
 * ```ts
 * const label = $("setting.tab.general");
 * ```
 */
export function $(
    str: Extract<keyof typeof en, string>,
    params?: Record<string, unknown>
): string {
    // `str` is guaranteed to be a string key and safe for indexing.
    // str 的类型现在必为 string，安全用于索引。
    const key = str;
    const fallback = en[key];
    const result = (locale && (locale[key] as string)) ?? fallback ?? key;

    if (params) {
        return interpolate(result, params);
    }

    return result;
}


// Example locale entry and lookup call:
// 多语言词条与调用示例：
// CARD_TYPES_SUMMARY: "Total cards: ${totalCardsCount}",
// t("CARD_TYPES_SUMMARY", { totalCardsCount }),
/*
AI-assisted multi-language translation notes and language code reference table.
(Translate values from Simplified Chinese while keeping keys unchanged.)

通过AI 进行多语言翻译

我提供一段typescript的代码，键的部分保持简体中文,你帮我把值的部分翻译成英文。


键的部分保持简体中文,再帮我把值的部分翻译成繁体中文


键的部分保持简体中文,再帮我把值的部分翻译成阿拉伯语 ar
//键的部分保持简体中文,再帮我把值的部分翻译成白俄罗斯语 be
//键的部分保持简体中文,再帮我把值的部分翻译成加泰罗尼亚语 ca
//键的部分保持简体中文,再帮我把值的部分翻译成丹麦语 da
键的部分保持简体中文,再帮我把值的部分翻译成德语 de
键的部分保持简体中文,再帮我把值的部分翻译成西班牙语   es
键的部分保持简体中文,再帮我把值的部分翻译成法语   fr
//键的部分保持简体中文,再帮我把值的部分翻译成希伯来语 he
//键的部分保持简体中文,再帮我把值的部分翻译成匈牙利语 hu
键的部分保持简体中文,再帮我把值的部分翻译成印度尼西亚语 id
键的部分保持简体中文,再帮我把值的部分翻译成意大利语   it
键的部分保持简体中文,再帮我把值的部分翻译成日语   ja
键的部分保持简体中文,再帮我把值的部分翻译成韩语   ko
//键的部分保持简体中文,再帮我把值的部分翻译成马来语 ms
键的部分保持简体中文,再帮我把值的部分翻译成挪威语 nb
//键的部分保持简体中文,再帮我把值的部分翻译成尼泊尔语 ne
键的部分保持简体中文,再帮我把值的部分翻译成荷兰语 nl
键的部分保持简体中文,再帮我把值的部分翻译成波兰语   pl
键的部分保持简体中文,再帮我把值的部分翻译成葡萄牙语  pt-br
键的部分保持简体中文,再帮我把值的部分翻译成葡萄牙语 pt
键的部分保持简体中文,再帮我把值的部分翻译成罗马尼亚语 ro
键的部分保持简体中文,再帮我把值的部分翻译成俄语 ru
//键的部分保持简体中文,再帮我把值的部分翻译成阿尔巴尼亚语 sq
键的部分保持简体中文,再帮我把值的部分翻译成泰语 th
键的部分保持简体中文,再帮我把值的部分翻译成土耳其语 tr
键的部分保持简体中文,再帮我把值的部分翻译成乌克兰语 uk
键的部分保持简体中文,再帮我把值的部分翻译成越南语 vi

语言对照表
am አማርኛ
ar اَلْعَرَبِيَّةُ
be беларуская мова
ca català
cs čeština
da Dansk
de Deutsch
en English
en-GB English (GB)
es Español
fa فارسی
fr Français
he עברית
hu Magyar
id Bahasa Indonesia
it Italiano
ja 日本語
kh ខ្មែរ
ko 한국어
ms Bahasa Melayu
ne नेपाली
nl Nederlands
no Norsk
pl Polski
pt Português
pt-BR Português do Brasil
ro Română
ru Pусский
sq Shqip
th ไทย
tr Türkçe
uk Українська
vi Tiếng Việt
zh 简体中文
zh-TW 繁體中文

*/
const COMMIT_ACTION_ALIASES: Record<string, string> = {
    NoteCommit: "NoteModify",
    NoteCommitAck: "NoteModifyAck",
    NoteCommitDelete: "NoteDelete",
    NoteCommitDeleteAck: "NoteDeleteAck",
    NoteCommitRename: "NoteRename",
    NoteCommitRenameAck: "NoteRenameAck",
    FileCommit: "FileModify",
    FileCommitAck: "FileUploadAck",
    FileCommitDelete: "FileDelete",
    FileCommitDeleteAck: "FileDeleteAck",
    FileCommitRename: "FileRename",
    FileCommitRenameAck: "FileRenameAck",
    SettingCommit: "SettingModify",
    SettingCommitAck: "SettingModifyAck",
    SettingCommitDelete: "SettingDelete",
    SettingCommitDeleteAck: "SettingDeleteAck",
    FolderCommit: "FolderModify",
    FolderCommitAck: "FolderModifyAck",
    FolderCommitDelete: "FolderDelete",
    FolderCommitDeleteAck: "FolderDeleteAck",
    FolderCommitRename: "FolderRename",
    FolderCommitRenameAck: "FolderRenameAck",
};

export function logActionLabel(action: string, developer: boolean): string {
    const name = action.replace(/^ui\.log\.(?:action|technical)\./, "");
    const locale = (localeMap[getLocale()] || en) as Partial<LangMap>;
    if (developer) {
        const original = locale[`ui.log.technical.${name}`];
        if (original) return original;
    }
    const page = /^(?:Note|File|Folder|Setting)(SyncPageAck|SyncPage|SyncBatchAck)$/.exec(name);
    const aliased = COMMIT_ACTION_ALIASES[name];
    const key = `ui.log.action.${page?.[1] ?? (developer ? name : (aliased ?? name))}` as keyof typeof en;
    const title = locale[key] || en[key];
    if (title && title !== key) return title;
    const aliasedKey = aliased ? (`ui.log.action.${aliased}` as keyof typeof en) : null;
    const fallback = (aliasedKey && (locale[aliasedKey] || en[aliasedKey])) || $("ui.log.action.Other");
    return developer && /^[A-Za-z][A-Za-z0-9_]*$/.test(name) ? fallback + " · " + name : fallback;
}

// Keep structured conflict payloads and filenames untouched.
export function logMessageLabel(text: string): string {
    if (!text.includes("ui.")) return text;
    if (/^\s*[[{]/.test(text) && /[\]}]\s*$/.test(text)) {
        try { JSON.parse(text); return text; } catch { /* bracketed status prefix */ }
    }
    return text.replace(/(^|[\s:：·,，;；(（【[="'「])ui\.[\w-]+(?:\.[\w-]+)+(?=$|[\s,，:：;；!?。！？)）】\]"'·」]|\.(?:\s|$))/g,
        (match: string, prefix: string) => {
            const key = match.slice(prefix.length);
            if (/\.(?:md|json|canvas|css|js|txt|pdf|png|jpe?g|svg|webp|yaml|yml)$/i.test(key)) return match;
            return prefix + resolveLogKey(key);
        });
}

function resolveLogKey(key: string): string {
    if (key.startsWith("ui.log.action.") || key.startsWith("ui.log.technical.")) return logActionLabel(key, false);
    const code = /^ui\.log\.error_code\.(\d+)$/.exec(key)?.[1];
    const title = $(key as keyof typeof en, code ? { code } : undefined);
    if (title && title !== key && !title.includes("${")) return title;
    return code ? $("ui.log.error_code.unknown", { code }) : $("ui.log.action.MessageUnavailable");
}
