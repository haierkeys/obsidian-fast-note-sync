import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as logRows from "../src/lib/ui/log_rows.ts";

const source = readFileSync(new URL("../src/views/sync-log-view.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
    fileName: "sync-log-view.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
});

function mount(logs, initialFilter = null) {
    const slots = [];
    let cursor = 0;
    const layout = [];
    const react = {
        createContext: () => ({ Provider: "provider" }),
        createElement: (tag, props, ...children) => ({ tag, ...props, children: children.flat() }),
        useRef: current => slots[cursor++] ??= { current },
        useState: initial => {
            const i = cursor++;
            if (!(i in slots)) slots[i] = i === 0 ? logs : typeof initial === "function" ? initial() : initial;
            return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
        },
        useMemo: fn => fn(),
        useCallback: fn => fn,
        useEffect() {},
        useLayoutEffect(fn, deps) {
            const i = cursor++;
            if (!deps || !slots[i] || deps.some((value, n) => slots[i][n] !== value)) layout.push(fn);
            slots[i] = deps;
        },
    };
    const modules = {
        react,
        obsidian: { ItemView: class {}, Platform: {}, moment: () => ({ format: () => "00:00" }) },
        "../lib/ui/log_rows": logRows,
        "../lib/sync/sync_log_manager": { SyncLogManager: {
            getInstance: () => ({ canRecover: () => false, consumePendingLogFilterRequest: () => initialFilter }),
        } },
        "../i18n/lang": { $: key => key, logActionLabel: action => action, logMessageLabel: label => label },
    };
    const plugin = {
        websocket: { isConnected: () => false }, versionManager: { hasNewVersion: () => false },
        getClientName: () => "", settings: { vault: "test" }, app: { workspace: {} },
    };
    const exports = {};
    runInNewContext(outputText, { exports, require: name => modules[name] ?? {} });
    const list = { scrollTop: 0 };
    return () => {
        cursor = 0;
        const nodes = [];
        function walk(node) {
            if (!node?.children) return;
            if (node.tag?.name === "SyncSummaryCard") return walk(node.tag(node));
            if (node.className === "fns-sync-log-list") node.ref.current = list;
            nodes.push(node);
            node.children.forEach(walk);
        }
        walk(exports.SyncLogComponent({ plugin }));
        layout.splice(0).forEach(fn => fn());
        return {
            nodes, list,
            back: nodes.find(node => node["aria-label"] === "ui.log.rule_back"),
            chips: nodes.filter(node => node.className?.includes("fns-log-filter-return-chip ")),
        };
    };
}

const note = { category: "note", id: "note", path: "Test.md", action: "NoteSyncModify", type: "receive", status: "success", timestamp: 3 };
const summary = { category: "summary", id: "summary", action: "SyncSummary", status: "success", timestamp: 4,
    message: JSON.stringify({ hasChanges: true, note: { modify: 1 } }) };

test("summary drill-down shows icon chips and restores the previous scroll position", () => {
    const render = mount([summary, note, { ...note, category: "attachment", id: "other" }]);
    const start = render();
    assert.equal(start.back, undefined);
    start.list.scrollTop = 152;
    start.nodes.find(node => node.className?.includes("badge-modify")).onClick();
    const { nodes, list, back, chips } = render();
    assert.equal(list.scrollTop, 0);
    assert.equal(nodes.find(node => node.className === "fns-log-filter-return-indicator").children[0].icon, "filter");
    assert.deepEqual(chips.map(chip => chip.children[0].icon), ["notebook-text", "cloud-download"]);
    assert.deepEqual(nodes.filter(node => node["data-log-id"]).map(node => node["data-log-id"]), ["note"]);
    back.onClick();
    assert.equal(render().back, undefined);
    assert.equal(list.scrollTop, 152);
});

test("a pending failed-only jump respects category and can return to all logs", () => {
    const render = mount([note, { ...note, status: "error", id: "failure" },
        { ...note, status: "error", category: "config", id: "other" }], { category: "note", onlyFailed: true });
    const { nodes, back, chips } = render();
    assert.deepEqual(chips.map(chip => chip.children[0].icon), ["notebook-text", "circle-x"]);
    assert.deepEqual(nodes.filter(node => node["data-log-id"]).map(node => node["data-log-id"]), ["failure"]);
    back.onClick();
    assert.equal(render().nodes.filter(node => node["data-log-id"]).length, 3);
});

test("issue-only summaries show compact category buttons and omit zero counts", () => {
    const render = mount([{...summary,status:"error",message:JSON.stringify({
        hasChanges:false, failed:1, errors:{config:1}, warnings:{attachment:1}, warned:1,
    })}]);
    const badges = render().nodes.filter(n => n.className?.startsWith("fns-summary-badge "));
    assert.deepEqual(badges.map(b => b.className), ["fns-summary-badge badge-warning", "fns-summary-badge badge-error"]);
    badges[1].onClick();
    assert.ok(render().back);
});
