/**
 * 孤立附件检查（只读）
 * Orphan attachment check (read-only)
 *
 * 根据当前库内的文本内容保守地找出“未发现引用”的附件候选：
 * - 笔记：Wiki 链接、嵌入、Markdown 链接/图片、HTML 引用、frontmatter 与纯文本提及；
 * - 画布：`file` 节点与文本节点内的链接，解析失败时降级为纯文本核对并给出提示；
 * - 其他文本文件（.base、.json、.html 等）：同样按纯文本提及保守核对；
 * - 同名及无法精确解析的引用按“全部同名文件均已引用”处理，宁可漏报候选也不误报；
 * - 不删除、不移动、不修改任何文件，结果仅作为人工核对清单；
 * - 可选取消回调可在扫描过程中止后续文件读取（大库中关闭弹窗时由弹窗侧使用）。
 *
 * Conservative scan for attachments that appear unreferenced inside the vault.
 * Same-name / ambiguous targets are treated as referenced; unreadable or oversized
 * inputs surface warnings instead of silently shrinking the candidate list.
 * This module never deletes, moves or rewrites vault files.
 * An optional cancel callback can stop further file reads mid-scan (used by the
 * modal when it is closed during a large-vault scan).
 */

export interface OrphanVaultFile {
    path: string;
    size?: number;
    mtime?: number;
}

export interface OrphanCandidate {
    path: string;
    basename: string;
    size: number;
    mtime: number;
    sameNameCount: number;
}

export interface OrphanScanWarnings {
    /** 无法读取或读取抛错的引用文件数 / Reference sources that could not be read */
    unreadable: number;
    /** JSON 解析失败的画布数（仍按纯文本核对过）/ Canvas files that failed JSON parsing */
    invalidCanvas: number;
    /** 超过扫描上限而跳过的文件数 / Sources skipped for exceeding the size limit */
    oversized: number;
    /** 匹配到多个同名附件的链接目标数 / Link targets matching multiple same-name files */
    ambiguousReferences: number;
    /** 与其他附件同名的候选数量 / Candidates sharing a basename with other attachments */
    duplicateNameCandidates: number;
}

export interface OrphanScanResult {
    attachments: number;
    sources: number;
    referenced: number;
    candidates: OrphanCandidate[];
    warnings: OrphanScanWarnings;
}

export interface OrphanScanOptions {
    /** 单个文本引用文件的读取上限，默认 8 MiB */
    maxTextBytes?: number;
    /** 额外忽略的目录前缀（如自定义配置目录） */
    ignoredPrefixes?: readonly string[];
    /** 可选取消回调：在开始读取每个引用文件前检查，返回 true 时停止后续读取 */
    /** Optional cancel callback: checked before reading each reference source; stop further reads when it returns true */
    shouldCancel?: () => boolean;
}

const DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024;
const SYSTEM_JUNK_NAMES = new Set(["thumbs.db", "desktop.ini"]);

// 这些扩展名属于笔记/配置类文件，不作为附件候选。
const NON_ATTACHMENT_EXTENSIONS = new Set([".md", ".canvas", ".base"]);

// 常见二进制附件不按文本扫描；未知扩展名会尝试按文本保守核对。
const BINARY_ATTACHMENT_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".heic", ".heif", ".tif", ".tiff",
    ".psd", ".ai", ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus",
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".m4v", ".pdf",
    ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz",
    ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".epub", ".mobi",
    ".dmg", ".exe", ".msi", ".apk", ".ipa", ".bin", ".iso", ".pkg",
    ".ttf", ".otf", ".woff", ".woff2", ".eot",
]);

type SourceKind = "note" | "canvas" | "other";

interface SourceInfo {
    path: string;
    kind: SourceKind;
    size: number;
}

interface AttachmentInfo {
    id: number;
    path: string;
    pathKey: string;
    basename: string;
    basenameKey: string;
    stemKey: string;
    size: number;
    mtime: number;
}

interface LookupIndexes {
    byPath: Map<string, AttachmentInfo[]>;
    byBasename: Map<string, AttachmentInfo[]>;
    byStem: Map<string, AttachmentInfo[]>;
    bySuffix: Map<string, AttachmentInfo[]>;
}

interface AcNode {
    next: Map<string, number>;
    fail: number;
    out: { id: number; len: number }[];
}

interface RawMatcher {
    nodes: AcNode[];
    paths: string[];
}

function fold(value: string): string {
    return value.normalize("NFC").toLowerCase();
}

function toPosix(value: string): string {
    return value.replace(/\\/g, "/");
}

function normalizeVaultPath(input: string): string {
    const out: string[] = [];
    for (const part of toPosix(input).split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            if (out.length > 0) out.pop();
            continue;
        }
        out.push(part);
    }
    return out.join("/");
}

function basenameOf(path: string): string {
    const index = path.lastIndexOf("/");
    return index >= 0 ? path.slice(index + 1) : path;
}

function dirnameOf(path: string): string {
    const index = path.lastIndexOf("/");
    return index >= 0 ? path.slice(0, index) : "";
}

function extOf(name: string): string {
    const index = name.lastIndexOf(".");
    return index > 0 ? name.slice(index).toLowerCase() : "";
}

function stemOf(name: string): string {
    const index = name.lastIndexOf(".");
    return index > 0 ? name.slice(0, index) : name;
}

function isIgnoredPath(path: string, ignoredPrefixes: readonly string[]): boolean {
    if (!path) return true;
    for (const prefix of ignoredPrefixes) {
        if (!prefix) continue;
        if (path === prefix || path.startsWith(prefix + "/")) return true;
    }
    for (const part of path.split("/")) {
        if (!part) return true;
        if (part.startsWith(".")) return true;
        if (SYSTEM_JUNK_NAMES.has(part.toLowerCase())) return true;
    }
    return false;
}

function decodeTarget(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/** 清理单个链接目标；返回 null 表示外链/空目标等无需在库内解析的项 */
function cleanTarget(raw: string): string | null {
    let target = raw.trim();
    if (!target) return null;
    if (target.length >= 2) {
        const first = target[0];
        const last = target[target.length - 1];
        if ((first === "<" && last === ">") || (first === "\"" && last === "\"") || (first === "'" && last === "'")) {
            target = target.slice(1, -1).trim();
        }
    }
    if (!target) return null;

    if (/^obsidian:\/\//i.test(target)) {
        const match = /[?&](?:file|path)=([^&#]+)/i.exec(target);
        if (!match) return null;
        target = decodeTarget(match[1]);
    } else if (/^(?:https?|mailto|tel|data|javascript|blob|ftp|ftps|ssh):/i.test(target)) {
        // 外部链接不作为库内引用；纯文本提及仍由兜底匹配保守处理。
        return null;
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
        // file://、app://local/... 以及未知协议：保留路径部分，按后缀/文件名保守匹配。
        target = target.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
    }

    const hashIndex = target.indexOf("#");
    if (hashIndex >= 0) target = target.slice(0, hashIndex);
    const queryIndex = target.indexOf("?");
    if (queryIndex >= 0) target = target.slice(0, queryIndex);
    target = decodeTarget(target);
    target = toPosix(target).trim();
    return target || null;
}

function extractWikiTargets(text: string): string[] {
    const out: string[] = [];
    const re = /\[\[([^[\]\n]+)\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
        let inner = match[1];
        for (let i = 0; i < inner.length; i++) {
            if (inner[i] === "|" && (i === 0 || inner[i - 1] !== "\\")) {
                inner = inner.slice(0, i);
                break;
            }
        }
        inner = inner.replace(/\\\|/g, "|");
        const hash = inner.indexOf("#");
        if (hash >= 0) inner = inner.slice(0, hash);
        inner = inner.trim();
        if (inner) out.push(inner);
    }
    return out;
}

function extractMarkdownTargets(text: string): string[] {
    const out: string[] = [];
    const re = /!?\[[^\]\n]*\]\(/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
        let cursor = match.index + match[0].length;
        if (text[cursor] === "<") {
            const close = text.indexOf(">", cursor + 1);
            if (close < 0) continue;
            const target = text.slice(cursor + 1, close).trim();
            if (target) out.push(target);
            const paren = text.indexOf(")", close);
            if (paren >= 0) re.lastIndex = paren + 1;
            continue;
        }
        let depth = 1;
        let buf = "";
        while (cursor < text.length) {
            const ch = text[cursor];
            if (ch === "\\" && cursor + 1 < text.length) {
                buf += text[cursor + 1];
                cursor += 2;
                continue;
            }
            if (ch === "(") {
                depth++;
                buf += ch;
                cursor++;
                continue;
            }
            if (ch === ")") {
                depth--;
                if (depth === 0) {
                    cursor++;
                    break;
                }
                buf += ch;
                cursor++;
                continue;
            }
            if (ch === "\n") break;
            buf += ch;
            cursor++;
        }
        re.lastIndex = Math.max(re.lastIndex, cursor);
        let dest = buf.trim();
        const title = /^(.*?)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/.exec(dest);
        if (title) dest = title[1].trim();
        if (dest) out.push(dest);
    }
    return out;
}

const HTML_ATTR_RE = /\b(src|href|poster|data|srcset)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/gi;

function extractHtmlTargets(text: string): string[] {
    const out: string[] = [];
    for (const match of text.matchAll(HTML_ATTR_RE)) {
        const attr = match[1].toLowerCase();
        const value = match[2] ?? match[3];
        if (!value) continue;
        if (attr === "srcset") {
            for (const part of value.split(",")) {
                const url = part.trim().split(/\s+/)[0];
                if (url) out.push(url);
            }
        } else {
            out.push(value);
        }
    }
    return out;
}

function unquoteYaml(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
            return trimmed.slice(1, -1);
        }
    }
    return trimmed;
}

function extractFrontmatterTargets(text: string): string[] {
    const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) return [];
    const out: string[] = [];
    for (const rawLine of match[1].split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        let value: string;
        const list = /^-\s+(.*)$/.exec(line);
        if (list) {
            value = list[1];
        } else {
            const kv = /^[^:#][^:]*:\s*(.*)$/.exec(line);
            if (!kv) continue;
            value = kv[1];
        }
        value = value.trim();
        if (!value) continue;
        if (value.startsWith("[") && value.endsWith("]")) {
            for (const part of value.slice(1, -1).split(",")) {
                const item = unquoteYaml(part);
                if (item) out.push(item);
            }
        } else {
            out.push(unquoteYaml(value));
        }
    }
    return out;
}

function extractCanvasTargets(text: string): { targets: string[]; valid: boolean } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return {
            targets: [...extractWikiTargets(text), ...extractMarkdownTargets(text), ...extractHtmlTargets(text)],
            valid: false,
        };
    }
    const targets: string[] = [];
    const visit = (node: unknown, key?: string): void => {
        if (typeof node === "string") {
            if (key === "file") {
                targets.push(node);
            } else {
                targets.push(...extractWikiTargets(node), ...extractMarkdownTargets(node), ...extractHtmlTargets(node));
            }
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) visit(item);
            return;
        }
        if (node && typeof node === "object") {
            for (const [childKey, value] of Object.entries(node as Record<string, unknown>)) {
                visit(value, childKey);
            }
        }
    };
    visit(parsed);
    return { targets, valid: true };
}

function addToIndex(map: Map<string, AttachmentInfo[]>, key: string, info: AttachmentInfo): void {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(info);
    else map.set(key, [info]);
}

function buildIndexes(attachments: readonly AttachmentInfo[]): LookupIndexes {
    const indexes: LookupIndexes = {
        byPath: new Map(),
        byBasename: new Map(),
        byStem: new Map(),
        bySuffix: new Map(),
    };
    for (const info of attachments) {
        addToIndex(indexes.byPath, info.pathKey, info);
        addToIndex(indexes.byBasename, info.basenameKey, info);
        addToIndex(indexes.byStem, info.stemKey, info);
        const segments = info.path.split("/");
        for (let i = 0; i < segments.length; i++) {
            addToIndex(indexes.bySuffix, fold(segments.slice(i).join("/")), info);
        }
    }
    return indexes;
}

function resolveAttachmentMatches(raw: string, sourcePath: string, indexes: LookupIndexes): AttachmentInfo[] {
    const target = cleanTarget(raw);
    if (!target) return [];
    const matches = new Map<number, AttachmentInfo>();
    const add = (list: AttachmentInfo[] | undefined): void => {
        if (!list) return;
        for (const info of list) matches.set(info.id, info);
    };

    const directKey = fold(normalizeVaultPath(target));
    const dir = dirnameOf(sourcePath);
    const relativeKey = fold(normalizeVaultPath(dir ? `${dir}/${target}` : target));
    if (!directKey && !relativeKey) return [];

    add(indexes.byPath.get(relativeKey));
    add(indexes.byPath.get(directKey));
    add(indexes.bySuffix.get(directKey));
    if (relativeKey !== directKey) add(indexes.bySuffix.get(relativeKey));

    const base = basenameOf(toPosix(target));
    const baseKey = fold(base);
    // 同名目标一律保守视为全部已引用；无扩展名的 [[name]] 也会匹配 name.* 的文件名主干。
    add(indexes.byBasename.get(baseKey));
    add(indexes.byStem.get(baseKey));
    return [...matches.values()];
}

function buildRawMatcher(attachments: readonly AttachmentInfo[]): RawMatcher {
    const nodes: AcNode[] = [{ next: new Map(), fail: 0, out: [] }];
    const addPattern = (pattern: string, id: number): void => {
        if (!pattern) return;
        let state = 0;
        for (let i = 0; i < pattern.length; i++) {
            const ch = pattern[i];
            let next = nodes[state].next.get(ch);
            if (next === undefined) {
                next = nodes.length;
                nodes[state].next.set(ch, next);
                nodes.push({ next: new Map(), fail: 0, out: [] });
            }
            state = next;
        }
        if (!nodes[state].out.some(item => item.id === id && item.len === pattern.length)) {
            nodes[state].out.push({ id, len: pattern.length });
        }
    };
    for (const info of attachments) {
        const variants = new Set<string>([fold(info.basename), fold(encodeURIComponent(info.basename))]);
        for (const variant of variants) addPattern(variant, info.id);
    }
    const queue: number[] = [];
    for (const child of nodes[0].next.values()) {
        nodes[child].fail = 0;
        queue.push(child);
    }
    for (let qi = 0; qi < queue.length; qi++) {
        const current = queue[qi];
        for (const [ch, child] of nodes[current].next) {
            let fail = nodes[current].fail;
            while (fail !== 0 && !nodes[fail].next.has(ch)) fail = nodes[fail].fail;
            const candidate = nodes[fail].next.get(ch);
            nodes[child].fail = candidate !== undefined && candidate !== child ? candidate : 0;
            const inherited = nodes[nodes[child].fail].out;
            if (inherited.length > 0) nodes[child].out.push(...inherited);
            queue.push(child);
        }
    }
    return { nodes, paths: attachments.map(info => info.path) };
}

function hasTokenBoundary(text: string, start: number, end: number): boolean {
    if (start > 0 && /[a-z0-9_.%-]/.test(text[start - 1])) return false;
    if (end < text.length) {
        const after = text[end];
        if (/[a-z0-9_%-]/.test(after)) return false;
        if (after === "." && end + 1 < text.length && /[a-z0-9_-]/.test(text[end + 1])) return false;
    }
    return true;
}

function markRawReferences(text: string, matcher: RawMatcher, sourcePath: string, referenced: Set<number>): void {
    if (!text || matcher.nodes.length <= 1) return;
    const normalized = fold(text);
    let state = 0;
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i];
        let next = matcher.nodes[state].next.get(ch);
        while (state !== 0 && next === undefined) {
            state = matcher.nodes[state].fail;
            next = matcher.nodes[state].next.get(ch);
        }
        if (next !== undefined) state = next;
        else state = 0;
        const outputs = matcher.nodes[state].out;
        if (outputs.length === 0) continue;
        for (const output of outputs) {
            const start = i - output.len + 1;
            if (start < 0) continue;
            if (matcher.paths[output.id] === sourcePath) continue;
            if (!hasTokenBoundary(normalized, start, i + 1)) continue;
            referenced.add(output.id);
        }
    }
}

/**
 * 扫描库内文件，返回未发现引用的附件候选。
 * 该函数为纯逻辑（不直接依赖 Obsidian），便于定向测试。
 */
export async function scanOrphanAttachments(
    files: readonly OrphanVaultFile[],
    readText: (path: string) => Promise<string | null | undefined>,
    options: OrphanScanOptions = {}
): Promise<OrphanScanResult> {
    const maxTextBytes = options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const ignoredPrefixes = (options.ignoredPrefixes ?? []).map(normalizeVaultPath).filter(Boolean);
    const seen = new Set<string>();
    const attachments: AttachmentInfo[] = [];
    const sources: SourceInfo[] = [];

    for (const file of files) {
        const normalized = normalizeVaultPath(file.path ?? "");
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        if (isIgnoredPath(normalized, ignoredPrefixes)) continue;

        const basename = basenameOf(normalized);
        const ext = extOf(basename);
        const size = typeof file.size === "number" && Number.isFinite(file.size) && file.size > 0 ? file.size : 0;
        const mtime = typeof file.mtime === "number" && Number.isFinite(file.mtime) ? file.mtime : 0;

        if (NON_ATTACHMENT_EXTENSIONS.has(ext)) {
            const kind: SourceKind = ext === ".md" ? "note" : ext === ".canvas" ? "canvas" : "other";
            sources.push({ path: normalized, kind, size });
            continue;
        }

        attachments.push({
            id: attachments.length,
            path: normalized,
            pathKey: fold(normalized),
            basename,
            basenameKey: fold(basename),
            stemKey: fold(stemOf(basename)),
            size,
            mtime,
        });
        if (!BINARY_ATTACHMENT_EXTENSIONS.has(ext)) {
            sources.push({ path: normalized, kind: "other", size });
        }
    }

    const indexes = buildIndexes(attachments);
    const matcher = buildRawMatcher(attachments);
    const referenced = new Set<number>();
    const warnings: OrphanScanWarnings = {
        unreadable: 0,
        invalidCanvas: 0,
        oversized: 0,
        ambiguousReferences: 0,
        duplicateNameCandidates: 0,
    };
    let scannedSources = 0;

    for (const source of sources) {
        if (options.shouldCancel?.()) break;
        if (source.size > maxTextBytes) {
            warnings.oversized++;
            continue;
        }
        let text: string | null | undefined;
        try {
            text = await readText(source.path);
        } catch {
            warnings.unreadable++;
            continue;
        }
        if (typeof text !== "string") {
            warnings.unreadable++;
            continue;
        }
        scannedSources++;

        const applyTargets = (targets: readonly string[]): void => {
            for (const raw of targets) {
                const matched = resolveAttachmentMatches(raw, source.path, indexes);
                if (matched.length === 0) continue;
                if (matched.length > 1) warnings.ambiguousReferences++;
                for (const info of matched) {
                    if (info.path !== source.path) referenced.add(info.id);
                }
            }
        };

        if (source.kind === "canvas") {
            const canvas = extractCanvasTargets(text);
            if (!canvas.valid) warnings.invalidCanvas++;
            applyTargets(canvas.targets);
        } else if (source.kind === "note") {
            applyTargets([
                ...extractFrontmatterTargets(text),
                ...extractWikiTargets(text),
                ...extractMarkdownTargets(text),
                ...extractHtmlTargets(text),
            ]);
        } else {
            // .base / .json / .html 等未知文本格式：能识别的链接照常解析，其余靠纯文本兜底。
            applyTargets([
                ...extractWikiTargets(text),
                ...extractMarkdownTargets(text),
                ...extractHtmlTargets(text),
            ]);
        }
        // 兜底：任何位置出现附件名（含代码块、YAML、未知语法）都保守视为已引用。
        markRawReferences(text, matcher, source.path, referenced);
    }

    const basenameCounts = new Map<string, number>();
    for (const info of attachments) {
        basenameCounts.set(info.basenameKey, (basenameCounts.get(info.basenameKey) ?? 0) + 1);
    }
    const candidates: OrphanCandidate[] = [];
    for (const info of attachments) {
        if (referenced.has(info.id)) continue;
        const sameNameCount = basenameCounts.get(info.basenameKey) ?? 1;
        if (sameNameCount > 1) warnings.duplicateNameCandidates++;
        candidates.push({
            path: info.path,
            basename: info.basename,
            size: info.size,
            mtime: info.mtime,
            sameNameCount,
        });
    }
    candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    return {
        attachments: attachments.length,
        sources: scannedSources,
        referenced: referenced.size,
        candidates,
        warnings,
    };
}

/** 生成供人工处理的纯文本路径清单（排序、去重、一行一个路径） */
export function formatOrphanAttachmentList(candidates: readonly (OrphanCandidate | string)[]): string {
    const paths = candidates.map(item => (typeof item === "string" ? item : item.path)).filter(Boolean);
    return [...new Set(paths)].sort().join("\n");
}
