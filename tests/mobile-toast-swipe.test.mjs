import test from "node:test";
import assert from "node:assert/strict";
import esbuild from "esbuild";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

async function loadUiNotice() {
  const dir = mkdtempSync(path.join(tmpdir(), "fns-toast-swipe-"));
  const outFile = path.join(dir, "ui_notice.mjs");
  const stubPlugin = {
    name: "stub-obsidian",
    setup(build) {
      build.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          export const Platform = { isMobile: true };
          export const normalizePath = (p) => p;
          export const moment = () => ({ format: () => "" });
          export class TFolder {}
          export class Notice { constructor() {} setMessage() {} hide() {} }
        `,
        loader: "js",
      }));
    },
  };
  await esbuild.build({
    entryPoints: [path.resolve("src/lib/utils/ui_notice.ts")],
    bundle: true,
    format: "esm",
    outfile: outFile,
    plugins: [stubPlugin],
    external: [],
  });
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function createFakeToast(offsetWidth = 200) {
  const listeners = new Map();
  const classes = new Set();
  const cssProps = {};
  const toast = {
    offsetWidth,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setCssProps(props) {
      Object.assign(cssProps, props);
    },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = listeners.get(key) || [];
      list.push(fn);
      listeners.set(key, list);
    },
    dispatch(type, event = {}, capture = false) {
      const full = {
        pointerType: "touch",
        isPrimary: true,
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        detail: 1,
        stopPropagation() {},
        preventDefault() {},
        stopImmediatePropagation() { this._stoppedImmediate = true; },
        ...event,
      };
      for (const fn of listeners.get(`${type}:${Boolean(capture)}`) || []) {
        fn(full);
      }
      return full;
    },
    _classes: classes,
    _cssProps: cssProps,
  };
  return toast;
}

test("mobile toast supports left and right swipe without dismissing on short, vertical or cancelled gestures", async () => {
  const prevWindow = globalThis.window;
  const timers = [];
  globalThis.window = {
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
  };
  const { mod, cleanup } = await loadUiNotice();
  try {
    // 1. Left swipe dismisses
    let removed = 0;
    const tLeft = createFakeToast(200);
    mod.enableToastSwipe(tLeft, () => { removed++; });
    tLeft.dispatch("pointerdown", { clientX: 200, clientY: 100 });
    tLeft.dispatch("pointermove", { clientX: 120, clientY: 102 });
    assert.equal(tLeft._classes.has("is-swiping"), true);
    assert.equal(tLeft._cssProps["--fns-swipe-x"], "-80px");
    tLeft.dispatch("pointerup", { clientX: 100, clientY: 102 });
    assert.equal(tLeft._classes.has("is-swiped"), true);
    assert.equal(tLeft._cssProps["--fns-swipe-x"], "-100vw");
    assert.equal(timers.length, 1);
    timers.pop().fn();
    assert.equal(removed, 1);

    // 2. Right swipe dismisses
    removed = 0;
    const tRight = createFakeToast(200);
    mod.enableToastSwipe(tRight, () => { removed++; });
    tRight.dispatch("pointerdown", { clientX: 100, clientY: 100 });
    tRight.dispatch("pointermove", { clientX: 190, clientY: 100 });
    tRight.dispatch("pointerup", { clientX: 195, clientY: 100 });
    assert.equal(tRight._classes.has("is-swiped"), true);
    assert.equal(tRight._cssProps["--fns-swipe-x"], "100vw");
    timers.pop().fn();
    assert.equal(removed, 1);

    // 3. Vertical scroll does not dismiss
    removed = 0;
    const tVert = createFakeToast(200);
    mod.enableToastSwipe(tVert, () => { removed++; });
    tVert.dispatch("pointerdown", { clientX: 150, clientY: 100 });
    tVert.dispatch("pointermove", { clientX: 152, clientY: 160 });
    tVert.dispatch("pointerup", { clientX: 152, clientY: 160 });
    assert.equal(tVert._classes.has("is-swiped"), false);
    assert.equal(timers.length, 0);
    assert.equal(removed, 0);

    // 4. Short horizontal swipe snaps back without dismissing
    const tShort = createFakeToast(200);
    mod.enableToastSwipe(tShort, () => { removed++; });
    tShort.dispatch("pointerdown", { clientX: 150, clientY: 100 });
    tShort.dispatch("pointermove", { clientX: 130, clientY: 100 });
    tShort.dispatch("pointerup", { clientX: 130, clientY: 100 });
    assert.equal(tShort._classes.has("is-swiped"), false);
    assert.equal(tShort._cssProps["--fns-swipe-x"], "0px");
    assert.equal(removed, 0);

    // 5. Pointer cancel resets without dismissing
    const tCancel = createFakeToast(200);
    mod.enableToastSwipe(tCancel, () => { removed++; });
    tCancel.dispatch("pointerdown", { clientX: 150, clientY: 100 });
    tCancel.dispatch("pointermove", { clientX: 80, clientY: 100 });
    tCancel.dispatch("pointercancel", {});
    assert.equal(tCancel._classes.has("is-swiping"), false);
    assert.equal(tCancel._classes.has("is-swiped"), false);
    assert.equal(removed, 0);
  } finally {
    cleanup();
    globalThis.window = prevWindow;
  }
});
