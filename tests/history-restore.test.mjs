import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function compile(name) {
    const source = readFileSync(new URL("../src/views/note-history/" + name, import.meta.url), "utf8");
    return ts.transpileModule(source, {
        fileName: name,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText;
}
const historyHelpers = {};
runInNewContext(compile("../../lib/ui/history_text.ts"), { exports: historyHelpers });
const outputText = compile("history-view.tsx");
const detailText = compile("history-detail.tsx");

const rows = [
    { path: "Daily.md", id: 381, version: 7, clientName: "Laptop", createdAt: "2026-12-21T10:00:00Z", content: "first" },
    { path: "Daily.md", id: 227, version: 3, clientName: "Phone", createdAt: "2026-12-20T12:00:00Z", content: "second" },
];

async function mount(details = rows) {
    const filePath = "Daily.md";
    const state = { restores: [], notices: [], lists: [], reads: [], closed: 0, success: true };
    const file = { path: filePath, stat: { mtime: 1250 } };
    const vault = {
        getFileByPath: () => file,
        read: async target => { state.reads.push(["vault", target.path]); return "current note"; },
    };
    const plugin = { getClientName: () => "This device", app: { vault }, settings: { api: "mock", vault: "test", apiToken: "mock" } };
    const service = {
        async getNoteHistoryList(path, page) {
            state.lists.push([path, page]);
            if (state.failNextList) {
                state.failNextList = false;
                throw new Error("transient network error");
            }
            return { list: rows, totalRows: rows.length };
        },
        async getNoteHistoryDetail(id) { return details.find(row => row.id === id); },
        async restoreNoteVersion(id) { state.restores.push(["note", id]); return state.success; },
    };
    // Props stay fixed. Preserve state and refs between manual renders and run mount effects once.
    const slots = [], effects = [];
    let cursor = 0, mounted = false;
    const react = {
        createElement: (tag, props, ...children) => ({ tag, ...props, children: children.flat() }),
        useState(initial) {
            const index = cursor++;
            if (!mounted) slots[index] = initial;
            return [slots[index], value => { slots[index] = value; }];
        },
        useRef: current => slots[cursor++] ??= { current },
        useMemo: factory => slots[cursor++] ??= factory(),
        useCallback: fn => fn,
        useEffect: effect => { if (!mounted) effects.push(effect); },
    };
    const modules = {
        react,
        "../../lib/ui/history_text": historyHelpers,
        "../../lib/api/http_api_service": { HttpApiService: class { constructor() { return service; } } },
        "../../i18n/lang": { $: key => key },
        "../../lib/utils/helpers": { showSyncNotice: key => state.notices.push(key), dumpError() {} },
        "./history-preview": {}, "./history-detail": {}, "./lucide-icon": {},
        "../conflict-resolve-modal": { ConflictResolveModal: {
            openHistory: (_, left, right, options) => { state.dialog = { left, right, ...options }; },
        } },
        "../confirm-modal": { ConfirmModal: class {
            constructor(_, title, message, confirm, _yes, _no, _warning, cancel) {
                this.open = () => {
                    state.prompt = {
                        title, message,
                        confirm: () => { state.prompt = null; confirm(); },
                        cancel: () => { state.prompt = null; cancel?.(); },
                    };
                };
            }
        } },
    };
    runInNewContext(detailText, {
        exports: modules["./history-detail"],
        require: name => modules[name],
        navigator: { clipboard: { writeText: async text => { state.copied = text; } } },
        window: { setTimeout() {} },
    });
    const exports = {};
    runInNewContext(outputText, { exports, AbortController, require: name => modules[name] });
    function renderTree() {
        cursor = 0;
        return exports.HistoryView({ plugin, filePath });
    }
    function buttons() {
        const tree = renderTree();
        function collect(node) {
            if (!node?.children) return [];
            if (node.tag === modules["./history-detail"].HistoryDetail) return collect(node.tag(node));
            if (node.tag === "input") return [node];
            return node.tag === "button" ? [node] : node.children.flatMap(collect);
        }
        return collect(tree);
    }
    const find = key => buttons().filter(button => button.children.includes("ui.history." + key));
    buttons();
    mounted = true;
    effects.forEach(effect => effect());
    await flush();
    find("compare")[0].onClick();
    assert.equal(find("compare")[0].disabled, true);
    return {
        state, plugin, filePath, find, renderTree,
        copyOriginal: async () => {
            find("view")[0].onClick();
            await flush();
            const toggles = buttons().filter(node => node.tag === "input");
            toggles[1].onChange({ target: { checked: true } });
            find("copy")[0].onClick();
            await flush();
            return state.copied;
        },
        compare: async current => {
            (current ? find("current")[0] : find("compare")[1]).onClick();
            await flush();
            assert.equal(state.dialog?.path, filePath);
            return state.dialog;
        },
        use: side => side.restore(() => { state.closed++; }),
    };
}

test("note comparison restores the selected second revision only after confirmation", async () => {
    const { compare, state, filePath, find, use } = await mount();
    const { left, right, local, remote } = await compare(false);
    assert.deepEqual([left, right, local.label, remote.label], ["first", "second", "v7", "v3"]);
    assert.deepEqual([local.clientName, remote.clientName], ["Laptop", "Phone"]);
    assert.deepEqual([local.mtime, remote.mtime], rows.map(row => Date.parse(row.createdAt)));
    assert.deepEqual(state.reads, []);
    use(remote);
    assert.match(state.prompt.title, /v3$/);
    assert.ok(state.prompt.message.includes(filePath));
    assert.ok(state.prompt.message.includes("ui.history.restore_confirm"));
    assert.deepEqual(state.restores, []);
    assert.equal(state.closed, 0);
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, [["note", 227]]);
    assert.equal(state.closed, 1);
    assert.deepEqual(state.notices, ["ui.history.restore_success"]);
    assert.deepEqual(state.lists, [[filePath, 1], [filePath, 1]]);
    assert.equal(find("current").length, 0);
});

test("note comparison with current keeps the revision available after cancel and failed restore", async () => {
    const { compare, state, filePath, find, use } = await mount();
    const { left, right, local, remote } = await compare(true);
    assert.deepEqual([left, local.label, right, remote.label],
        ["first", "v7", "current note", "ui.history.current"]);
    assert.equal(remote.mtime, 1250);
    assert.equal(remote.restore, undefined);
    assert.equal(remote.clientName, "This device");
    assert.deepEqual(state.reads, [["vault", filePath]]);
    use(local);
    assert.match(state.prompt.title, /v7$/);
    state.prompt.cancel();
    await flush();
    assert.deepEqual(state.restores, []);
    assert.equal(state.closed, 0);
    state.success = false;
    use(local);
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, [["note", 381]]);
    assert.equal(state.closed, 0);
    assert.equal(state.lists.length, 1);
    assert.equal(find("current").length, 1);
    assert.ok(!state.notices.includes("ui.history.restore_success"));
    state.success = true;
    use(local);
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, [["note", 381], ["note", 381]]);
    assert.equal(state.closed, 1);
});

test("a pending confirmation cannot restore a revision into another vault", async () => {
    const { compare, state, plugin, use } = await mount();
    use((await compare(false)).local);
    plugin.settings.vault = "different";
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, []);
    assert.equal(state.closed, 0);
});

const timeEdit = [
    { Type: 0, Text: "会议 " }, { Type: -1, Text: "9" },
    { Type: 1, Text: "8" }, { Type: 0, Text: " 点\r\n" },
];

test("note comparison previews the patch result, including an intentionally empty version", async () => {
    const { compare, copyOriginal } = await mount([
        { ...rows[0], content: "会议 9 点\r\n", diffs: timeEdit },
        { ...rows[1], content: "deleted", diffs: [{ Type: -1, Text: "deleted" }] },
    ]);
    const { left, right } = await compare(false);
    assert.equal(left, "会议 8 点\r\n");
    assert.equal(right, "");
    assert.equal((await compare(true)).left, left);
    assert.equal(await copyOriginal(), "会议 9 点\r\n");
});

test("empty and null diffs preserve snapshot text for unchanged notes", async () => {
    const { compare } = await mount([
        { ...rows[0], diffs: [] }, { ...rows[1], diffs: null },
    ]);
    const { left, right } = await compare(false);
    assert.deepEqual([left, right], ["first", "second"]);
});

test("a malformed note patch never offers an inaccurate restore preview", async () => {
    const { state, find } = await mount([{ ...rows[0], diffs: [{ Type: 2, Text: "?" }] }]);
    find("current")[0].onClick();
    await flush();
    assert.equal(state.dialog, undefined);
    assert.deepEqual(state.notices, ["ui.history.load_failed"]);
});

test("switching revisions uses the selected ID, protects read-only mode and rejects changed vaults", async () => {
    const { compare, state, plugin, use } = await mount();
    const { options, load } = await compare(true);
    assert.deepEqual(Array.from(options, option => option.id), ["current", 381, 227]);
    const selected = await load(227);
    assert.equal(selected.content, "second");
    use(selected.side);
    plugin.settings.readonlySyncEnabled = true;
    state.prompt.confirm();
    await flush();
    assert.deepEqual(state.restores, []);
    assert.equal((await load(381)).side.restore, undefined);
    plugin.settings.vault = "other";
    await assert.rejects(load(227));
    await assert.rejects(load("current"));
});

test("retrying a column sort after a transient fetch error reloads versions and clears the error", async () => {
    const { state, find, renderTree } = await mount();
    const hasErrorText = (node, text) => {
        if (typeof node === "string") return node.includes(text);
        return Array.isArray(node?.children) && node.children.some(child => hasErrorText(child, text));
    };
    const initialCalls = state.lists.length;
    state.failNextList = true;
    find("version")[0].onClick();
    await flush();
    assert.equal(state.lists.length, initialCalls + 1);
    assert.equal(hasErrorText(renderTree(), "ui.history.load_failed"), true);

    // Retrying a sort header after failure must trigger a reload and clear the error.
    find("version")[0].onClick();
    await flush();
    assert.equal(state.lists.length, initialCalls + 2);
    assert.equal(hasErrorText(renderTree(), "ui.history.load_failed"), false);

    // Once all versions are loaded, subsequent sort toggles sort locally without refetching.
    find("time")[0].onClick();
    await flush();
    assert.equal(state.lists.length, initialCalls + 2);
});
