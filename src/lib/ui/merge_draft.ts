type Side = "local" | "remote";
type Line = { text: string; raw: string };
type Edit = { start: number; end: number; lines: Line[] };

export interface MergeChange {
    localLine: number;
    remoteLine: number;
    local: string;
    remote: string;
    merged: string;
    localChanged: boolean;
    remoteChanged: boolean;
    review: boolean;
}

export function isSelectableChangeSide(change: MergeChange, side: Side): boolean {
    if (!change.remoteChanged) return false;
    if (side === "remote") return true;
    return change.localChanged && change.merged !== change.remote;
}

export interface MergePlan {
    changes: MergeChange[];
    render(picks?: Map<number, Set<Side>>): { content: string; reviewCount: number };
}

function split(text: string): Line[] {
    return (text.match(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/g) ?? [])
        .map(raw => ({ raw, text: raw.replace(/(?:\r\n?|\n)$/, "") }));
}

const rawText = (lines: Line[]) => lines.map(line => line.raw).join("");
const sameText = (a: Line[], b: Line[]) => a.length === b.length && a.every((line, i) => line.text === b[i].text);

// The UI limits each input to 1000 lines. Align text independently of CRLF / final newline.
// 限定短笔记使用。先对齐行内容，单独处理行尾差异。
function edits(a: Line[], b: Line[]): Edit[] {
    const lengths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; --i) {
        for (let j = b.length - 1; j >= 0; --j) {
            lengths[i][j] = a[i].text === b[j].text ? 1 + lengths[i + 1][j + 1]
                : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
    }
    const result: Edit[] = [];
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i].text === b[j].text) {
            if (a[i].raw !== b[j].raw) result.push({ start: i, end: i + 1, lines: [b[j]] });
            i++;
            j++;
            continue;
        }
        const start = i, from = j;
        while (i < a.length || j < b.length) {
            if (i < a.length && j < b.length && a[i].text === b[j].text) break;
            if (j === b.length || (i < a.length && lengths[i + 1][j] >= lengths[i][j + 1])) i++;
            else j++;
        }
        result.push({ start, end: i, lines: b.slice(from, j) });
    }
    return result;
}

// Keep the greater multiplicity of repeated lines, including intentional blank lines.
// 两端同文仅保留一份，同时保留单侧有意重复的行。
function deduplicateGaps(a: Line[], gaps: Edit[]) {
    const counts = new Map<string, number>();
    for (const gap of gaps) {
        for (const { text } of a.slice(gap.start, gap.end)) counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return (line: Line) => {
        const n = counts.get(line.text) ?? 0;
        if (n) counts.set(line.text, n - 1);
        return !n;
    };
}

function union(a: Line[], b: Line[]): Line[] {
    const gaps = edits(a, b);
    const keep = deduplicateGaps(a, gaps);
    const result: Line[] = [];
    let offset = 0;
    for (const gap of gaps) {
        result.push(...a.slice(offset, gap.end));
        result.push(...gap.lines.filter(keep));
        offset = gap.end;
    }
    result.push(...a.slice(offset));
    return result;
}

// LCS may group a shared insertion with an adjacent replacement on just one side.
// 对齐双方同位置的新增内容，避免它在另一侧被归入相邻替换块而重复插入。
function alignInsertions(changes: Edit[], other: Edit[]): Edit[] {
    const insertions = new Map(other.filter(e => e.start === e.end).map(e => [e.start, e.lines]));
    const result: Edit[] = [];
    for (const edit of changes) {
        const { start, end } = edit;
        if (start === end) {
            result.push(edit);
            continue;
        }
        let lines = edit.lines;
        const prefix = insertions.get(start), suffix = insertions.get(end);
        if (prefix && sameText(prefix, lines.slice(0, prefix.length))) {
            result.push({ start, end: start, lines: lines.slice(0, prefix.length) });
            lines = lines.slice(prefix.length);
        }
        if (suffix && sameText(suffix, lines.slice(-suffix.length))) {
            result.push({ start, end, lines: lines.slice(0, -suffix.length) });
            result.push({ start: end, end, lines: lines.slice(-suffix.length) });
        } else result.push({ start, end, lines });
    }
    return result;
}

function apply(base: Line[], start: number, end: number, changes: Edit[]) {
    const result: Line[] = [];
    let cursor = start;
    for (const change of changes) {
        result.push(...base.slice(cursor, change.start), ...change.lines);
        cursor = change.end;
    }
    return result.concat(base.slice(cursor, end));
}

export function planMerge(base: string, local: string, remote: string): MergePlan {
    const original = split(base), left = split(local), right = split(remote);
    const eol = local.match(/\r\n?|\n/)?.[0] ?? remote.match(/\r\n?|\n/)?.[0] ?? base.match(/\r\n?|\n/)?.[0] ?? "\n";
    const changes: MergeChange[] = [];
    const parts: (string | { index: number; merged: string })[] = [];
    let localLine = 1, remoteLine = 1;
    function emit(a: Line[], b: Line[], combined: Line[], localChanged: boolean, remoteChanged: boolean, review: boolean) {
        const l = rawText(a), r = rawText(b);
        if (l === r) parts.push(l);
        else {
            const index = changes.length;
            const merged = join(combined.map(line => line.raw));
            changes.push({ localLine, remoteLine, local: l, remote: r, merged, localChanged, remoteChanged, review });
            parts.push({ index, merged });
        }
        localLine += a.length;
        remoteLine += b.length;
    }
    function join(chunks: string[]) {
        let text = "";
        for (const chunk of chunks) {
            if (!chunk) continue;
            if (text && !text.endsWith("\n") && !text.endsWith("\r")) text += eol;
            text += chunk;
        }
        return text;
    }

    let cursor = 0;
    if (!base) {
        // Without a baseline, a missing line cannot prove deletion.
        // 无基线时不能推断删除，仅合并两端存在的内容。
        const gaps = edits(left, right);
        const keep = deduplicateGaps(left, gaps);
        for (const gap of gaps) {
            const common = left.slice(cursor, gap.start);
            emit(common, common, common, false, false, false);
            const a = left.slice(gap.start, gap.end), b = gap.lines;
            emit(a, b, [...a, ...b.filter(keep)], !!a.length, !!b.length, !!a.length && !!b.length && !sameText(a, b));
            cursor = gap.end;
        }
        parts.push(rawText(left.slice(cursor)));
    } else {
        const leftEdits = edits(original, left), rightEdits = edits(original, right);
        const all = [
            ...alignInsertions(leftEdits, rightEdits).map(edit => ({ ...edit, local: true })),
            ...alignInsertions(rightEdits, leftEdits).map(edit => ({ ...edit, local: false })),
        ].sort((a, b) => a.start - b.start || a.end - b.end);
        for (let i = 0; i < all.length;) {
            const { start } = all[i];
            const common = original.slice(cursor, start);
            emit(common, common, common, false, false, false);
            let end = start;
            const l: Edit[] = [], r: Edit[] = [];
            // Adjacent edits are independent. Insertions at the same point overlap.
            // 相邻修改独立，插到同一位置的新增内容归入同一块。
            do {
                const edit = all[i++];
                (edit.local ? l : r).push(edit);
                end = Math.max(end, edit.end);
            } while (i < all.length && (all[i].start < end ||
                (start === end && all[i].start === start && all[i].end === start)));
            const a = apply(original, start, end, l), b = apply(original, start, end, r);
            const before = original.slice(start, end);
            let merged: Line[], review = false;
            if (!l.length) merged = b;
            else if (!r.length || sameText(a, b)) merged = a;
            else if (sameText(a, before)) merged = b;
            else if (sameText(b, before)) merged = a;
            else {
                merged = union(l.flatMap(edit => edit.lines), r.flatMap(edit => edit.lines));
                review = true;
            }
            emit(a, b, merged, !!l.length, !!r.length, review);
            cursor = end;
        }
        parts.push(rawText(original.slice(cursor)));
    }

    return {
        changes,
        render(picks) {
            let reviewCount = 0;
            const chunks = parts.map(part => {
                if (typeof part === "string") return part;
                const change = changes[part.index];
                const choice = picks?.get(part.index);
                if (picks && !choice?.has("remote")) return change.local;
                if (picks && !choice?.has("local")) return change.remote;
                if (change.review) reviewCount++;
                return part.merged;
            });
            return { content: join(chunks), reviewCount };
        },
    };
}
