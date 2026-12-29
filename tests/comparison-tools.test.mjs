import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class EditorView {
  constructor(text) {
    this.state = { doc: text };
  }
}

function compile(file, overrides = {}) {
  const source = readFileSync(new URL("../src/views/" + file + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const moment = Object.assign(() => ({ format: format => format }), { locale: () => "zh-cn" });
  const modules = {
    obsidian: { moment, Modal: class {} },
    "../i18n/lang": { $: key => key },
    "@codemirror/state": { StateEffect: { define() {} }, StateField: { define() {} } },
    "@codemirror/view": { EditorView },
    ...overrides,
  };
  const exports = {};
  runInNewContext(outputText, { exports, AbortController, window: { requestAnimationFrame() {} }, NodeFilter: { SHOW_TEXT: 4 }, require: name => modules[name] ?? {} });
  return exports;
}

const { historyRows, formatComparisonTime, selectedBlockText, injectMarkdownAnchors } = compile("conflict-resolve-modal");
const { findMatches } = compile("comparison-find", { "./conflict-find": compile("conflict-find") });

test("historical diffs align both sides and retain their independent line numbers", () => {
  const { left, right, hunks } = historyRows("A\nB\nC\nD", "new\nA\nB\nx\ny\nD");
  assert.equal(left.length, right.length);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[1].localDiffIdx, 3);
  assert.equal(hunks[1].remoteDiffIdx, 3);
  assert.equal(left[3].text, "C");
  assert.equal(left[3].type, "delete");
  assert.equal(right[3].text, "x");
  assert.equal(right[3].type, "add");
  assert.equal(left[4].lineNumber, undefined);
  assert.equal(left[5].lineNumber, 4);
  assert.equal(right[5].lineNumber, 6);
  assert.equal(historyRows("a\nb", "a").hunks[0].remoteLine, 1);
  assert.equal(historyRows("a", "a").hunks.length, 0);
});

test("comparison stamps change units and drop milliseconds", () => {
  const time = Date.UTC(2026, 6, 1);
  for (const [minutes, expected] of [[0,"ui.compare.now"], [1,"1分钟前"], [60,"1小时前"], [1440,"1天前"], [43200,"1个月前"]]) {
    const value = formatComparisonTime(time, time + minutes * 60000);
    assert.equal(value.replaceAll(" ", ""), expected + "[YYYY-MM-DDHH:mm:ss]");
  }
  assert.equal(formatComparisonTime(0), "ui.compare.unknown");
});

test("find includes offscreen editor contents, skips line numbers and treats punctuation literally", () => {
  const query = "a.[?]";
  const editor = new EditorView("🌱\n" + "x".repeat(9999) + query);
  const node = { data: "A.[?] a.[?]" };
  const pane = { ownerDocument: { createTreeWalker: () => {
    const values = [{ nodeValue: query, parentElement: { closest: () => true } }, node];
    return { nextNode: () => values.shift() };
  } } };
  const hits = findMatches([pane, null, editor], query);
  assert.equal(hits.length, 3);
  assert.equal(hits[0].source, node);
  assert.equal(hits[1].from, 6);
  assert.equal(hits[2].source, editor);
  assert.equal(hits[2].from, 10002);
  assert.equal(findMatches([pane, editor], "").length, 0);
});

test("history mode never acquires an active conflict lock, exposes only real revisions and omits the editor and footer", async () => {
  class Element {
    children = [];
    handlers = {};
    constructor({ cls, text } = {}) { this.cls = cls; this.text = text; }
    addClass() {}
    toggleClass() {}
    hasAttribute() { return false; }
    removeAttribute() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    setAttribute() {}
    setText(text) { this.text = text; }
    empty() { this.children.length = 0; }
    createEl(_tag, opts) {
      const el = new Element(opts);
      this.children.push(el);
      return el;
    }
    createSpan(opts) { return this.createEl("span", opts); }
    createDiv(opts) { return this.createEl("div", opts); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    *walk() {
      yield this;
      for (const child of this.children) yield* child.walk();
    }
  }
  class Modal {
    containerEl = new Element();
    modalEl = new Element();
    contentEl = new Element();
    titleEl = new Element();
    scope = { register() {} };
    open() { Modal.current = this; this.opened = this.onOpen(); }
    close() { this.onClose(); this.closed = true; }
  }
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: {
      Modal, Platform: { isMobile: true }, setIcon() {},
      moment: { locale: () => "en" }, Component: class { load() {} unload() {} },
    },
    "../i18n/lang": { $: (key, args) => key === "ui.compare.use" ? "Use " + args.version : key },
  });
  let selected;
  const path = "example.md";
  ConflictResolveModal.activePaths.add(path);
  ConflictResolveModal.openHistory({ app: {}, settings: {} }, "A", "B", {
    path,
    options: [{ id: "current", label: "Current" }, { id: 4, label: "v4" }],
    local: { id: 4, label: "v4", clientName: "Desktop", restore: close => { selected = close; } },
    remote: { id: "current", label: "Current" },
  });
  const modal = Modal.current;
  await modal.opened;
  const all = [...modal.contentEl.walk()];
  const devices = all.filter(el => el.cls === "conflict-origin");
  assert.equal(devices.length, 1);
  assert.equal(devices[0].children.at(-1).text, "Desktop");
  assert.equal(all.filter(el => el.cls === "conflict-time").length, 2);
  const actions = all.filter(el => el.cls === "conflict-use-btn");
  assert.equal(actions.length, 1);
  assert.ok(actions[0].children.some(el => el.text === "Use v4"));
  assert.equal(all.filter(el => el.cls?.includes("conflict-diff-col")).length, 2);
  assert.ok(!all.some(el => el.cls === "conflict-resolve-actions" || el.cls === "line-apply-btn"));
  actions[0].handlers.click();
  assert.equal(modal.closed, undefined);
  selected();
  assert.equal(modal.closed, true);
  assert.equal(ConflictResolveModal.activePaths.has(path), true);
  ConflictResolveModal.openHistory({ app: {}, settings: {} }, "a", "a", {
    path: "free.md", local: { id: 1, label: "v1" }, remote: { id: 2, label: "v2" },
    options: [{ id: 2, label: "v2" }, { id: 1, label: "v1" }],
    load: async id => ({ content: "next-" + id, side: { id, label: "v" + id } }),
  });
  await Modal.current.opened;
  assert.equal(ConflictResolveModal.activePaths.has("free.md"), false);
  const selectors = () => [...Modal.current.contentEl.walk()].filter(el => el.cls?.includes("history-version-select"));
  const arrows = [...Modal.current.contentEl.walk()].filter(el => el.cls?.startsWith("history-version-step "));
  assert.deepEqual(arrows.map(el => el.disabled), [false, true, true, false]);
  assert.deepEqual(selectors().map(el => el.selectedIndex), [1, 0]);
  arrows[0].handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  await Modal.current.opened;
  assert.deepEqual(selectors().map(el => el.selectedIndex), [0, 0]);
  assert.equal(Modal.current.localContent, "next-2");
  assert.equal(Modal.current.serverContent, "a");
  const right = selectors()[1];
  right.selectedIndex = 1;
  right.handlers.change();
  await new Promise(resolve => setImmediate(resolve));
  await Modal.current.opened;
  assert.deepEqual(selectors().map(el => el.selectedIndex), [0, 1]);
  assert.equal(Modal.current.serverContent, "next-1");
  assert.equal(Modal.current.activeTabIdx, 1);
  const last = Modal.current;
  selectors()[1].selectedIndex = 0;
  selectors()[1].handlers.change();
  last.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(Modal.current, last);
  assert.equal(last.closed, true);
});

test("section merge maps visual newlines, insertions and deletions to raw source text", () => {
  const value = "a\r\nZ\n🙂b";
  assert.equal(selectedBlockText(value, "axb", 0, 10), value);
  assert.equal(selectedBlockText(value, "axb", 1, 5), "\r\nZ");
  assert.equal(selectedBlockText("ab", "axb", 1, 2), "");
  assert.equal(selectedBlockText("ab", "axb", 2, 3), "b");
  assert.equal(selectedBlockText("a↵b", "axxb", 1, 2), "↵");
});

test("merge selection starts disabled, activates on a same-pane selection and replaces the editor selection", () => {
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: { Modal: class {}, setIcon() {} },
  });
  let range, change, intent, inserted;
  const button = {
    createSpan() { return {}; },
    listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; },
    setAttribute() {},
  };
  const preview = { contains: node => node === preview };
  const doc = {
    defaultView: { innerWidth: 1366 },
    getSelection: () => range && ({ rangeCount: 1, getRangeAt: () => range, toString: () => "8 点" }),
  };
  const group = { ownerDocument: doc, createEl: () => button };
  const modal = {
    renderComponent: { registerDomEvent: (_doc, _name, fn) => { change = fn; } },
    mergedEditorView: {
      state: { replaceSelection: value => ({ changes: { from: 4, to: 7, insert: value } }) },
      dispatch: spec => { inserted = spec.changes; },
      focus() {},
    },
    setIntent: value => { intent = value; },
    triggerFlashEffect() {},
  };
  ConflictResolveModal.prototype.addSelectionAction.call(modal, group, "remote", { contains: () => false }, preview);
  assert.equal(button.disabled, true);
  range = { commonAncestorContainer: {} };
  change();
  assert.equal(button.disabled, true);
  range = { commonAncestorContainer: preview };
  change();
  assert.equal(button.disabled, false);
  button.listeners.click();
  assert.deepEqual(inserted, { from: 4, to: 7, insert: "8 点" });
  assert.equal(intent, "merged");
});

test("comparison find refresh preserves match index and avoids scrolling while typing in the merged editor", () => {
  const dispatches = [];
  class MockEditorView {
    constructor(text) {
      this.state = { doc: { toString: () => text } };
      this.dom = { isConnected: true };
    }
    setDoc(text) {
      this.state = { doc: { toString: () => text } };
    }
    dispatch(spec) {
      dispatches.push(spec);
    }
    static scrollIntoView(pos, opts) {
      return { type: "scroll", pos, opts };
    }
  }
  const makeEl = (tag) => ({
    tag,
    value: "",
    text: "",
    disabled: false,
    listeners: {},
    children: [],
    setText(t) { this.text = t; },
    createDiv() { const el = makeEl("div"); this.children.push(el); return el; },
    createSpan() { const el = makeEl("span"); this.children.push(el); return el; },
    createEl(t) { const el = makeEl(t); this.children.push(el); return el; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    focus() {},
    select() {},
  });
  const { createComparisonFind } = compile("comparison-find", {
    obsidian: { setIcon() {} },
    "./conflict-find": compile("conflict-find"),
    "@codemirror/state": {
      StateEffect: { define: () => ({ of: value => ({ type: "mark", value }) }) },
      StateField: { define: () => ({}) },
    },
    "@codemirror/view": {
      EditorView: MockEditorView,
      Decoration: { none: {}, set: () => ({}), mark: () => ({ range: () => ({}) }) },
    },
  });
  const toolbar = makeEl("div");
  const editor = new MockEditorView("alpha beta alpha gamma alpha");
  const find = createComparisonFind(toolbar, () => [editor], { find: "Find", previous: "Prev", next: "Next" });
  const group = toolbar.children[0];
  const [input, count, , nextBtn] = group.children;
  input.value = "alpha";
  input.listeners.input();
  assert.equal(count.text, "1/3");
  assert.ok(dispatches.at(-1).effects.some(e => e.type === "scroll"));

  nextBtn.listeners.click();
  assert.equal(count.text, "2/3");
  assert.ok(dispatches.at(-1).effects.some(e => e.type === "scroll"));

  // Typing in the merged editor triggers background refresh(false): count & highlight update without scrolling or resetting index.
  dispatches.length = 0;
  editor.setDoc("alpha beta alpha gamma alpha delta alpha");
  find.refresh(false);
  assert.equal(count.text, "2/4");
  assert.ok(dispatches.every(spec => {
    const list = Array.isArray(spec.effects) ? spec.effects : [spec.effects];
    return list.every(e => e.type !== "scroll");
  }));

  // Explicit scrolling refresh resets to match #1 and scrolls.
  dispatches.length = 0;
  find.refresh(true);
  assert.equal(count.text, "1/4");
  assert.ok(dispatches.at(-1).effects.some(e => e.type === "scroll"));
});

test("injectMarkdownAnchors skips YAML frontmatter and remote preview fallback uses serverContent and remoteLine", () => {
  const md = "---\ntitle: Note\ntags:\n  - a\n---\n# Heading\nBody line";
  const anchored = injectMarkdownAnchors(md, [
    { idx: 0, line: 1 },
    { idx: 1, line: 2 },
    { idx: 2, line: 5 },
    { idx: 3, line: 6 },
  ]);
  const lines = anchored.split("\n");
  assert.equal(lines[0], "---");
  assert.equal(lines[1], "title: Note");
  assert.equal(lines[4], "---");
  assert.match(lines[5], /^# Heading <span class="fns-md-diff-anchor" data-fns-diff-hunk="3" data-fns-diff-line="6"><\/span>$/);

  const dotClosed = "---\nkey: val\n...\nParagraph";
  const anchoredDot = injectMarkdownAnchors(dotClosed, [{ idx: 0, line: 2 }, { idx: 1, line: 4 }]);
  assert.equal(anchoredDot.split("\n")[1], "key: val");
  assert.match(anchoredDot.split("\n")[3], /data-fns-diff-hunk="1"/);

  const unclosed = "---\nJust a rule\nBody";
  const anchoredUnclosed = injectMarkdownAnchors(unclosed, [{ idx: 0, line: 2 }]);
  assert.match(anchoredUnclosed.split("\n")[1], /data-fns-diff-hunk="0"/);

  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: { Modal: class {} },
  });
  const localPreview = {
    scrollHeight: 1000, clientHeight: 200, scrollTop: 0,
    querySelectorAll: () => [], querySelector: () => null,
  };
  const remotePreview = {
    scrollHeight: 1000, clientHeight: 200, scrollTop: 0,
    querySelectorAll: () => [], querySelector: () => null,
  };
  const modal = {
    localContent: "1\n2\n3\n4",
    serverContent: Array.from({ length: 20 }, (_, i) => "L" + (i + 1)).join("\n"),
    localPreviewEl: localPreview,
    remotePreviewEl: remotePreview,
    hunks: [{ localLine: 2, remoteLine: 11, localDiffIdx: 0, remoteDiffIdx: 0 }],
  };
  ConflictResolveModal.prototype.scrollMarkdownPreviewToHunk.call(modal, localPreview, 0, "local");
  ConflictResolveModal.prototype.scrollMarkdownPreviewToHunk.call(modal, remotePreview, 0, "remote");
  assert.equal(localPreview.scrollTop, Math.floor((1 / 4) * 800));
  assert.equal(remotePreview.scrollTop, Math.floor((10 / 20) * 800));
});

test("history comparison preserves rendered preview mode across version switches", async () => {
  class Element {
    children = [];
    handlers = {};
    attrs = {};
    classes = new Set();
    constructor({ cls, text } = {}) {
      this.cls = cls;
      this.text = text;
      if (cls) for (const c of cls.split(/\s+/)) this.classes.add(c);
    }
    addClass(...names) { for (const n of names) this.classes.add(n); }
    toggleClass(name, force) { if (force) this.classes.add(name); else this.classes.delete(name); }
    hasAttribute(name) { return name in this.attrs; }
    removeAttribute(name) { delete this.attrs[name]; }
    setAttribute(name, val) { this.attrs[name] = val; }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    setText(text) { this.text = text; }
    empty() { this.children.length = 0; }
    createEl(_tag, opts) { const el = new Element(opts); this.children.push(el); return el; }
    createSpan(opts) { return this.createEl("span", opts); }
    createDiv(opts) { return this.createEl("div", opts); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    *walk() { yield this; for (const child of this.children) yield* child.walk(); }
  }
  class Modal {
    containerEl = new Element();
    modalEl = new Element();
    contentEl = new Element();
    titleEl = new Element();
    scope = { register() {} };
    open() { Modal.current = this; this.opened = this.onOpen(); }
    close() { this.onClose(); this.closed = true; }
  }
  const renderedDocs = [];
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: {
      Modal, Platform: { isMobile: false }, setIcon() {},
      moment: { locale: () => "en" },
      Component: class { load() {} unload() {} },
      MarkdownRenderer: { async render(_app, md) { renderedDocs.push(md); } },
    },
    "./comparison-find": { createComparisonFind: () => ({ refresh() {}, focus() {}, destroy() {} }), findDecoration: {} },
    "../i18n/lang": { $: key => key },
  });
  ConflictResolveModal.openHistory({ app: {}, settings: {} }, "# v1", "# v2", {
    path: "note.md",
    local: { id: 1, label: "v1" },
    remote: { id: 2, label: "v2" },
    options: [{ id: 2, label: "v2" }, { id: 1, label: "v1" }],
    load: async id => ({ content: "# loaded-" + id, side: { id, label: "v" + id } }),
  });
  await Modal.current.opened;
  const modeBtns = () => [...Modal.current.contentEl.walk()].filter(el => el.cls?.includes("conflict-mode-btn"));
  modeBtns()[1].handlers.click();
  assert.equal(Modal.current.previewMode, "rendered");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renderedDocs.length, 2);

  // Switch version via step arrow: rendered mode must carry over to the newly opened modal.
  const arrows = [...Modal.current.contentEl.walk()].filter(el => el.cls?.startsWith("history-version-step "));
  arrows[0].handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  await Modal.current.opened;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(Modal.current.previewMode, "rendered");
  assert.equal(modeBtns()[0].attrs["aria-pressed"], "false");
  assert.equal(modeBtns()[1].attrs["aria-pressed"], "true");
  assert.equal(Modal.current.localDiffScrollEl.classes.has("fns-is-hidden"), true);
  assert.equal(Modal.current.localPreviewEl.classes.has("fns-is-hidden"), false);
  assert.equal(renderedDocs.length, 4);
  assert.match(renderedDocs[2], /# loaded-2/);
});

test("the historical preview and comparison target the content after the selected change", () => {
  const { historyText } = compile("../lib/ui/history_text");
  const entry = { content: "old\n", diffs: [
    { Type: -1, Text: "old" }, { Type: 1, Text: "new" }, { Type: 0, Text: "\n" },
  ] };
  assert.equal(historyText(entry, "before"), "old\n");
  assert.equal(historyText(entry, "after"), "new\n");
  assert.equal(historyText({ content: "a", diffs: [{ Type: -1, Text: "a" }] }, "after"), "");
  assert.throws(() => historyText({ content: "a", diffs: [{ Type: 9, Text: "unknown" }] }, "after"));
});

test("restoring from history focuses Cancel and does not register Enter-to-restore", () => {
  const buttons = [];
  class Setting {
    addButton(init) {
      const button = {
        buttonEl: { focus() { button.focused = true; } },
        setButtonText(label) { button.label = label; return button; },
        setDestructive() {}, onClick(action) { button.click = action; return button; },
      };
      buttons.push(button);
      init(button);
      return this;
    }
  }
  class Modal {
    titleEl = { setText() {} };
    contentEl = { createDiv() { return { setText() {} }; }, empty() {} };
    scope = { register() { throw Error("unexpected Enter shortcut"); } };
    close() { this.onClose(); }
  }
  const { ConfirmModal } = compile("confirm-modal", { obsidian: { Modal, Setting } });
  let restored = false;
  const modal = new ConfirmModal({}, "Restore?", "a.md", () => { restored = true; }, "Restore", "Cancel", true, undefined, true);
  modal.onOpen();
  assert.equal(buttons[1].label, "Cancel");
  assert.equal(buttons[1].focused, true);
  buttons[1].click();
  assert.equal(restored, false);
});

test("resolving a conflict keeps the backup and releases the slot on stale edits or a dropped send", async () => {
  const calls = [];
  const file = { path: "Daily.md", stat: { mtime: 123, ctime: 121 } };
  let stored = "changed while waiting";
  let send = false;
  const plugin = {
    settings: { api: "one", apiToken: "token", vault: "test" },
    syncState: { conflictedPaths: new Set([file.path]) },
    websocket: {
      isAuth: true, isConnected: () => true,
      async SendMessage(action, data, before, after) {
        calls.push([action, data.content]);
        if (send) after();
      },
    },
    concurrencyLimiter: {
      async waitForSlot() { calls.push("acquired"); return true; },
      releaseSlot() { calls.push("released"); },
    },
    menuManager: { removeConflictedPath() { calls.push("cleared"); } },
  };
  const app = { vault: {
    getFileByPath: () => file,
    async process(_, apply) { stored = apply(stored); },
  } };
  const { ConflictResolveModal } = compile("conflict-resolve-modal", {
    obsidian: { Modal: class { constructor(app) { this.app = app; } } },
    "../lib/utils/helpers": { hashContent: () => "path", hashContentAsync: async () => "content" },
    "../lib/sync/conflict_manager": {
      readConflictBackups: async () => ({ remoteContent: "B", baseContent: "C" }),
      clearConflictBackupsForPath: async () => { calls.push("deleted backup"); },
    },
  });
  const modal = new ConflictResolveModal(app, plugin, file, "A", "B", "C", "hash");
  await assert.rejects(modal.commitNote("draft"), /Note changed/);
  assert.equal(stored, "changed while waiting");
  assert.deepEqual(calls.splice(0), ["acquired", "released"]);
  stored = "A";
  await assert.rejects(modal.commitNote("draft"), /not submitted/);
  assert.deepEqual(calls.splice(0), ["acquired", ["NoteModify", "draft"], "released"]);
  send = true;
  await modal.commitNote("revised draft");
  assert.deepEqual(calls, ["acquired", ["NoteModify", "revised draft"], "cleared", "deleted backup"]);
});
