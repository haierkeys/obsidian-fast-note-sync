import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Targeted tests for the read-only orphan attachment check: conservative reference
// matching (links, embeds, canvases, same-name and unknown references), warnings,
// manual copy list, preview/locate helper, six-locale command strings and the
// guarantee that the feature contains no delete/move/rename operations.
// Orphan keys are checked across all six locales (en, zh-CN, zh-TW, ja, ko, ru).

const root = path.resolve(import.meta.dirname, "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");

function loadTs(rel, requires = {}, globals = {}) {
  const sourcePath = path.join(root, rel);
  const code = ts.transpileModule(read(rel), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    Promise,
    Map,
    Set,
    WeakSet,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Date,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    require(id) {
      if (id in requires) return requires[id];
      throw new Error(`Unexpected require: ${id}`);
    },
    ...globals,
  }, { filename: sourcePath });
  return module.exports;
}

const util = loadTs("src/lib/utils/orphan_attachments.ts");
const { scanOrphanAttachments, formatOrphanAttachmentList } = util;
const flush = () => new Promise(resolve => setImmediate(resolve));

function filesFromSpec(spec, texts) {
  return Object.entries(spec).map(([filePath, extra]) => ({
    path: filePath,
    size: extra?.size ?? (typeof texts[filePath] === "string" ? texts[filePath].length : 0),
    mtime: extra?.mtime ?? 0,
  }));
}

async function scan(spec, texts, options = {}) {
  return scanOrphanAttachments(filesFromSpec(spec, texts), async filePath => {
    if (spec[filePath]?.unreadable) throw new Error("read failed");
    return Object.prototype.hasOwnProperty.call(texts, filePath) ? texts[filePath] : null;
  }, options);
}

const candidatePaths = result => [...result.candidates].map(item => item.path);

// 1. Links, embeds, Markdown/HTML links, frontmatter, relative paths and extensionless wiki links
{
  const note = [
    "---",
    "title: Main",
    'cover: "assets/cover.png"',
    "hero: assets/hero",
    "album: [assets/a.png, 'assets/b.png']",
    "---",
    "[[assets/wiki.png|300]]",
    "![[embed.png]]",
    "![[assets/embed target.png]]",
    '[md](assets/doc%20one.pdf "title")',
    "![img](<assets/angle path.jpeg>)",
    "[rel](../assets/rel.png)",
    '<img src="app://local/vault/assets/html.jpg">',
    "[[pic]]",
  ].join("\n");
  const spec = {
    "notes/main.md": {},
    "assets/wiki.png": {},
    "assets/cover.png": {},
    "assets/hero.png": {},
    "assets/a.png": {},
    "assets/b.png": {},
    "assets/embed.png": {},
    "assets/embed target.png": {},
    "assets/doc one.pdf": {},
    "assets/angle path.jpeg": {},
    "assets/rel.png": {},
    "assets/html.jpg": {},
    "notes/pic.png": {},
    "assets/orphan.png": {},
    "notes/orphan2.jpg": {},
    ".trash/old.png": {},
    ".obsidian/plugins/x/logo.png": {},
  };
  const result = await scan(spec, { "notes/main.md": note });
  assert.deepEqual(candidatePaths(result), ["assets/orphan.png", "notes/orphan2.jpg"]);
  assert.equal(result.attachments, 14, "hidden .trash/.obsidian files are not attachment candidates");
  assert.equal(result.referenced, 12);
  assert.equal(result.sources, 1);
  assert.equal(result.warnings.unreadable, 0);
  assert.equal(result.warnings.invalidCanvas, 0);
  assert.equal(result.candidates[0].sameNameCount, 1);
}

// 2. Same-name targets are conservatively treated as referenced (all matching files)
{
  const result = await scan({
    "notes/a.md": {},
    "x/dup.png": {},
    "y/dup.png": {},
    "x/same.png": {},
    "y/same.png": {},
    "x/only.png": {},
    "assets/only.png": {},
    "assets/other.png": {},
  }, {
    "notes/a.md": "![[dup.png]]\n[[x/only]]",
  });
  assert.deepEqual(candidatePaths(result), ["assets/other.png", "x/same.png", "y/same.png"]);
  assert.ok(result.warnings.ambiguousReferences >= 1, "same-name target is reported as ambiguous");
  const same = result.candidates.find(item => item.path === "x/same.png");
  assert.equal(same.sameNameCount, 2);
}

// 3. Canvas file nodes, text nodes, invalid canvas fallback and unknown text sources
{
  const canvas = JSON.stringify({
    nodes: [
      { id: "1", type: "file", file: "assets/canvas.png" },
      { id: "2", type: "text", text: "see ![[assets/canvas-embed.png]] and [pdf](assets/canvas%20doc.pdf)" },
    ],
    edges: [],
  });
  const broken = '{"nodes": [{"type": "file", "file": "assets/still.png"} ';
  const spec = {
    "boards/main.canvas": {},
    "boards/broken.canvas": {},
    "assets/canvas.png": {},
    "assets/canvas-embed.png": {},
    "assets/canvas doc.pdf": {},
    "assets/still.png": {},
    "assets/canvas-orphan.png": {},
    "assets/broken-orphan.png": {},
    "assets/unknown.png": {},
    "assets/icon.png": {},
    "assets/page.png": {},
    "assets/self.json": {},
    "views/base.base": {},
    "data/settings.json": { size: 200 },
    "page.html": {},
    "notes/index.md": {},
  };
  const texts = {
    "boards/main.canvas": canvas,
    "boards/broken.canvas": broken,
    "views/base.base": 'filters:\n  file: "assets/unknown.png"\n',
    "data/settings.json": JSON.stringify({ icon: "assets/icon.png", padding: "x".repeat(120) }),
    "page.html": '<html><body><img src="assets/page.png"></body></html>',
    // 自引用不应把自己标记为“已引用”
    "assets/self.json": '{"name":"assets/self.json"}',
    "notes/index.md": "[[data/settings.json]] [[page.html]]",
  };
  const result = await scan(spec, texts);
  assert.deepEqual(candidatePaths(result), [
    "assets/broken-orphan.png",
    "assets/canvas-orphan.png",
    "assets/self.json",
  ]);
  assert.equal(result.warnings.invalidCanvas, 1, "broken canvas JSON is reported but still scanned as text");
  assert.ok(result.sources >= 7, "notes/canvas/other text sources are counted");
  // Invalid canvas raw text still protects the file it names conservatively.
  const validCanvasOnly = await scan({ "a.canvas": {}, "assets/x.png": {}, "assets/y.png": {} }, {
    "a.canvas": '{"nodes":[{"file":"assets/x.png"}]}',
  });
  assert.deepEqual(candidatePaths(validCanvasOnly), ["assets/y.png"]);
}

// 4. Unreadable/oversized sources produce warnings instead of silently dropping candidates
{
  const result = await scan({
    "notes/secret.md": { unreadable: true, size: 5 },
    "notes/huge.md": { size: 100 },
    "assets/too-big.png": {},
    "assets/plain.png": {},
    "assets/ok.png": {},
  }, {
    "notes/secret.md": "![[assets/ok.png]]",
    "notes/huge.md": "![[assets/too-big.png]]",
  }, { maxTextBytes: 10 });
  assert.deepEqual(candidatePaths(result), ["assets/ok.png", "assets/plain.png", "assets/too-big.png"]);
  assert.equal(result.warnings.unreadable, 1);
  assert.equal(result.warnings.oversized, 1);
  assert.equal(result.warnings.invalidCanvas, 0);
}

// 5. Raw-text fallback is conservative but respects file-name boundaries
{
  const boundary = await scan({
    "notes/n.md": {},
    "a.png": {},
    "data.png": {},
  }, { "notes/n.md": "see data.png only" });
  assert.deepEqual(candidatePaths(boundary), ["a.png"]);
  // trailing sentence period does not block a real mention
  const period = await scan({ "notes/n.md": {}, "a.png": {} }, { "notes/n.md": "use a.png." });
  assert.deepEqual(candidatePaths(period), []);
  // longer filename suffix must not mark the shorter attachment
  const suffix = await scan({ "notes/n.md": {}, "a.png": {} }, { "notes/n.md": "use a.pngx" });
  assert.deepEqual(candidatePaths(suffix), ["a.png"]);
  // code blocks / plain prose mentions are protected conservatively
  const prose = await scan({ "notes/n.md": {}, "assets/prose.png": {} }, {
    "notes/n.md": "```\n![[assets/prose.png]]\n```\nplain assets/prose.png",
  });
  assert.deepEqual(candidatePaths(prose), []);
}

// 6. Ignored prefix option, duplicate-name candidates, sorted output and copy list format
{
  const result = await scan({
    "_cfg/hidden.png": {},
    ".trash/old.png": {},
    "thumbs.db": {},
    "keep.png": {},
    "dup1/same.png": {},
    "dup2/same.png": {},
  }, {}, { ignoredPrefixes: ["_cfg"] });
  assert.deepEqual(candidatePaths(result), ["dup1/same.png", "dup2/same.png", "keep.png"]);
  assert.equal(result.attachments, 3);
  assert.equal(result.warnings.duplicateNameCandidates, 2);
  assert.equal(result.candidates.find(item => item.path === "dup1/same.png").sameNameCount, 2);
  assert.equal(formatOrphanAttachmentList(result.candidates), "dup1/same.png\ndup2/same.png\nkeep.png");
  assert.equal(formatOrphanAttachmentList([{ path: "b.png" }, { path: "a.png" }, "c.png", "a.png"]), "a.png\nb.png\nc.png");
  assert.equal(formatOrphanAttachmentList([]), "");
}

// 6b. Cancel callback stops further file reads mid-scan (modal close on large vaults)
{
  let reads = 0;
  const spec = {
    "notes/a.md": {},
    "notes/b.md": {},
    "assets/keep.png": {},
    "assets/other.png": {},
  };
  const texts = {
    "notes/a.md": "![[assets/keep.png]]",
    "notes/b.md": "![[assets/other.png]]",
  };
  const result = await scanOrphanAttachments(
    filesFromSpec(spec, texts),
    async filePath => { reads++; return texts[filePath] ?? null; },
    { shouldCancel: () => reads >= 1 },
  );
  assert.equal(reads, 1, "cancel callback stops further file reads");
  assert.equal(result.sources, 1, "only sources read before cancel are counted");
  assert.deepEqual(candidatePaths(result), ["assets/other.png"], "unread sources' references are not counted");

  const full = await scanOrphanAttachments(
    filesFromSpec(spec, texts),
    async filePath => { reads++; return texts[filePath] ?? null; },
    { shouldCancel: () => false },
  );
  assert.equal(reads, 3, "cancel callback returning false reads every source");
  assert.deepEqual(candidatePaths(full), []);
}

// 7. Modal helpers: preview/locate and clipboard, rendered modal actions, no delete
{
  class Modal {
    constructor(app) {
      this.app = app;
      this.contentEl = new FakeEl("div");
      this.titleEl = new FakeEl("div");
      this.modalEl = new FakeEl("div");
    }
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  class TFile {
    constructor(filePath) { this.path = filePath; }
  }
  class FakeEl {
    constructor(tag = "div") {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.classes = new Set();
      this.attrs = new Map();
      this.text = "";
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.onclick = null;
      this.oninput = null;
    }
    apply(options = {}) {
      if (typeof options === "string") options = { cls: options };
      if (options.cls) for (const name of String(options.cls).split(/\s+/).filter(Boolean)) this.classes.add(name);
      if (options.text !== undefined) this.text = String(options.text);
      if (options.type) this.type = options.type;
      if (options.attr) for (const [key, value] of Object.entries(options.attr)) this.attrs.set(key, String(value));
    }
    append(child) { child.parentElement = this; this.children.push(child); return child; }
    createEl(tag, options = {}) {
      const el = new FakeEl(tag);
      el.apply(options);
      return this.append(el);
    }
    createDiv(options = {}) { return this.createEl("div", options); }
    createSpan(options = {}) { return this.createEl("span", options); }
    setText(value) { this.text = String(value); this.children = []; return this; }
    empty() { this.children = []; return this; }
    addClass(...names) { names.forEach(name => this.classes.add(name)); }
  }
  const notices = [];
  const clipboard = { writes: [], fail: false };
  const modal = loadTs("src/views/orphan-attachment-modal.ts", {
    obsidian: { Modal, TFile },
    "../i18n/lang": { $: (key, params) => params ? `${key}:${JSON.stringify(params)}` : key },
    "../lib/utils/helpers": {
      formatFileSize: size => `${size} B`,
      showSyncNotice: message => { notices.push(message); },
    },
    "../lib/utils/orphan_attachments": util,
  }, {
    navigator: {
      clipboard: {
        writeText: async text => {
          if (clipboard.fail) throw new Error("no clipboard");
          clipboard.writes.push(text);
        },
      },
    },
  });

  assert.match(read("src/views/orphan-attachment-modal.ts"), /scanOrphanAttachments/);
  assert.match(read("src/views/orphan-attachment-modal.ts"), /copyOrphanAttachmentList/);
  assert.match(read("src/views/orphan-attachment-modal.ts"), /revealVaultAttachment/);

  // copy helper: success, empty list and failure
  assert.equal(await modal.copyOrphanAttachmentList([{ path: "b.png" }, { path: "a.png" }]), true);
  assert.equal(clipboard.writes.at(-1), "a.png\nb.png");
  assert.equal(await modal.copyOrphanAttachmentList([]), false);
  clipboard.fail = true;
  assert.equal(await modal.copyOrphanAttachmentList([{ path: "a.png" }]), false);
  clipboard.fail = false;

  // preview/locate helper: missing, failed and success paths
  const opened = [];
  const revealed = [];
  const revealedLeaves = [];
  const file = new TFile("assets/a.png");
  let openFailure = false;
  const app = {
    vault: { getAbstractFileByPath: p => (p === "assets/a.png" ? file : null) },
    workspace: {
      getLeaf: () => ({ openFile: async target => { if (openFailure) throw new Error("cannot open"); opened.push(target.path); } }),
      getLeavesOfType: () => [{ view: { revealInFolder: target => revealed.push(target.path) } }],
      revealLeaf: async leaf => { revealedLeaves.push(leaf); },
    },
  };
  assert.equal(await modal.revealVaultAttachment(app, "assets/missing.png"), "missing");
  openFailure = true;
  assert.equal(await modal.revealVaultAttachment(app, "assets/a.png"), "failed");
  assert.equal(opened.length, 0);
  openFailure = false;
  assert.equal(await modal.revealVaultAttachment(app, "assets/a.png"), "ok");
  assert.deepEqual(opened, ["assets/a.png"]);
  assert.deepEqual(revealed, ["assets/a.png"]);
  assert.equal(revealedLeaves.length, 1);

  // rendered modal: scan -> locate button -> copy list button; rescan
  let listCalls = 0;
  const vaultData = new Map([
    ["notes/n.md", "![[keep.png]]"],
    ["notes/n2.md", "unrelated text without attachment mentions"],
    ["keep.png", ""],
    ["b.png", ""],
    ["a.png", ""],
  ]);
  const scanApp = {
    vault: {
      configDir: ".obsidian",
      getFiles: () => {
        listCalls++;
        return [...vaultData.keys()].map(p => ({ path: p, stat: { size: 1, mtime: 0 } }));
      },
      getAbstractFileByPath: p => (vaultData.has(p) ? new TFile(p) : null),
      cachedRead: async target => vaultData.get(target.path) ?? "",
    },
    workspace: {
      getLeaf: () => ({ openFile: async target => { opened.push(target.path); } }),
      getLeavesOfType: () => [{ view: { revealInFolder: target => revealed.push(target.path) } }],
      revealLeaf: async () => {},
    },
  };
  const view = new modal.OrphanAttachmentModal(scanApp, { app: scanApp });
  view.open();
  await flush();
  await flush();
  assert.equal(view.titleEl.text, "ui.orphans.title");
  assert.equal(listCalls, 1);
  const buttons = [];
  const collect = el => {
    if (el.tagName === "BUTTON") buttons.push(el);
    for (const child of el.children) collect(child);
  };
  collect(view.contentEl);
  const openButton = buttons.find(btn => btn.text === "ui.orphans.open");
  const copyButton = buttons.find(btn => btn.text === "ui.orphans.copy");
  const rescanButton = buttons.find(btn => btn.text === "ui.orphans.rescan");
  assert.ok(openButton && copyButton && rescanButton, "modal renders preview, copy and rescan actions");
  assert.ok(buttons.every(btn => !/delete|trash/i.test(btn.text)), "modal has no delete action");
  assert.equal(copyButton.disabled, false);
  openButton.onclick({ preventDefault() {}, stopPropagation() {} });
  await flush();
  assert.equal(opened.at(-1), "a.png", "preview & locate opens the candidate file");
  assert.equal(revealed.at(-1), "a.png", "preview & locate reveals the file in the explorer");
  clipboard.writes.length = 0;
  copyButton.onclick();
  await flush();
  assert.equal(clipboard.writes.at(-1), "a.png\nb.png", "copy list contains sorted candidate paths only");
  assert.ok(notices.some(message => message.startsWith("ui.orphans.copied_full:") && message.includes('"count":2')));
  rescanButton.onclick();
  await flush();
  await flush();
  assert.equal(listCalls, 2, "rescan re-reads the vault file list");

  // path filter hides non-matching rows (paired with .fns-cleanup-list label[hidden] in styles.css)
  const inputs = [];
  const collectInputs = el => {
    if (el.tagName === "INPUT") inputs.push(el);
    for (const child of el.children) collectInputs(child);
  };
  collectInputs(view.contentEl);
  const filter = inputs[0];
  assert.ok(filter, "filter input is rendered");
  const rows = [];
  const collectRows = el => {
    if (el.tagName === "LABEL") rows.push(el);
    for (const child of el.children) collectRows(child);
  };
  collectRows(view.contentEl);
  assert.equal(rows.length, 2, "candidate rows are rendered");
  const rowA = rows.find(row => row.children[0].children[0].text === "a.png");
  const rowB = rows.find(row => row.children[0].children[0].text === "b.png");
  assert.ok(rowA && rowB, "both candidate rows found");
  filter.value = "a.png";
  filter.oninput();
  assert.equal(rowA.hidden, false, "matching row stays visible");
  assert.equal(rowB.hidden, true, "non-matching row is hidden");
  filter.value = "";
  filter.oninput();
  assert.equal(rowB.hidden, false, "clearing the filter shows all rows again");

  // closing the modal mid-scan stops further file reads (large vaults)
  {
    let reads = 0;
    let resolveFirstRead;
    const firstRead = new Promise(resolve => { resolveFirstRead = resolve; });
    const closeApp = {
      vault: {
        configDir: ".obsidian",
        getFiles: () => [...vaultData.keys()].map(p => ({ path: p, stat: { size: 1, mtime: 0 } })),
        getAbstractFileByPath: p => (vaultData.has(p) ? new TFile(p) : null),
        cachedRead: async target => {
          reads++;
          if (target.path === "notes/n.md") await firstRead;
          return vaultData.get(target.path) ?? "";
        },
      },
      workspace: {
        getLeaf: () => ({ openFile: async () => {} }),
        getLeavesOfType: () => [{ view: { revealInFolder: () => {} } }],
        revealLeaf: async () => {},
      },
    };
    const closeView = new modal.OrphanAttachmentModal(closeApp, { app: closeApp });
    closeView.open();
    await flush();
    assert.equal(reads, 1, "first source read started");
    closeView.close();
    resolveFirstRead();
    await flush();
    await flush();
    assert.equal(reads, 1, "closing mid-scan stops further file reads");
    assert.equal(closeView.contentEl.children.length, 0, "cancelled scan does not render results");
  }

  // source invariants for the whole feature: no file mutation APIs
  const featureSources = [
    read("src/lib/utils/orphan_attachments.ts"),
    read("src/views/orphan-attachment-modal.ts"),
  ].join("\n");
  assert.doesNotMatch(featureSources, /trashFile|\.delete\(|\.remove\(|\.rename\(|removeFile|vault\.delete|vault\.remove|adapter\.remove|app\.openWithDefaultApp/);
  assert.match(featureSources, /never deletes|不会删除/);
}

// 8. Six locales and command entry
{
  const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts", "ru.ts"];
  const loadLocale = file => {
    const sourcePath = path.join(root, `src/i18n/locales/${file}`);
    const code = ts.transpileModule(read(`src/i18n/locales/${file}`), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: sourcePath,
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
    return module.exports.default;
  };
  const localeMaps = new Map(localeFiles.map(file => [file, loadLocale(file)]));
  const en = localeMaps.get("en.ts");
  const keys = Object.keys(en).filter(key => key.startsWith("ui.orphans.")).sort();
  assert.ok(keys.length >= 20, "expected the full orphan attachment key set");
  for (const required of [
    "ui.orphans.command", "ui.orphans.title", "ui.orphans.desc", "ui.orphans.summary",
    "ui.orphans.copy", "ui.orphans.open", "ui.orphans.rescan",
    "ui.orphans.warning_unreadable", "ui.orphans.warning_invalid_canvas",
  ]) {
    assert.ok(keys.includes(required), `missing required key ${required}`);
  }
  const placeholders = value => [...value.matchAll(/\$\{([^}]+)\}/g)].map(match => match[1].trim()).sort();
  const commands = new Set();
  for (const file of localeFiles) {
    const locale = localeMaps.get(file);
    for (const key of keys) {
      assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
      assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
      assert.deepEqual(placeholders(locale[key]), placeholders(en[key]), `${file}: placeholder mismatch for ${key}`);
    }
    commands.add(locale["ui.orphans.command"]);
  }
  assert.equal(commands.size, 6, "command title is localized in all six languages");

  // real lang.ts interpolation for every locale
  const sourceLang = ts.transpileModule(read("src/i18n/lang.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko", "ru"]) {
    const module = { exports: {} };
    const maps = {
      en: localeMaps.get("en.ts"),
      ja: localeMaps.get("ja.ts"),
      ko: localeMaps.get("ko.ts"),
      "zh-cn": localeMaps.get("zh-CN.ts"),
      "zh-tw": localeMaps.get("zh-TW.ts"),
      ru: localeMaps.get("ru.ts"),
    };
    vm.runInNewContext(sourceLang, {
      module,
      exports: module.exports,
      console,
      JSON,
      require: id => (id === "obsidian"
        ? { moment: { locale: () => localeName } }
        : { default: maps[id.split("/").pop().toLowerCase()] }),
    }, { filename: path.join(root, "src/i18n/lang.ts") });
    const $ = module.exports.$;
    const locale = maps[localeName];
    for (const key of ["ui.orphans.summary", "ui.orphans.copied_full", "ui.orphans.warning_unreadable",
      "ui.orphans.warning_invalid_canvas", "ui.orphans.warning_oversized",
      "ui.orphans.warning_ambiguous", "ui.orphans.warning_same_name"]) {
      const params = {
        attachments: 5, sources: 3, referenced: 2, candidates: 3, count: 4,
      };
      const expected = locale[key].replace(/\$\{([^}]+)\}/g, (_match, name) => String(params[name.trim()]));
      assert.equal($(key, params), expected, `${localeName}: interpolation failed for ${key}`);
    }
    assert.equal($("ui.orphans.command"), locale["ui.orphans.command"]);
  }

  // literal keys referenced by the modal and main.ts exist in all locales
  const sourceText = [
    read("src/views/orphan-attachment-modal.ts"),
    read("src/main.ts"),
  ].join("\n");
  const referenced = new Set([...sourceText.matchAll(/["'](ui\.orphans\.[A-Za-z0-9_]+)["']/g)].map(match => match[1]));
  assert.ok(referenced.size >= keys.length - 2, `sources reference nearly all keys: ${referenced.size}/${keys.length}`);
  for (const key of referenced) {
    assert.ok(keys.includes(key), `source references unknown key ${key}`);
    for (const file of localeFiles) assert.ok(localeMaps.get(file)[key]?.trim(), `${file}: ${key} missing`);
  }
  const mainSource = read("src/main.ts");
  assert.ok(mainSource.includes('id: "check-orphan-attachments"'), "command registered");
  assert.ok(mainSource.includes('name: $("ui.orphans.command")'), "command uses localized title");
  assert.ok(mainSource.includes("new OrphanAttachmentModal(this.app, this).open()"), "command opens the modal");
  assert.ok(mainSource.includes('import { OrphanAttachmentModal } from "./views/orphan-attachment-modal"'), "modal imported");
}

console.log("PASS: orphan attachment check (conservative references, preview/locate, copy list, six locales)");
