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
    function el(){
        const attrs=new Map(), classes=new Set();
        return {dataset:{},createSpan:el,createDiv:el,addEventListener(){},empty(){},remove(){},setText(){},setCssProps(){},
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
    assert.deepEqual([...timers.values()], [10000]);
});
