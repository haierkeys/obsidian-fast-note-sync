import {test} from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

function fixture() {
    const timers = new Map();
    const exports = {};
    const source = fs.readFileSync("src/lib/ui/status_bar_manager.ts","utf8");
    const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
    vm.runInNewContext(outputText, {exports,require: () => ({
        setIcon: (el,id) => el.icon=id,
        $: key=>key,
    }),window:{
        setTimeout(cb,ms){timers.set(cb,ms);return cb},
        clearTimeout(id){timers.delete(id)}
    }});
    function el(cls=""){
        const attrs=new Map(), classes=new Set(typeof cls==="string"?cls.split(/\s+/).filter(Boolean):[]);
        return {dataset:{},textContent:"",createSpan:el,createDiv:el,addEventListener(){},empty(){this.textContent=""},remove(){},
            setText(v){this.textContent=String(v??"")},setCssProps(){},
            addClass:key=>classes.add(key),removeClass:key=>classes.delete(key),hasClass:key=>classes.has(key),
            toggleClass:(key,on)=>on?classes.add(key):classes.delete(key),
            setAttribute:(k,v)=>attrs.set(k,v),getAttribute:k=>attrs.get(k),hasAttribute:k=>attrs.has(k),removeAttribute:k=>attrs.delete(k)};
    }
    const item = el(), visuals = [], conflictedPaths = new Set();
    const bar = new exports.StatusBarManager({
        addStatusBarItem: () => item,
        syncState: {conflictedPaths},
        menuManager: {paintMobileStatus: (...args) => visuals.push(args)},
    });
    bar.init();
    return {bar, timers, conflictedPaths, last: () => visuals.at(-1)};
}

test("connected idle, progress and five-second success preserve the conflict badge", () => {
    const {bar, timers, conflictedPaths, last} = fixture();
    assert.equal(bar.connectionIcon.icon, "wifi-off");
    bar.setConnected(true);
    conflictedPaths.add("test.md");
    bar.render(41, "sync", "upload");
    assert.deepEqual(last(), ["ring", "sync", 41]);
    bar.update("ui.status.completed");
    assert.equal(last()[0], "circle-check");
    const [[reset, delay]] = timers;
    assert.equal(delay, 5000);
    reset();
    assert.equal(last()[0], "wifi-sync");
    assert.equal(bar.connectionIcon.icon, "wifi-sync");
    assert.equal(bar.statusBarFailedBadge.hasClass("fns-hidden"), false);
});

test("new progress, disconnection and unload cancel stale resets", () => {
    const {bar, timers, last} = fixture();
    bar.setConnected(true);
    bar.render(100, "", "idle");
    bar.update("sync", 1, 10);
    assert.equal(timers.size, 0);
    assert.deepEqual(last(), ["ring", "sync", 10]);
    bar.showCompleted();
    bar.setConnected(false);
    bar.render(90, "", "download");
    assert.equal(timers.size, 0);
    assert.equal(last()[0], "wifi-off");
    bar.setConnected(true);
    bar.showCompleted();
    bar.unload();
    assert.equal(timers.size, 0);
});

test("a watchdog warning or partial failure supersedes forced completion", () => {
    const {bar, timers, last} = fixture();
    bar.setConnected(true);
    bar.showCompleted();
    bar.update("ui.status.stalled_restarting");
    assert.equal(last()[0], "triangle-alert");
    bar.update("Sync completed, 2 items failed");
    assert.equal(last()[0], "circle-alert");
    assert.ok(!bar.statusBarCounts.hasClass("fns-hidden"));
    assert.equal(bar.statusBarFailedCount.textContent, "2");
    assert.ok(bar.statusBarWarnCountBadge.hasClass("fns-hidden"));
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));
    assert.deepEqual([...timers.values()], [10000]);

    // Both failure and warning counts shown simultaneously
    bar.update("2 failed · 3 warnings", undefined, undefined, { failed: 2, warned: 3 });
    assert.equal(bar.statusBarFailedCount.textContent, "2");
    assert.equal(bar.statusBarWarnCount.textContent, "3");
    assert.ok(!bar.statusBarFailedCountBadge.hasClass("fns-hidden"));
    assert.ok(!bar.statusBarWarnCountBadge.hasClass("fns-hidden"));
    assert.ok(bar.statusBarPct.hasClass("fns-hidden"));
});

test("mobile menu-bar header renders SVG progress ring via addIcon on Obsidian >= 1.16 and CSS ring on < 1.16", () => {
    for (const api116 of [false, true]) {
        const source = fs.readFileSync("src/lib/ui/menu_manager.ts", "utf8");
        const exports = {};
        const registered = new Map();
        const makeEl = (cls = "") => {
            const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
            const node = {
                dataset: {}, children: [], icon: null, pct: null,
                addClass(name) { classes.add(name); },
                hasClass(name) { return classes.has(name); },
                toggleClass(name, on) { if (on) classes.add(name); else classes.delete(name); },
                empty() { this.children = []; this.icon = null; },
                createSpan(name) { const c = makeEl(name); this.children.push(c); return c; },
                createDiv(name) { const c = makeEl(name); this.children.push(c); return c; },
                querySelector(sel) { return this.children.find(c => c.hasClass(sel.replace(/^\./, ""))) ?? null; },
                setCssProps(props) { this.pct = props["--fns-progress"]; },
                setAttribute() {}, removeAttribute() {},
            };
            return node;
        };
        const headerBtn = makeEl("fns-status-action fns-ribbon-container");
        vm.runInNewContext(ts.transpileModule(source, {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText, {
            exports,
            activeDocument: { querySelectorAll: sel => sel === ".fns-status-action" ? [headerBtn] : [] },
            require: () => ({
                Platform: { isMobile: true },
                requireApiVersion: v => api116 && v === "1.16.0",
                addIcon: (id, svg) => registered.set(id, svg),
                setIcon: (el, id) => { el.icon = id; el.children.push("svg:" + id); },
                $: k => k,
            }),
        });
        const menu = Object.create(exports.MenuManager.prototype);
        menu.plugin = { settings: { mobileStatusDotPosition: "menu-bar", showUpgradeBadge: false }, versionManager: { hasNewVersion: () => false } };
        menu.mobileStatusDot = null;
        menu.paintMobileStatus("ring", "Syncing 25%", 25);
        if (api116) {
            assert.equal(headerBtn.icon, "fns-sync-ring-25");
            assert.equal(headerBtn.children[0], "svg:fns-sync-ring-25");
            assert.ok(registered.has("fns-sync-ring-25"));
        } else {
            assert.equal(headerBtn.icon, null);
            assert.ok(headerBtn.children.some(c => typeof c === "object" && c.hasClass("fns-header-progress-ring")));
        }
    }
});
