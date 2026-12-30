import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import ts from "typescript";
import { zipSync, unzipSync } from "fflate";

const url = "https://github.com/owner/repository/releases/download/1.0.0/plugin.zip";
const noop = () => {};
const encode = text => new TextEncoder().encode(text);
const files = { "manifest.json": encode('{"id":"test","version":"2.0.0"}'), "main.js": encode("export {};") };

function fixture({ get, nativeFetch, requestUrl } = {}) {
    const writes = [], reloads = [];
    const mocks = {
        obsidian: { requestUrl, Platform: { isDesktopApp: !!get }, normalizePath: path => path },
        "./helpers": { nativeFetch, dump: noop, showSyncNotice: noop, getPluginDir: () => "plugin", isVersionNew: (cur, lat) => cur !== lat },
        "../../i18n/lang": { $: (key, params) => params?.file ?? key },
        fflate: { unzipSync }, https: { get },
    };
    function load(name) {
        const source = readFileSync(new URL(`../src/lib/utils/${name}.ts`, import.meta.url), "utf8");
        const js = ts.transpileModule(source, { compilerOptions: {
            module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        } }).outputText;
        const exports = {};
        runInNewContext(js, { exports, require: id => mocks[id], URL, Uint8Array, ArrayBuffer, TextDecoder, TextEncoder,
            AbortController, setTimeout, clearTimeout,
            window: {
                setTimeout: (fn, ms) => (ms === 500 || ms === 900 || ms === 1200 || ms === 3000) ? (queueMicrotask(fn), 0) : setTimeout(fn, ms),
                clearTimeout: id => { if (id) clearTimeout(id); },
            } });
        return exports;
    }
    const transport = load("upgrade_download");
    mocks["./upgrade_download"] = transport;
    const { VersionManager } = load("version_manager");
    const manager = new VersionManager({
        manifest: { id: "test", version: "1.0.0" }, localStorageManager: { getMetadata: noop },
        app: {
            plugins: { disablePlugin: () => reloads.push("disable"), loadManifests: noop, enablePlugin: () => reloads.push("enable") },
            vault: { adapter: { writeBinary: path => writes.push(path) } },
        },
    });
    return { ...transport, manager, writes, reloads };
}

test("desktop release stream follows GitHub HTTPS redirects and reports real bytes", async () => {
    const requests = [], progress = [];
    const { downloadUpgradeAsset } = fixture({ get(target, { signal }, resolve) {
        requests.push(target.hostname);
        const req = new EventEmitter();
        req.setTimeout = noop;
        assert.ok(signal);
        const redirect = requests.length === 1;
        const response = Readable.from(redirect ? [] : [Buffer.from("ab"), Buffer.from("c")]);
        response.statusCode = redirect ? 302 : 200;
        response.headers = redirect ? { location: "https://release-assets.githubusercontent.com/test" } : { "content-length": "3" };
        resolve(response);
        return req;
    } });
    const asset = await downloadUpgradeAsset(url, "zip", (_, p) => progress.push([p.downloaded,p.total]), new AbortController().signal);
    assert.deepEqual(requests, ["github.com", "release-assets.githubusercontent.com"]);
    assert.equal(new TextDecoder().decode(asset.arrayBuffer), "abc");
    assert.deepEqual(progress.slice(0,3), [[0,0],[2,3],[3,3]]);
});

test("webview CORS fallback accepts only consecutive byte ranges", async () => {
    const ranges = [], progress = [];
    const { downloadUpgradeAsset } = fixture({
        nativeFetch: async () => { throw new TypeError("CORS"); },
        requestUrl: async ({headers}) => {
            ranges.push(headers.Range);
            const first = ranges.length === 1;
            return { status: 206, headers: { "Content-Range": first ? "bytes 0-1/3" : "bytes 2-2/3" },
                arrayBuffer: encode(first ? "ab" : "c").buffer };
        },
    });
    const result = await downloadUpgradeAsset(url, "zip", (_, p) => progress.push([p.downloaded,p.total]));
    assert.equal(new TextDecoder().decode(result.arrayBuffer), "abc");
    assert.match(ranges[1], /^bytes=2-/);
    assert.deepEqual(progress[1], [2,3]);
});

test("cancelling an unavailable webview stream stops waiting for requestUrl and never writes", async () => {
    const controller = new AbortController();
    let complete, calls = 0;
    const { manager, writes } = fixture({
        nativeFetch: async () => { throw new TypeError("CORS"); },
        requestUrl: () => new Promise(resolve => { complete = resolve; calls++; controller.abort(); }),
    });
    await assert.rejects(manager.upgradePlugin(noop, controller.signal, "2.0.0"), /aborted/);
    complete({ status: 200, arrayBuffer: zipSync(files).buffer });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(writes, []);
});

test("direct asset fallback can stop mid-download without writing the earlier manifest", async () => {
    const controller = new AbortController();
    const { manager, writes, reloads } = fixture({
        nativeFetch: async (asset, {signal}) => {
            assert.equal(signal.aborted, false);
            return asset.endsWith(".zip") ? new Response(null, { status: 404 }) : new Response(files[asset.split("/").at(-1)]);
        },
    });
    await assert.rejects(manager.upgradePlugin((label,p) => {
        if (label === "main.js" && p.downloaded > 0) controller.abort();
    }, controller.signal, "2.0.0"), /aborted/);
    assert.deepEqual(writes, []);
    assert.deepEqual(reloads, []);
});

test("a late abort cannot leave the zip partially installed", async () => {
    const controller = new AbortController();
    const { manager, writes, reloads } = fixture({ nativeFetch: async () => new Response(zipSync(files)) });
    await manager.upgradePlugin((_,p) => {
        if (p?.cancellable === false) controller.abort();
    }, controller.signal, "2.0.0");
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(writes, ["plugin/main.js","plugin/manifest.json"]);
    assert.deepEqual(reloads, ["disable","enable"]);
});

test("invalid range metadata cannot stage an asset", async () => {
    const { downloadUpgradeAsset } = fixture({
        nativeFetch: async () => { throw new TypeError("CORS"); },
        requestUrl: async () => ({
            status: 206, headers: { "Content-Range": "bytes 1-2/3" }, arrayBuffer: encode("bc").buffer,
        }),
    });
    await assert.rejects(downloadUpgradeAsset(url, "zip", noop), /Invalid upgrade download range/);
});

test("aborting desktop HTTPS never initiates a fallback request", async () => {
    const controller = new AbortController();
    let fallback = 0;
    const { downloadUpgradeAsset } = fixture({
        get(_, {signal}) {
            const req = new EventEmitter();
            req.setTimeout = noop;
            signal.addEventListener("abort", () => req.emit("error", new Error("aborted")));
            return req;
        },
        requestUrl: async () => { fallback++; return { status: 404 }; },
    });
    const download = downloadUpgradeAsset(url, "zip", noop, controller.signal);
    controller.abort();
    await assert.rejects(download, /aborted/);
    assert.equal(fallback, 0);
});

const task = { id: "job", phase: "downloading", downloaded: 20, total: 100, version: "2.0.0", cancellable: true };

function monitor(updates) {
    const { manager } = fixture();
    const recorded = new Map();
    manager.plugin.api = {
        adminUpgradeDetailed: () => ({ ok: true, task }),
        adminUpgradeStatus: () => updates.length ? updates.shift() : { ...task, phase: "failed" },
    };
    manager.plugin.localStorageManager.setMetadata = (key, value) => recorded.set(key, value);
    return { manager, recorded };
}

test("server upgrade waits for the target version, including a restart disconnect", async () => {
    const { manager, recorded } = monitor([{ ...task, phase: "restarting" }, null, { phase: "idle", version: "v2.0.0" }]);
    const phases = [];
    assert.equal(await manager.upgradeServer((_, snapshot) => phases.push(snapshot?.phase)), "updated");
    assert.ok(phases.includes("downloading") && phases.includes("restarting"));
    assert.equal(recorded.get("serverVersion"), "v2.0.0");
});

test("observing external cancellation does not launch an upgrade or update version metadata", async () => {
    const { manager, recorded } = monitor([{ ...task, phase: "cancelled" }]);
    manager.plugin.api.adminUpgradeDetailed = () => assert.fail("Should attach without starting");
    assert.equal(await manager.upgradeServer(noop, undefined, task), "cancelled");
    assert.equal(recorded.size, 0);
});

test("unexpected version, changed ownership and failed upgrades cannot report success", async () => {
    for (const update of [{ phase: "idle", version: "1.0.0" }, { ...task, id: "next" }, { ...task, phase: "failed" }]) {
        const { manager, recorded } = monitor([update]);
        await assert.rejects(manager.upgradeServer(noop));
        assert.equal(recorded.size, 0);
    }
});

test("rangedAsset and webAsset enforce idle timeouts and omit weak ETags in If-Range", async () => {
    // 1. Stalled rangedAsset rejects on idle timeout
    const stalledRanged = fixture({
        nativeFetch: async () => { throw new TypeError("CORS"); },
        requestUrl: () => new Promise(() => {}),
    });
    await assert.rejects(stalledRanged.downloadUpgradeAsset(url, "zip", noop, undefined, 25), /timed out/i);

    // 2. Stalled webAsset rejects on idle timeout without falling back to rangedAsset
    let rangedCalled = 0;
    const stalledWeb = fixture({
        nativeFetch: () => new Promise(() => {}),
        requestUrl: async () => { rangedCalled++; return { status: 200, arrayBuffer: new ArrayBuffer(0) }; },
    });
    await assert.rejects(stalledWeb.downloadUpgradeAsset(url, "zip", noop, undefined, 25), /timed out/i);
    assert.equal(rangedCalled, 0);

    // 3. Weak ETag must NOT be sent in If-Range header on subsequent range requests
    const sentIfRange = [];
    let chunk = 0;
    const weakEtag = fixture({
        nativeFetch: async () => { throw new TypeError("CORS"); },
        requestUrl: async ({ headers }) => {
            sentIfRange.push(headers["If-Range"]);
            chunk++;
            return {
                status: 206,
                headers: { "Content-Range": chunk === 1 ? "bytes 0-1/3" : "bytes 2-2/3", ETag: 'W/"weak-1"' },
                arrayBuffer: encode(chunk === 1 ? "ab" : "c").buffer,
            };
        },
    });
    const res = await weakEtag.downloadUpgradeAsset(url, "zip", noop);
    assert.equal(new TextDecoder().decode(res.arrayBuffer), "abc");
    assert.deepEqual(sentIfRange, [undefined, undefined]);
});

test("plugin install rejects archives missing main.js and rolls back on mid-write failure", async () => {
    // Missing main.js in zip must fail before any write
    const badZip = fixture({ nativeFetch: async () => new Response(zipSync({ "manifest.json": files["manifest.json"] })) });
    await assert.rejects(badZip.manager.upgradePlugin(noop, undefined, "2.0.0"), /missing required/i);
    assert.deepEqual(badZip.writes, []);

    // Mid-write error on manifest.json rolls back main.js to its original bytes
    const disk = new Map([
        ["plugin/main.js", encode("old-main").buffer],
        ["plugin/manifest.json", encode('{"id":"test","version":"1.0.0"}').buffer],
    ]);
    const rolled = fixture({ nativeFetch: async () => new Response(zipSync(files)) });
    rolled.manager.plugin.app.vault.adapter = {
        exists: async p => disk.has(p),
        readBinary: async p => disk.get(p),
        writeBinary: async (p, buf) => {
            if (p === "plugin/manifest.json") throw new Error("ENOSPC");
            disk.set(p, buf);
        },
        remove: async p => disk.delete(p),
    };
    await assert.rejects(rolled.manager.upgradePlugin(noop, undefined, "2.0.0"), /ENOSPC/);
    assert.equal(new TextDecoder().decode(disk.get("plugin/main.js")), "old-main");
});

test("upgradeServer clears badge on current, fails fast on nonRetryable 401, and avoids restart oscillation", async () => {
    // 1. phase === "current" updates cached serverVersion & clears serverVersionIsNew
    let badgeRefreshed = 0;
    const { manager: mCur, recorded: recCur } = monitor([]);
    mCur.plugin.menuManager = { refreshUpgradeBadge: () => { badgeRefreshed++; } };
    mCur.plugin.api.adminUpgradeDetailed = async () => ({
        ok: true,
        task: { id: "", phase: "current", version: "2.5.3", downloaded: 0, total: 0, cancellable: false },
    });
    assert.equal(await mCur.upgradeServer(noop), "current");
    assert.equal(recCur.get("serverVersion"), "2.5.3");
    assert.equal(recCur.get("serverVersionIsNew"), false);
    assert.equal(badgeRefreshed, 1);

    // 2. nonRetryable 401 aborts immediately on first poll instead of spinning 90s
    let polls = 0;
    const { manager: mAuth } = monitor([]);
    mAuth.plugin.api.adminUpgradeStatus = async () => {
        polls++;
        const err = new Error("Unauthorized");
        err.nonRetryable = true;
        throw err;
    };
    await assert.rejects(mAuth.upgradeServer(noop), /Unauthorized/);
    assert.equal(polls, 1);

    // 3. Transient disconnect does NOT flash back to pre-restart bytes on next iteration
    let step = 0;
    const emitted = [];
    const { manager: mBlip } = monitor([]);
    mBlip.plugin.api.adminUpgradeStatus = async () => {
        step++;
        if (step === 1) return { ...task, phase: "restarting", downloaded: 100, total: 100, cancellable: false };
        if (step <= 3) throw new Error("ECONNRESET");
        return { phase: "idle", version: "2.0.0", id: "", downloaded: 0, total: 0, cancellable: false };
    };
    assert.equal(await mBlip.upgradeServer((status, snap) => emitted.push({ status, snap })), "updated");
    // During disconnect (steps 2 and 3), no stale downloading/100-byte snapshot should be re-emitted
    const duringWait = emitted.filter(e => e.status === "ui.version.waiting_server");
    assert.ok(duringWait.length >= 2);
    for (const e of duringWait.slice(1)) {
        assert.equal(e.snap?.downloaded ?? 0, 0);
        assert.equal(e.snap?.cancellable ?? false, false);
    }

    // 4. Legacy server returning "already up to date" short-circuits to "current"
    const { manager: mLegacy, recorded: recLegacy } = monitor([]);
    mLegacy.plugin.api.adminUpgradeDetailed = async () => ({ ok: true, message: "Current version is already up to date" });
    mLegacy.plugin.api.runningServerVersion = async () => assert.fail("should not poll legacy version when already up to date");
    assert.equal(await mLegacy.upgradeServer(noop), "current");
    assert.equal(recLegacy.get("serverVersionIsNew"), false);
});
