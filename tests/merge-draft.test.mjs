import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { isSelectableChangeSide, planMerge } from "../src/lib/ui/merge_draft.ts";

const pick = (...sides) => new Map(sides.map((set, index) => [index, new Set(set)]));
const both = ["local", "remote"];

test("three-way drafts combine adjacent independent edits and preserve exact local bytes until selected", () => {
  const local = "title\r\nleft\r\nb\r\nend";
  const remote = "title\r\na\r\nright\r\nend";
  const plan = planMerge("title\r\na\r\nb\r\nend", local, remote);
  assert.deepEqual(plan.changes.map(c => [c.localLine, c.remoteLine, c.localChanged, c.remoteChanged]), [
    [2, 2, true, false], [3, 3, false, true],
  ]);
  assert.deepEqual(plan.render(), { content: "title\r\nleft\r\nright\r\nend", reviewCount: 0 });
  assert.equal(plan.render(new Map()).content, local);
  assert.equal(plan.render(pick(["local"])).content, local);
  assert.equal(plan.render(pick([], ["remote"])).content, plan.render().content);
  assert.equal(plan.render(pick(["remote"], ["remote"])).content, remote);
});

test("a concurrent replacement includes each changed line once and identifies the overlap", () => {
  const plan = planMerge("a\nold\nz", "a\nlocal\nshared\nz", "a\nremote\nshared\nz");
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].review, true);
  assert.deepEqual(plan.render(), { content: "a\nlocal\nremote\nshared\nz", reviewCount: 1 });
  assert.deepEqual(plan.render(pick(both)), plan.render());
  assert.deepEqual(plan.render(pick(["remote"])), { content: "a\nremote\nshared\nz", reviewCount: 0 });
  assert.equal(plan.render(pick(["local"])).content, "a\nlocal\nshared\nz");
});

test("a unilateral deletion stays deleted, while deletion versus edit retains the edit for review", () => {
  const plan = planMerge("a\nb\nc", "a\nb\nc", "a\nc");
  assert.equal(plan.changes[0].remote, "");
  assert.equal(plan.render().content, "a\nc");
  assert.equal(plan.render(new Map()).content, "a\nb\nc");
  assert.equal(plan.render(pick(["remote"])).content, "a\nc");
  const overlap = planMerge("a\nb\nc", "a\nc", "a\nchanged\nc");
  assert.deepEqual(overlap.render(), { content: "a\nchanged\nc", reviewCount: 1 });
  assert.equal(overlap.render(pick(["local"])).content, "a\nc");
  assert.equal(planMerge("note", "", "").render().content, "");
});

test("without a baseline, retain both versions, existing repetitions and intentional blanks", () => {
  const plan = planMerge("", "start\nlocal\n\nend", "start\nremote\n\nend");
  assert.deepEqual(plan.render(), { content: "start\nlocal\nremote\n\nend", reviewCount: 1 });
  assert.equal(planMerge("", "A\nA\nB", "A\nB").render().content, "A\nA\nB");
  assert.equal(planMerge("", "A\nB", "B\nA").render().content, "A\nB");
  assert.deepEqual(planMerge("", "", "🌱").render(), { content: "🌱", reviewCount: 0 });
});

test("shared insertions alongside an adjacent replacement are emitted only once", () => {
  const base = "P\nQ\n";
  const local = "P\nshared\nQ\n";
  for (const remote of ["P\nshared\nnew\n", "new\nshared\nQ\n"]) {
    for (const [a, b] of [[local, remote], [remote, local]]) {
      const plan = planMerge(base, a, b);
      assert.deepEqual(plan.render(), { content: remote, reviewCount: 0 });
      assert.equal(plan.render(new Map()).content, a);
    }
  }
});

test("mixed line endings, identical edits and empty notes round-trip without loss", () => {
  const samples = ["", "A", "A\r", "\r\n", "A\r\nB\n\rC", "same\nsame\n", "🌱🍉\n\n", "\n\nA\n"];
  for (const base of samples) {
    for (const a of samples) {
      const identical = planMerge(base, a, a);
      assert.equal(identical.changes.length, 0);
      assert.equal(identical.render().content, a);
      if (base) {
        assert.equal(planMerge(base, base, a).render().content, a);
        assert.equal(planMerge(base, a, base).render().content, a);
      }
      for (const b of samples) {
        const plan = planMerge(base, a, b);
        assert.equal(plan.render(new Map()).content, a);
        assert.equal(plan.render(pick(...plan.changes.map(() => ["remote"]))).content, b);
        assert.deepEqual(plan.render(pick(...plan.changes.map(() => both))), plan.render());
        // Every selectable checkbox side must actually affect the rendered draft in some pick context,
        // and no-op local-only hunks must never be marked selectable.
        plan.changes.forEach((change, index) => {
          const otherRemote = new Map(
            plan.changes.map((_, i) => [i, new Set(["remote"])]).filter(([i]) => i !== index),
          );
          if (isSelectableChangeSide(change, "remote")) {
            const diffEmpty = plan.render(new Map()).content !== plan.render(new Map([[index, new Set(["remote"])]])).content;
            const withAllRemote = new Map([...otherRemote, [index, new Set(["remote"])]]);
            const diffWithOthers = plan.render(otherRemote).content !== plan.render(withAllRemote).content;
            assert.ok(diffEmpty || diffWithOthers);
          }
          if (isSelectableChangeSide(change, "local")) {
            const diffAlone = plan.render(new Map([[index, new Set(["remote"])]])).content !==
              plan.render(new Map([[index, new Set(["local", "remote"])]])).content;
            const diffWithOthers = plan.render(new Map([...otherRemote, [index, new Set(["remote"])]])).content !==
              plan.render(new Map([...otherRemote, [index, new Set(["local", "remote"])]])).content;
            assert.ok(diffAlone || diffWithOthers);
          }
          if (change.localChanged && !change.remoteChanged) {
            assert.equal(isSelectableChangeSide(change, "local"), false);
            assert.equal(isSelectableChangeSide(change, "remote"), false);
          }
        });
      }
    }
  }
});

test("selective merge omits no-op checkboxes on local-only hunks and renders only effective choices", () => {
  const source = readFileSync(new URL("../src/views/merge-controls.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const modules = {
    obsidian: { setIcon() {} },
    "../i18n/lang": { $: (k, args) => (args ? k + ":" + JSON.stringify(args) : k) },
    "../lib/ui/merge_draft": { isSelectableChangeSide },
  };
  runInNewContext(outputText, { exports, require: name => modules[name] ?? {} });

  const makeEl = () => ({
    children: [],
    listeners: {},
    attrs: {},
    classes: new Set(),
    classList: { contains: () => false },
    nextElementSibling: null,
    createEl(_tag, opts) { const el = { ...makeEl(), ...opts }; this.children.push(el); return el; },
    createSpan(opts) { return this.createEl("span", opts); },
    prepend(el) { this.children.unshift(el); },
    remove() { this.removed = true; },
    setAttribute(k, v) { this.attrs[k] = v; },
    setText(t) { this.text = t; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    toggleClass(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); },
    removeClass(c) { this.classes.delete(c); },
  });

  // Hunk 0: local-only (line 2), Hunk 1: remote-only (line 4), Hunk 2: overlapping conflict (line 6)
  const plan = planMerge(
    "a\nb\nc\nd\ne\nf\ng",
    "a\nlocal-only\nc\nd\ne\nlocal-conflict\ng",
    "a\nb\nc\nremote-only\ne\nremote-conflict\ng",
  );
  assert.equal(plan.changes.length, 3);
  assert.equal(isSelectableChangeSide(plan.changes[0], "local"), false);
  assert.equal(isSelectableChangeSide(plan.changes[0], "remote"), false);
  assert.equal(isSelectableChangeSide(plan.changes[1], "local"), false);
  assert.equal(isSelectableChangeSide(plan.changes[1], "remote"), true);
  assert.equal(isSelectableChangeSide(plan.changes[2], "local"), true);
  assert.equal(isSelectableChangeSide(plan.changes[2], "remote"), true);

  const renderedTargets = [];
  const group = makeEl();
  let applied;
  exports.installMergeControls(
    group,
    plan,
    (side, line) => {
      const row = makeEl();
      renderedTargets.push({ side, line, row });
      return row;
    },
    () => {},
    result => { applied = result.content; },
  );
  // Enable selective mode (second button: [all, mode, selected])
  const [, modeBtn, applyBtn] = group.children;
  modeBtn.listeners.click();
  // Local-only hunk (line 2) must NOT receive a checkbox; only remote-only (remote L4) + conflict (local L6, remote L6).
  assert.deepEqual(renderedTargets.map(t => [t.side, t.line]), [
    ["remote", 4],
    ["local", 6],
    ["remote", 6],
  ]);
  // Selecting remote L4 applies the remote-only change while keeping local-only L2 intact.
  renderedTargets[0].row.children[0].listeners.click();
  applyBtn.listeners.click();
  assert.equal(applied, "a\nlocal-only\nc\nremote-only\ne\nlocal-conflict\ng");

  // Also selecting both sides of conflict L6 combines local + remote.
  renderedTargets[1].row.children[0].listeners.click();
  renderedTargets[2].row.children[0].listeners.click();
  applyBtn.listeners.click();
  assert.equal(applied, "a\nlocal-only\nc\nremote-only\ne\nlocal-conflict\nremote-conflict\ng");
});
