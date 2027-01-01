import { App, Component, MarkdownRenderer, Modal, moment, Notice, Platform, setIcon, TFile } from "obsidian";
import { EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, lineNumbers } from "@codemirror/view";
import { ConfirmModal } from "./confirm-modal";
import { selectedSourceText } from "./conflict-find";
import { planMerge } from "../lib/ui/merge_draft";
import { installMergeControls } from "./merge-controls";
import { createComparisonFind, findDecoration } from "./comparison-find";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { hashContent, hashContentAsync, showSyncNotice, dumpError } from "../lib/utils/helpers";
import { clearConflictBackupsForPath, readConflictBackups } from "../lib/sync/conflict_manager";
import { HttpApiService } from "../lib/api/http_api_service";
import { historyText } from "../lib/ui/history_text";

type ConflictResolveIntent = "local" | "remote" | "merged";

// Typed wrapper so moment() calls are not flagged as unsafe `any` access
// 带类型的包装，避免 moment() 调用被标记为不安全的 any 访问
const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

interface IconButtonOptions {
  cls?: string;
  text: string;
  icon: string;
  attr?: Record<string, string>;
}

/** 创建左侧带 Lucide 图标的按钮，返回按钮与可更新的标签节点 */
/** Create a button with a leading Lucide icon and return the button plus updatable label node */
function createIconButton(parent: HTMLElement, opts: IconButtonOptions): { btn: HTMLButtonElement; labelEl: HTMLSpanElement } {
  const btn = parent.createEl("button", { cls: opts.cls, attr: opts.attr });
  const iconEl = btn.createSpan({ cls: "fns-btn-icon", attr: { "aria-hidden": "true" } });
  setIcon(iconEl, opts.icon);
  const labelEl = btn.createSpan({ cls: "fns-btn-label", text: opts.text });
  return { btn, labelEl };
}

export interface HistorySide {
  id: number | "current";
  label: string;
  clientName?: string;
  mtime?: number;
  restore?: (close: () => void) => void;
}

interface HistoryComparison {
  path: string;
  local: HistorySide;
  remote: HistorySide;
  options: { id: HistorySide["id"]; label: string }[];
  load: (id: HistorySide["id"]) => Promise<{ content: string; side: HistorySide }>;
  focusSide?: "local" | "remote";
  initialPreviewMode?: PreviewMode;
}

export function formatComparisonTime(time?: number, now = Date.now()): string {
  if (!time || time < 0 || !Number.isFinite(new Date(time).getTime())) return $("ui.compare.unknown");
  const minutes = Math.max(0, Math.floor((now - time) / 60000));
  const unit = minutes < 60 ? "minute" : minutes < 1440 ? "hour" : minutes < 43200 ? "day" : "month";
  const scale = { minute: 1, hour: 60, day: 1440, month: 43200 };
  const relative = minutes === 0 ? $("ui.compare.now")
    : new Intl.RelativeTimeFormat(moment.locale().replace(/_/g, "-"), { numeric: "always" }).format(-Math.floor(minutes / scale[unit]), unit);
  return relative + " [" + safeMoment(time).format("YYYY-MM-DD HH:mm:ss") + "]";
}

type PreviewMode = "diff" | "rendered";

interface ConflictHunk {
  localLine: number;
  remoteLine: number;
  localDiffIdx: number;
  remoteDiffIdx: number;
}

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);

function isMarkdownPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return MARKDOWN_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

const setJumpLineEffect = StateEffect.define<number | null>();

function createLineHighlightExtension(diffLines: Set<number>) {
  const diffDeco = Decoration.line({ class: "fns-cm-diff-line" });
  const jumpDeco = Decoration.line({ class: "fns-cm-jump-line" });

  return StateField.define<DecorationSet>({
    create(state) {
      const builder = new RangeSetBuilder<Decoration>();
      const sorted = [...diffLines].filter(n => n >= 1 && n <= state.doc.lines).sort((a, b) => a - b);
      for (const lineNum of sorted) {
        builder.add(state.doc.line(lineNum).from, state.doc.line(lineNum).from, diffDeco);
      }
      return builder.finish();
    },
    update(deco, tr) {
      let jumpLine: number | null | undefined;
      for (const effect of tr.effects) {
        if (effect.is(setJumpLineEffect)) {
          jumpLine = effect.value;
        }
      }
      if (jumpLine === undefined && !tr.docChanged) return deco;
      const builder = new RangeSetBuilder<Decoration>();
      const lineSet = new Map<number, Decoration>();
      for (const n of diffLines) {
        if (n >= 1 && n <= tr.state.doc.lines) lineSet.set(n, diffDeco);
      }
      if (jumpLine !== null && jumpLine !== undefined && jumpLine >= 1 && jumpLine <= tr.state.doc.lines) {
        lineSet.set(jumpLine, jumpDeco);
      }
      for (const lineNum of [...lineSet.keys()].sort((a, b) => a - b)) {
        const lineFrom = tr.state.doc.line(lineNum).from;
        builder.add(lineFrom, lineFrom, lineSet.get(lineNum)!);
      }
      return builder.finish();
    },
    provide: f => EditorView.decorations.from(f),
  });
}

function createCodeMirrorTheme(readOnly: boolean) {
  return EditorView.theme({
    "&": {
      height: "100%",
      fontSize: "12.5px",
      backgroundColor: "var(--background-primary)",
      color: "var(--text-normal)",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--font-monospace)",
      lineHeight: "1.6",
    },
    ".cm-content": {
      padding: "8px 10px",
      caretColor: readOnly ? "transparent" : "var(--text-normal)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--background-secondary)",
      color: "var(--text-faint)",
      borderRight: "1px solid var(--background-modifier-border)",
      minWidth: "38px",
      userSelect: "none",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--background-modifier-hover)",
      color: "var(--text-normal)",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(var(--interactive-accent-rgb), 0.06)",
    },
    ".fns-cm-change": {
      backgroundColor: "var(--text-highlight-bg)",
    },
    ".cm-line.fns-cm-diff-line": {
      backgroundColor: "rgba(0, 180, 90, 0.12)",
    },
    ".cm-line.fns-cm-jump-line": {
      backgroundColor: "rgba(var(--interactive-accent-rgb), 0.22)",
      boxShadow: "inset 3px 0 0 var(--interactive-accent)",
    },
  });
}

/**
 * ConflictResolveModal provides a 3-column conflict resolution workspace with:
 * - Diff view + Rendered Preview (MarkdownRenderer for Markdown files, CodeMirror 6 EditorView for code files)
 * - Editable CodeMirror 6 merged editor with line numbers
 * - Automatic jump-to-first-problem-line on open, mode toggle, and mobile tab switch
 * - Clean responsive desktop & mobile layouts
 */
export class ConflictResolveModal extends Modal {
  private plugin: FastSync;
  private readonly account: { api: string; apiToken: string; vault: string };
  private file: TFile | null;
  private readonly path: string;
  private localContent: string;
  private expectedLocal: string;
  private serverContent: string;
  private baseContent: string;
  private serverHash: string;
  private isMarkdown: boolean;

  private mergedContent: string;
  private blocks?: ConflictBlocks;
  private mergedEditorView: EditorView | null = null;
  private localCodeView: EditorView | null = null;
  private remoteCodeView: EditorView | null = null;
  private editorContainerEl: HTMLElement | null = null;
  private renderComponent: Component | null = null;

  private previewMode: PreviewMode = "diff";
  private hunks: ConflictHunk[] = [];
  private activeHunkIdx: number = 0;
  private activeTabIdx: number = 0;
  private resolved: boolean = false;
  private resolveIntent: ConflictResolveIntent = "local";
  private find?: ReturnType<typeof createComparisonFind>;
  private intentEl?: HTMLElement;
  private mergeWarning?: HTMLElement;
  private editedDraft = false;
  private programmaticEditorUpdate = false;

  private localDiffScrollEl: HTMLDivElement | null = null;
  private remoteDiffScrollEl: HTMLDivElement | null = null;
  private localPreviewEl: HTMLDivElement | null = null;
  private remotePreviewEl: HTMLDivElement | null = null;
  private localRenderedReady = false;
  private remoteRenderedReady = false;

  private localDiffLines: DiffLine[] = [];
  private remoteDiffLines: DiffLine[] = [];
  private localChangedLineSet = new Set<number>();
  private remoteChangedLineSet = new Set<number>();
  private hunkLabelEl: HTMLElement | null = null;

  public static activePaths: Set<string> = new Set();

  static openHistory(plugin: FastSync, before: string, after: string, history: HistoryComparison) {
    new ConflictResolveModal(plugin.app, plugin, null, before, after, "", "", false, false, history).open();
  }

  constructor(
    app: App,
    plugin: FastSync,
    file: TFile | null,
    localContent: string,
    serverContent: string,
    baseContent: string,
    serverHash: string,
    private localUnreadable = false,
    private remoteUnreadable = false,
    private readonly history?: HistoryComparison,
    private readonly configuration?: { path: string; deleted: boolean; submit: (content: string, remote: boolean) => Promise<void> }
  ) {
    super(app);
    this.plugin = plugin;
    const { api, apiToken, vault } = plugin.settings;
    this.account = { api, apiToken, vault };
    this.file = file;
    this.path = configuration?.path ?? history?.path ?? file?.path ?? "";
    this.localContent = localContent;
    this.expectedLocal = localContent;
    this.serverContent = serverContent;
    this.baseContent = baseContent;
    this.serverHash = serverHash;
    this.mergedContent = localUnreadable && !remoteUnreadable ? serverContent : localContent;
    if (localUnreadable && !remoteUnreadable) this.resolveIntent = "remote";
    this.isMarkdown = !configuration && isMarkdownPath(this.path);
  }

  private readonly loading = new AbortController();

  async onOpen() {
    if (!this.history) ConflictResolveModal.activePaths.add(this.path);
    this.renderComponent = new Component();
    this.renderComponent.load();

    this.containerEl.addClass("note-history-modal");
    this.modalEl.addClass("conflict-resolve-modal");
    if (this.history) this.modalEl.addClass("is-history-compare");

    const { contentEl, titleEl } = this;
    titleEl.empty();
    if (this.history) {
      // 返回上一层历史记录视图（本窗口叠在历史窗口之上，关闭即返回）
      // Back to the history view underneath; this modal is stacked above it.
      const back = titleEl.createEl("button", {
        cls: "history-compare-back clickable-icon",
        attr: { type: "button", "aria-label": $("ui.history.back"), title: $("ui.history.back") },
      });
      setIcon(back, "arrow-left");
      back.addEventListener("click", () => this.close());

      // 移动端原生风格返回按钮：与弹窗关闭按钮同款圆形悬浮按钮，由 CSS 只在移动端显示
      // Native-style mobile back button: mirrors the modal close button; CSS shows it on mobile only
      const nativeBack = this.modalEl.createEl("button", {
        cls: "modal-header-button mod-raised clickable-icon mod-start history-compare-native-back",
        attr: { type: "button", "aria-label": $("ui.history.back"), title: $("ui.history.back") },
      });
      setIcon(nativeBack, "arrow-left");
      nativeBack.addEventListener("click", () => this.close());
    }
    setIcon(titleEl.createSpan({ cls: "title-prefix", attr: { "aria-hidden": "true" } }), this.history ? "history" : "git-merge");
    titleEl.createSpan({
      cls: "conflict-title-main",
      text: this.history ? $("ui.history.compare") : $("ui.conflict.modal_title"),
    });
    titleEl.createSpan({
      cls: "title-path",
      text: this.path,
      attr: { title: this.path },
    });
    if (this.path) {
      // 移动端标题只展示文件名 / Mobile header shows the file name only
      titleEl.addClass("has-file-title");
      const fileName = this.path.split(/[\\/]/).pop() || this.path;
      titleEl.createSpan({ cls: "title-path title-file-mobile", text: fileName, attr: { title: this.path } });
    }

    const container = contentEl.createDiv({ cls: "conflict-resolve-container" });
    const hasUnreadableSide = this.localUnreadable || this.remoteUnreadable;
    if (hasUnreadableSide) {
      container.createDiv({ cls: "conflict-unreadable-banner", text: $("ui.conflict.read_warning"), attr: { role: "alert" } });
    }

    // Use a bounded document for both the preview and the editor. No large
    // strings are expanded into individual DOM nodes or CodeMirror lines.
    if (hasUnreadableSide) {
      this.localDiffLines = this.localUnreadable ? [] : computeDiffLines(this.baseContent || "", this.localContent);
      this.remoteDiffLines = this.remoteUnreadable ? [] : computeDiffLines(this.baseContent || "", this.serverContent);
      this.hunks = [];
    } else if (needsBlocks(this.localContent, this.serverContent, this.baseContent) ||
        (this.localContent !== this.serverContent && this.localContent.replace(/\r\n/g, "\n") === this.serverContent.replace(/\r\n/g, "\n"))) {
      const status = container.createDiv({ attr: { role: "status" } });
      setIcon(status.createSpan({ cls: "fns-btn-loader" }), "loader-2");
      status.createSpan({ text: $("ui.compare.loading_sections") });
      const blocks = await ConflictBlocks.create(this.localContent, this.serverContent, this.loading.signal);
      if (!blocks || this.loading.signal.aborted) return;
      this.blocks = blocks;
      status.remove();
      this.hunks = this.blocks.changes.map(i => ({
        localLine: i + 1, remoteLine: i + 1, localDiffIdx: 0, remoteDiffIdx: 0,
      }));
    } else if (this.history) {
      const { left, right, hunks } = historyRows(this.localContent, this.serverContent);
      this.localDiffLines = left;
      this.remoteDiffLines = right;
      this.hunks = hunks;
    } else {
      this.localDiffLines = computeDiffLines(this.baseContent || "", this.localContent);
      this.remoteDiffLines = computeDiffLines(this.baseContent || "", this.serverContent);
      this.hunks = computeConflictHunks(this.localContent, this.serverContent, this.localDiffLines, this.remoteDiffLines);
    }
    this.localChangedLineSet = collectChangedLines(this.localDiffLines, this.hunks.map(h => h.localLine));
    this.remoteChangedLineSet = collectChangedLines(this.remoteDiffLines, this.hunks.map(h => h.remoteLine));

    // Top unified toolbar: Hunk Navigator + View Mode Switcher (Diff vs Markdown / Code)
    const toolbar = container.createDiv({ cls: "conflict-resolve-toolbar" });
    const navGroup = toolbar.createDiv({ cls: "conflict-hunk-nav" });

    const prevBtn = navGroup.createEl("button", {
      cls: "conflict-nav-btn clickable-icon",
      attr: { type: "button", title: $("ui.compare.previous_diff"), "aria-label": $("ui.compare.previous_diff") },
    });
    setIcon(prevBtn, "chevron-up");

    this.hunkLabelEl = navGroup.createSpan({ cls: "conflict-hunk-label" });

    const nextBtn = navGroup.createEl("button", {
      cls: "conflict-nav-btn clickable-icon",
      attr: { type: "button", title: $("ui.compare.next_diff"), "aria-label": $("ui.compare.next_diff") },
    });
    setIcon(nextBtn, "chevron-down");

    prevBtn.addEventListener("click", () => this.stepHunk(-1));
    nextBtn.addEventListener("click", () => this.stepHunk(1));
    if (this.hunks.length === 0) {
      prevBtn.disabled = true;
      nextBtn.disabled = true;
    }

    if (!Platform.isMobile) {
      this.find = createComparisonFind(toolbar, () => {
        const panes = this.previewMode === "diff"
          ? [this.localDiffScrollEl, this.remoteDiffScrollEl]
          : [this.localCodeView ?? this.localPreviewEl, this.remoteCodeView ?? this.remotePreviewEl];
        return [...panes, this.mergedEditorView];
      }, {
        find: this.blocks ? $("ui.compare.section") : $("ui.compare.find"),
        previous: $("ui.compare.prev"), next: $("ui.compare.next"),
      });
      this.scope.register(["Mod"], "f", () => {
        if (toolbar.querySelector<HTMLElement>(".conflict-find")?.offsetWidth) {
          this.find?.focus();
          return false;
        }
      });
    }

    const mergeGroup = !this.history && !Platform.isMobile ? toolbar.createDiv({ cls: "conflict-merge-tools" }) : null;
    let activateDiff = () => {};
    let setActiveTab: (idx: number) => void = () => {};
    if (this.blocks) {
      toolbar.createSpan({ text: this.history ? $("ui.compare.sections") : $("ui.compare.edit_sections") });
    } else {
      this.previewMode = this.history?.initialPreviewMode ?? "diff";
      const modeGroup = toolbar.createDiv({ cls: "conflict-mode-switch" });
      const diffModeBtn = createIconButton(modeGroup, {
        cls: this.previewMode === "diff" ? "conflict-mode-btn is-active" : "conflict-mode-btn",
        text: $("ui.history.mode_diff"),
        icon: "git-compare",
        attr: { type: "button" },
      }).btn;
      const renderModeBtn = createIconButton(modeGroup, {
        cls: this.previewMode === "rendered" ? "conflict-mode-btn is-active" : "conflict-mode-btn",
        text: this.isMarkdown ? $("ui.history.mode_markdown") : $("ui.history.mode_code"),
        icon: this.isMarkdown ? "file-text" : "code",
        attr: { type: "button" },
      }).btn;

      diffModeBtn.setAttribute("aria-pressed", String(this.previewMode === "diff"));
      renderModeBtn.setAttribute("aria-pressed", String(this.previewMode === "rendered"));
      const setPreviewMode = (mode: PreviewMode) => {
        if (this.previewMode === mode) {
          this.jumpToActiveHunk();
          return;
        }
        this.previewMode = mode;
        diffModeBtn.setAttribute("aria-pressed", String(mode === "diff"));
        renderModeBtn.setAttribute("aria-pressed", String(mode === "rendered"));
        diffModeBtn.toggleClass("is-active", mode === "diff");
        renderModeBtn.toggleClass("is-active", mode === "rendered");
        // On narrow screens, if user is on the Merged tab and toggles Diff/Preview, switch to Local tab so preview is visible
        if (window.innerWidth <= 960 && this.activeTabIdx === 2) {
          setActiveTab(0);
        }
        this.applyPreviewMode();
      };
      activateDiff = () => setPreviewMode("diff");
      diffModeBtn.addEventListener("click", activateDiff);
      renderModeBtn.addEventListener("click", () => setPreviewMode("rendered"));
    }

    // Mobile & narrow-desktop tab bar
    const tabBar = container.createDiv({
      cls: "conflict-resolve-tab-bar",
      attr: { role: "tablist", "aria-label": $("ui.compare.tabs") },
    });
    const diffWrap = container.createDiv({ cls: "conflict-resolve-diff-wrap" });

    // Column 1: Local Version (Diff + Rendered Preview)
    const localCol = this.createCompareColumn(
      diffWrap,
      "local",
      $("ui.conflict.local_title") || "本地版本",
      this.localDiffLines,
      $("ui.conflict.use_local") || "使用本地→",
      () => this.replaceDraft(this.localContent, "local"),
      true,
      this.localUnreadable,
      !this.localContent
    );
    this.localDiffScrollEl = localCol.diffScrollEl;
    this.localPreviewEl = localCol.previewEl;

    // Column 2: Remote Version (Diff + Rendered Preview)
    const remoteCol = this.createCompareColumn(
      diffWrap,
      "remote",
      this.configuration?.deleted ? $("ui.conflict.config_deleted") : $("ui.conflict.server_title"),
      this.remoteDiffLines,
      this.configuration?.deleted ? $("ui.conflict.accept_delete") : $("ui.conflict.use_remote") || "使用远端→",
      () => this.replaceDraft(this.serverContent, "remote"),
      true,
      this.remoteUnreadable,
      !this.serverContent
    );
    this.remoteDiffScrollEl = remoteCol.diffScrollEl;
    this.remotePreviewEl = remoteCol.previewEl;

    // Column 3: Merged Content Editor (CodeMirror 6)
    if (!this.history) this.createEditorColumn(diffWrap);
    if (mergeGroup) this.setupMergeTools(mergeGroup, activateDiff);
    this.renderBlock();

    // Tab switching (mobile / narrow screens)
    const colEls = Array.from(diffWrap.children) as HTMLElement[];
    colEls.forEach((col) => col.setAttribute("role", "tabpanel"));
    const tabLabels = this.history ? [this.history.local.label, this.history.remote.label] : [
      $("ui.compare.local"),
      $("ui.compare.remote"),
      $("ui.compare.merged"),
    ];
    const tabBtns: HTMLElement[] = [];

    setActiveTab = (idx: number) => {
      this.activeTabIdx = idx;
      tabBtns.forEach((btn, i) => {
        btn.toggleClass("is-active", i === idx);
        btn.setAttribute("aria-selected", String(i === idx));
      });
      colEls.forEach((col, i) => col.toggleClass("tab-active", i === idx));
      window.requestAnimationFrame(() => this.jumpToActiveHunk());
    };

    tabLabels.forEach((label, idx) => {
      const btn = tabBar.createEl("button", {
        text: label,
        cls: "conflict-tab-btn",
        attr: { type: "button", role: "tab", "aria-selected": "false" },
      });
      tabBtns.push(btn);
      btn.addEventListener("click", () => setActiveTab(idx));
    });

    // Default to Local Version on narrow/mobile screens so user immediately inspects the problem line
    setActiveTab(this.history?.focusSide === "remote" ? 1 : 0);
    if (this.history?.focusSide) {
      diffWrap.querySelector<HTMLSelectElement>(`.conflict-col-${this.history.focusSide} .history-version-select`)?.focus();
    }

    // Synchronized scrolling between Local & Remote diff columns
    this.bindDiffScrollSync();

    this.updateHunkLabel();
    if (!this.blocks && this.previewMode === "rendered") {
      this.applyPreviewMode();
    }
    if (this.history) return;


    const saved = this.plugin.configConflicts.getDraft(this.path);
    if (saved) {
      const matches = saved.local === this.expectedLocal && saved.remote === this.serverContent &&
        saved.base === this.baseContent && saved.configuration === !!this.configuration &&
        saved.deleted === !!this.configuration?.deleted && !this.localUnreadable && !this.remoteUnreadable;
      if (matches && this.blocks && saved.parts?.length === this.blocks.parts.length) {
        const parts = saved.parts;
        this.blocks.parts.forEach((part, i) => { part.merged = parts[i]; });
        this.setIntent(saved.intent);
        this.renderBlock();
      } else if (matches && !this.blocks) {
        this.setMergedContent(saved.content, false, saved.intent);
      } else {
        // Never turn a previous remote selection into acceptance of a new deletion.
        const previous = container.createEl("textarea", { attr: { "aria-label": $("ui.conflict.review") } });
        previous.readOnly = true;
        previous.value = saved.content;
      }
      container.createDiv({ text: $("ui.conflict.review"), attr: { role: "status" } });
    }

    // Bottom Actions Bar
    const actionEl = container.createDiv({ cls: "conflict-resolve-actions" });

    const cancelBtn = createIconButton(actionEl, {
      text: $("ui.button.cancel"),
      icon: "x",
      attr: { type: "button" },
    }).btn;
    cancelBtn.addEventListener("click", () => this.close());

    const resolveBtn = createIconButton(actionEl, {
      text: $("ui.conflict.menu_item"),
      icon: "check",
      cls: "mod-cta",
      attr: { type: "button" },
    }).btn;

    const resetBusy = (loaderSpan: HTMLElement) => {
      this.resolved = false;
      loaderSpan.remove();
      resolveBtn.disabled = false;
      cancelBtn.disabled = false;
    };

    const offline = () => !this.plugin.websocket?.isAuth || !this.plugin.websocket.isConnected();
    const remember = (content: string) => {
      if (!this.inScope() || !this.plugin.configConflicts.rememberDraft(this.path, {
        configuration: !!this.configuration, deleted: !!this.configuration?.deleted,
        local: this.expectedLocal, remote: this.serverContent, base: this.baseContent,
        intent: this.resolveIntent, parts: this.blocks?.parts.map(part => part.merged), content,
      })) return false;
      showSyncNotice($("ui.conflict.session"), 7000);
      this.close();
      return true;
    };

    const handleResolve = async () => {
      if (this.resolved) return;
      if ((this.localUnreadable || this.remoteUnreadable) && !this.editedDraft && !this.getMergedContent().trim()) {
        new Notice($("ui.conflict.read_warning"));
        return;
      }

      this.resolved = true;
      resolveBtn.disabled = true;
      cancelBtn.disabled = true;

      const loaderSpan = resolveBtn.createSpan({ cls: "fns-btn-loader" });
      setIcon(loaderSpan, "loader-2");
      resolveBtn.prepend(loaderSpan);

      try {
        const finalContent = this.getMergedContent();
        if ((this.blocks || this.configuration) && /\.json$/i.test(this.path) &&
            finalContent !== this.localContent && finalContent !== this.serverContent) {
          try { JSON.parse(finalContent); }
          catch {
            showSyncNotice($("ui.compare.invalid_json"), 4000);
            resetBusy(loaderSpan);
            return;
          }
        }
        if (offline() && remember(finalContent)) return;
        if (this.configuration) {
          if (!this.inScope()) throw Error("Account changed");
          await this.configuration.submit(finalContent, this.resolveIntent === "remote" && finalContent === this.serverContent);
        } else await this.commitNote(finalContent);
        this.close();
      } catch (err) {
        if (offline() && remember(this.getMergedContent())) return;
        dumpError("Failed to resolve conflict:", err);
        showSyncNotice($("ui.conflict.action_failed"), 4000);
        resetBusy(loaderSpan);
      }
    };
    resolveBtn.addEventListener("click", () => {
      void handleResolve();
    });

    // Immediately jump to the first problem line once DOM layout settles
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        this.jumpToActiveHunk();
      });
    });
  }

  // A history row alone is insufficient to attribute a conflict to a device.
  // 历史列表仅提供线索，须核实版本、时间及正文后才显示设备。
  private async showRemoteOrigin(display: (name: string) => void, setTime: (time: number) => void) {
    if (!this.inScope() || !this.serverHash) return;
    const service = new HttpApiService(this.plugin);
    try {
      const { list } = await service.getNoteHistoryList(this.path, 1, 1);
      const row = list[0];
      if (!this.inScope() || !row?.clientName?.trim() || row.path !== this.path) return;
      const time = Date.parse(row.createdAt);
      if (!Number.isFinite(time)) return;
      const detail = await service.getNoteHistoryDetail(row.id);
      if (!this.inScope() || detail.path !== this.path || detail.id !== row.id ||
          detail.vaultId !== row.vaultId || detail.version !== row.version ||
          detail.createdAt !== row.createdAt || detail.clientName !== row.clientName || historyText(detail, "after") !== this.serverContent) return;
      display(row.clientName.trim());
      setTime(time);
    } catch (error) {
      dumpError("Could not verify conflict origin", error);
    }
  }

  private inScope = () => !this.loading.signal.aborted &&
    this.plugin.settings.api === this.account.api && this.plugin.settings.vault === this.account.vault &&
    this.plugin.settings.apiToken === this.account.apiToken;

  // Re-check the account, conflict and note before saving a long-lived draft.
  // 等待上传名额后再检查账户、冲突与本地内容，避免覆盖用户期间的编辑。
  private async commitNote(content: string) {
    const { path, file, plugin } = this;
    const valid = () => this.inScope() && !plugin.settings.readonlySyncEnabled &&
      plugin.websocket.isAuth && plugin.websocket.isConnected() &&
      plugin.syncState.conflictedPaths.has(path) && this.app.vault.getFileByPath(path) === file;
    if (!file || !valid() || !await plugin.concurrencyLimiter.waitForSlot(path)) throw new Error("Conflict unavailable");
    let sent = false;
    try {
      const contentHash = await hashContentAsync(content);
      const backup = await readConflictBackups(plugin, path);
      if (!valid() || (backup.remoteContent && backup.remoteContent !== this.serverContent) ||
          (backup.baseContent && backup.baseContent !== this.baseContent)) throw new Error("Conflict changed");
      await this.app.vault.process(file, current => {
        if (!valid() || current !== this.expectedLocal) throw new Error("Note changed");
        return content;
      });

      this.expectedLocal = content;
      if (!valid()) throw new Error("Session changed");
      await plugin.websocket.SendMessage("NoteModify", {
        vault: this.account.vault, path, pathHash: hashContent(path), baseHash: this.serverHash,
        content, contentHash, ctime: file.stat.ctime, mtime: file.stat.mtime, isConflictResolved: true,
      }, undefined, () => { sent = true; });
      if (!sent || !valid()) throw new Error("Note was not submitted in this session");
      plugin.menuManager.removeConflictedPath(path);
      await clearConflictBackupsForPath(plugin, path).catch(error => dumpError("Failed to remove conflict backups", error));
    } finally {
      if (!sent) plugin.concurrencyLimiter.releaseSlot(path);
    }
  }

  private getMergedContent(): string {
    if (this.blocks) return this.blocks.join();
    // CodeMirror normalizes line endings. Keep the exact selected version until edited.
    return this.mergedContent;
  }

  private setupMergeTools(group: HTMLElement, activateDiff: () => void) {
    if (this.blocks || !this.isMarkdown ||
        [this.localContent, this.serverContent, this.baseContent].some(text => text.split(/\r\n|\r|\n/).length > 1000)) {
      group.createSpan({ text: this.blocks ? $("ui.compare.section_only") : $("ui.compare.manual_only") });
      return;
    }
    const plan = planMerge(this.baseContent, this.localContent, this.serverContent);
    const hint = group.parentElement?.createDiv({ cls: "conflict-pick-hint", text: $("ui.compare.pick_hint") });
    installMergeControls(group, plan, (side, line, deletion) => {
      const lines = side === "local" ? this.localDiffLines : this.remoteDiffLines;
      const pane = side === "local" ? this.localDiffScrollEl : this.remoteDiffScrollEl;
      let idx = lines.findIndex(row => row.lineNumber === line);
      if (idx < 0) idx = lines.length;
      if (deletion) while (idx && lines[idx - 1].type === "delete") idx--;
      return pane?.children[Math.min(idx, lines.length - 1)] as HTMLElement | undefined;
    }, enabled => {
      if (hint) hint.hidden = !enabled;
      this.modalEl.toggleClass("is-selective", enabled);
      if (enabled) activateDiff();
    }, ({ content }, reviewLines) => {
      this.replaceDraft(content, "merged", reviewLines);
    });
  }

  private replaceDraft(content: string, intent: ConflictResolveIntent, reviewLines: string[] = []) {
    const apply = () => {
      if (this.loading.signal.aborted || this.resolved) return;
      this.editedDraft = false;
      this.setMergedContent(content, true, intent);
      const warnings: string[] = [];
      if (intent === "merged" && !this.baseContent) warnings.push($("ui.compare.no_base"));
      if (reviewLines.length) warnings.push($("ui.compare.review", { count: reviewLines.length }) + " " + reviewLines.join(", "));
      this.mergeWarning?.setText(warnings.join(" · "));
    };
    if (this.editedDraft && (this.blocks || content !== this.mergedContent)) {
      new ConfirmModal(this.app, $("ui.compare.replace_title"), $("ui.compare.replace_desc"), apply).open();
    } else apply();
  }

  private setIntent(intent: ConflictResolveIntent) {
    this.resolveIntent = intent;
    this.intentEl?.setText(intent === "local" ? $("ui.compare.local") :
      intent === "remote" ? $("ui.compare.remote") : $("ui.compare.merged"));
    for (const side of ["local", "remote"]) {
      const btn = this.contentEl.querySelector(".conflict-col-" + side + " .conflict-use-btn");
      btn?.setAttribute("aria-pressed", String(intent === side));
    }
    // CodeMirror disallows dispatching decorations inside its update callback.
    queueMicrotask(() => this.find?.refresh(false));
  }

  private setMergedContent(content: string, flash = false, intent: ConflictResolveIntent = "merged"): void {
    this.setIntent(intent);
    if (this.blocks) {
      this.blocks.reset(intent === "remote");
      this.renderBlock();
      if (flash) this.triggerFlashEffect();
      return;
    }
    if (this.mergedEditorView) {
      this.programmaticEditorUpdate = true;
      try {
        this.mergedEditorView.dispatch({
          changes: { from: 0, to: this.mergedEditorView.state.doc.length, insert: content },
        });
      } finally {
        this.programmaticEditorUpdate = false;
      }
    }
    this.mergedContent = content;
    if (flash) this.triggerFlashEffect();
  }

  private renderBlock(): void {
    const blocks = this.blocks;
    if (!blocks) return;
    blocks.index = blocks.changes[this.activeHunkIdx] ?? 0;
    const { local, remote } = blocks.parts[blocks.index];
    const render = (pane: HTMLElement | null, value: string, other: string) => {
      if (!pane) return;
      pane.empty();
      const { start, end } = changedRange(value, other);
      const row = pane.createDiv({ cls: "history-detail-line" });
      const text = row.createDiv({ cls: "line-content" });
      text.createSpan({ text: value.slice(0, start) });
      const changed = value.slice(start, end);
      const mark = text.createEl("mark", { text: changed.replace(/\r/g, "␍").replace(/\n/g, "↵\n") || (value === other ? "" : "∅") });
      text.createSpan({ text: value.slice(end) });
      pane.scrollTop = Math.max(0, mark.offsetTop - pane.clientHeight / 3);
    };
    render(this.localDiffScrollEl, local, remote);
    render(this.remoteDiffScrollEl, remote, local);
    this.loadBlock();
  }

  private loadBlock(): void {
    const view = this.mergedEditorView;
    const blocks = this.blocks;
    if (!view || !blocks) return;
    const value = blocks.value;
    const pos = changedRange(value, value === blocks.parts[blocks.index].local
      ? blocks.parts[blocks.index].remote : blocks.parts[blocks.index].local).start;
    const anchor = value.slice(0, pos).replace(/\r\n|\r/g, "\n").length;
    this.programmaticEditorUpdate = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        selection: { anchor }, scrollIntoView: true,
      });
    } finally {
      this.programmaticEditorUpdate = false;
    }
    // Programmatic navigation must not normalize mixed line endings.
    blocks.value = value;
  }

  private updateHunkLabel(): void {
    if (!this.hunkLabelEl) return;
    if (this.hunks.length === 0) {
      this.hunkLabelEl.setText($("ui.compare.no_diffs"));
      return;
    }
    if (this.blocks) {
      this.hunkLabelEl.setText(`${$("ui.compare.part")} ${this.activeHunkIdx + 1}/${this.hunks.length}`);
      return;
    }
    const h = this.hunks[this.activeHunkIdx] ?? this.hunks[0];
    this.hunkLabelEl.setText(`${$("ui.history.mode_diff")} ${this.activeHunkIdx + 1}/${this.hunks.length} · L${h.localLine}`);
  }

  private stepHunk(delta: number): void {
    if (this.hunks.length === 0) return;
    this.activeHunkIdx = (this.activeHunkIdx + delta + this.hunks.length) % this.hunks.length;
    this.updateHunkLabel();
    this.renderBlock();
    this.find?.refresh(false);
    this.jumpToActiveHunk();
  }

  private applyPreviewMode(): void {
    const showRendered = this.previewMode === "rendered";
    this.localDiffScrollEl?.toggleClass("fns-is-hidden", showRendered);
    this.remoteDiffScrollEl?.toggleClass("fns-is-hidden", showRendered);
    this.localPreviewEl?.toggleClass("fns-is-hidden", !showRendered);
    this.remotePreviewEl?.toggleClass("fns-is-hidden", !showRendered);

    const update = () => window.requestAnimationFrame(() => {
      if (this.loading.signal.aborted) return;
      this.jumpToActiveHunk();
      this.find?.refresh(false);
    });
    if (showRendered) void this.ensureRenderedPreviews().then(update);
    else update();
  }

  private async ensureRenderedPreviews(): Promise<void> {
    if (this.isMarkdown) {
      const tasks: Promise<void>[] = [];
      if (!this.localRenderedReady && this.localPreviewEl && this.renderComponent) {
        this.localRenderedReady = true;
        this.localPreviewEl.empty();
        this.localPreviewEl.addClass("markdown-preview-view", "markdown-rendered", "conflict-md-preview");
        const annotatedLocal = injectMarkdownAnchors(this.localContent, this.hunks.map((h, i) => ({ idx: i, line: h.localLine })));
        tasks.push(MarkdownRenderer.render(this.app, annotatedLocal, this.localPreviewEl, this.path, this.renderComponent));
      }
      if (!this.remoteRenderedReady && this.remotePreviewEl && this.renderComponent) {
        this.remoteRenderedReady = true;
        this.remotePreviewEl.empty();
        this.remotePreviewEl.addClass("markdown-preview-view", "markdown-rendered", "conflict-md-preview");
        const annotatedRemote = injectMarkdownAnchors(this.serverContent, this.hunks.map((h, i) => ({ idx: i, line: h.remoteLine })));
        tasks.push(MarkdownRenderer.render(this.app, annotatedRemote, this.remotePreviewEl, this.path, this.renderComponent));
      }
      await Promise.all(tasks);
    } else {
      if (!this.localRenderedReady && this.localPreviewEl) {
        this.localRenderedReady = true;
        this.localPreviewEl.empty();
        this.localPreviewEl.addClass("conflict-code-preview");
        this.localCodeView = this.mountCodeMirror(this.localPreviewEl, this.localContent, true, this.localChangedLineSet);
      }
      if (!this.remoteRenderedReady && this.remotePreviewEl) {
        this.remoteRenderedReady = true;
        this.remotePreviewEl.empty();
        this.remotePreviewEl.addClass("conflict-code-preview");
        this.remoteCodeView = this.mountCodeMirror(this.remotePreviewEl, this.serverContent, true, this.remoteChangedLineSet);
      }
    }
  }

  private mountCodeMirror(
    parent: HTMLElement,
    doc: string,
    readOnly: boolean,
    diffLines: Set<number>,
    onChange?: (val: string) => void,
    highlight?: { from: number; to: number }
  ): EditorView {
    const extensions = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      EditorView.lineWrapping,
      createCodeMirrorTheme(readOnly),
      createLineHighlightExtension(diffLines),
      findDecoration,
    ];
    if (highlight && highlight.to > highlight.from) {
      extensions.push(EditorView.decorations.of(Decoration.set([
        Decoration.mark({ class: "fns-cm-change" }).range(highlight.from, highlight.to),
      ])));
    }
    if (readOnly) {
      extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    } else {
      extensions.push(drawSelection());
      if (onChange) {
        extensions.push(EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange(update.state.doc.toString());
        }));
      }
    }
    return new EditorView({
      state: EditorState.create({ doc, extensions }),
      parent,
    });
  }

  private scrollCodeMirrorToLine(view: EditorView | null, lineNumber: number): void {
    if (!view || lineNumber < 1) return;
    const clamped = Math.min(lineNumber, view.state.doc.lines);
    const apply = () => {
      if (!view.dom.isConnected) return;
      const line = view.state.doc.line(clamped);
      view.dispatch({
        effects: [
          setJumpLineEffect.of(clamped),
          EditorView.scrollIntoView(line.from, { y: "center" }),
        ],
      });
    };
    apply();
    window.setTimeout(apply, 60);
  }

  private scrollDiffContainerToIndex(container: HTMLDivElement | null, idx: number): void {
    if (!container || idx < 0 || idx >= container.children.length) return;
    container.querySelectorAll(".fns-diff-jump-active").forEach(el => el.removeClass("fns-diff-jump-active"));
    const target = container.children[idx] as HTMLElement;
    if (!target) return;
    target.addClass("fns-diff-jump-active");
    target.scrollIntoView({ block: "center", behavior: "auto" });
  }

  private scrollMarkdownPreviewToHunk(
    container: HTMLDivElement | null,
    hunkIdx: number,
    side: "local" | "remote" = container === this.remotePreviewEl ? "remote" : "local",
  ): void {
    if (!container) return;
    container.querySelectorAll(".fns-md-diff-target").forEach(el => el.removeClass("fns-md-diff-target"));
    const anchor = container.querySelector<HTMLElement>(`[data-fns-diff-hunk="${hunkIdx}"]`);
    if (anchor) {
      const highlightBlock = anchor.closest<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr");
      (highlightBlock || anchor).addClass("fns-md-diff-target");
      anchor.scrollIntoView({ block: "center", behavior: "auto" });
      return;
    }
    // Fallback proportional scroll by line ratio when anchor is inside frontmatter or a code fence
    const hunk = this.hunks[hunkIdx];
    const content = side === "remote" ? this.serverContent : this.localContent;
    const targetLine = side === "remote" ? hunk?.remoteLine : hunk?.localLine;
    const totalLines = Math.max(1, content.split(/\r\n|\r|\n/).length);
    if (hunk && targetLine !== undefined && container.scrollHeight > container.clientHeight) {
      const ratio = Math.max(0, Math.min(1, (targetLine - 1) / totalLines));
      container.scrollTop = Math.max(0, Math.floor(ratio * (container.scrollHeight - container.clientHeight)));
    }
  }

  /**
   * Immediately jumps Local, Remote, and Merged views to the active conflict problem line.
   */
  private jumpToActiveHunk(): void {
    if (this.blocks) return;
    if (this.hunks.length === 0) return;
    const hunk = this.hunks[this.activeHunkIdx] ?? this.hunks[0];
    if (!hunk) return;

    if (this.previewMode === "diff") {
      this.scrollDiffContainerToIndex(this.localDiffScrollEl, hunk.localDiffIdx);
      this.scrollDiffContainerToIndex(this.remoteDiffScrollEl, hunk.remoteDiffIdx);
    } else if (this.isMarkdown) {
      this.scrollMarkdownPreviewToHunk(this.localPreviewEl, this.activeHunkIdx, "local");
      this.scrollMarkdownPreviewToHunk(this.remotePreviewEl, this.activeHunkIdx, "remote");
    } else {
      this.scrollCodeMirrorToLine(this.localCodeView, hunk.localLine);
      this.scrollCodeMirrorToLine(this.remoteCodeView, hunk.remoteLine);
    }

    this.scrollCodeMirrorToLine(this.mergedEditorView, hunk.localLine);
  }

  private bindDiffScrollSync(): void {
    const localScrollEl = this.localDiffScrollEl;
    const remoteScrollEl = this.remoteDiffScrollEl;
    if (!localScrollEl || !remoteScrollEl) return;

    let activeSource: HTMLElement | null = null;
    const lock = (el: HTMLElement) => () => { activeSource = el; };
    localScrollEl.addEventListener("mouseenter", lock(localScrollEl));
    localScrollEl.addEventListener("touchstart", lock(localScrollEl), { passive: true });
    remoteScrollEl.addEventListener("mouseenter", lock(remoteScrollEl));
    remoteScrollEl.addEventListener("touchstart", lock(remoteScrollEl), { passive: true });

    const getVisibleIdx = (container: HTMLDivElement): number => {
      const children = container.children;
      const scrollTop = container.scrollTop;
      for (let i = 0; i < children.length; i++) {
        const child = children[i] as HTMLElement;
        if (child.offsetTop + child.offsetHeight > scrollTop) return i;
      }
      return 0;
    };

    localScrollEl.addEventListener("scroll", () => {
      if (activeSource && activeSource !== localScrollEl) return;
      if (!activeSource) activeSource = localScrollEl;
      if (localScrollEl.scrollTop <= 5) { remoteScrollEl.scrollTop = 0; return; }
      if (localScrollEl.scrollTop >= localScrollEl.scrollHeight - localScrollEl.clientHeight - 5) {
        remoteScrollEl.scrollTop = remoteScrollEl.scrollHeight - remoteScrollEl.clientHeight;
        return;
      }
      const line = this.localDiffLines[getVisibleIdx(localScrollEl)];
      if (line?.baseLineNumber !== undefined) {
        const remoteIdx = this.remoteDiffLines.findIndex(l => l.baseLineNumber === line.baseLineNumber);
        if (remoteIdx !== -1) {
          const target = remoteScrollEl.children[remoteIdx] as HTMLElement | undefined;
          if (target) remoteScrollEl.scrollTop = target.offsetTop;
        }
      }
    });

    remoteScrollEl.addEventListener("scroll", () => {
      if (activeSource && activeSource !== remoteScrollEl) return;
      if (!activeSource) activeSource = remoteScrollEl;
      if (remoteScrollEl.scrollTop <= 5) { localScrollEl.scrollTop = 0; return; }
      if (remoteScrollEl.scrollTop >= remoteScrollEl.scrollHeight - remoteScrollEl.clientHeight - 5) {
        localScrollEl.scrollTop = localScrollEl.scrollHeight - localScrollEl.clientHeight;
        return;
      }
      const line = this.remoteDiffLines[getVisibleIdx(remoteScrollEl)];
      if (line?.baseLineNumber !== undefined) {
        const localIdx = this.localDiffLines.findIndex(l => l.baseLineNumber === line.baseLineNumber);
        if (localIdx !== -1) {
          const target = localScrollEl.children[localIdx] as HTMLElement | undefined;
          if (target) localScrollEl.scrollTop = target.offsetTop;
        }
      }
    });
  }

  private historyPicker(parent: HTMLElement, side: "local" | "remote", history: HistoryComparison) {
    const { options } = history;
    const index = options.findIndex(option => option.id === history[side].id);
    const controls = parent.createDiv({ cls: "history-version-switcher" });
    const select = controls.createEl("select", {
      cls: "history-version-select dropdown",
      attr: { "aria-label": $("ui.history.select_version"), title: options[index]?.label ?? history[side].label },
    });
    for (const option of options) select.createEl("option", { text: option.label });
    select.selectedIndex = index;
    const stepper = controls.createDiv({ cls: "history-version-stepper" });
    const step = (offset: number, label: string, icon: string) => {
      const button = stepper.createEl("button", {
        cls: "history-version-step clickable-icon",
        attr: { type: "button", title: label, "aria-label": label },
      });
      setIcon(button, icon);
      button.disabled = !options[index + offset];
      button.addEventListener("click", () => { void switchTo(index + offset); });
    };
    const switchTo = async (next: number) => {
      select.selectedIndex = index;
      if (next === index || !options[next] || this.contentEl.hasAttribute("aria-busy")) return;
      this.contentEl.setAttribute("aria-busy", "true");
      const enabled = this.contentEl.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("select:enabled, button:enabled");
      enabled.forEach(control => { control.disabled = true; });
      try {
        const loaded = await history.load(options[next].id);
        if (this.loading.signal.aborted) return;
        // Rebuild both panes together so large/short versions get their own navigation,
        // highlights, copy handlers and restore target without reusing stale editors.
        const local = side === "local" ? loaded.content : this.localContent;
        const remote = side === "remote" ? loaded.content : this.serverContent;
        const initialPreviewMode = this.blocks ? history.initialPreviewMode : this.previewMode;
        this.close();
        ConflictResolveModal.openHistory(this.plugin, local, remote, {
          ...history, [side]: loaded.side, focusSide: side, initialPreviewMode,
        });
      } catch {
        if (!this.loading.signal.aborted) showSyncNotice($("ui.history.load_failed"), 4000);
      } finally {
        this.contentEl.removeAttribute("aria-busy");
        enabled.forEach(control => { control.disabled = false; });
      }
    };
    select.addEventListener("change", () => { void switchTo(select.selectedIndex); });
    step(-1, $("ui.history.prev_version"), "chevron-up");
    step(1, $("ui.history.next_version"), "chevron-down");
  }

  private createCompareColumn(
    parent: HTMLElement,
    side: "local" | "remote",
    title: string,
    diffLines: DiffLine[],
    actionText: string,
    actionCallback: () => void,
    showAction = true,
    unreadable = false,
    empty = false
  ): { diffScrollEl: HTMLDivElement; previewEl: HTMLDivElement } {
    const col = parent.createDiv({ cls: `conflict-diff-col conflict-col-${side}` });

    const header = col.createDiv({ cls: "conflict-col-header" });
    const titleEl = header.createDiv({ cls: "col-title" });
    const version = this.history?.[side];
    if (this.history) this.historyPicker(titleEl, side, this.history);
    else titleEl.createSpan({ text: title });
    if (unreadable || empty) {
      titleEl.createSpan({
        cls: "conflict-side-badge " + (unreadable ? "is-unreadable" : "is-empty"),
        text: unreadable ? $("ui.conflict.non_empty_unreadable") : $("ui.conflict.empty_file"),
      });
    }
    if (!version) titleEl.createSpan({ cls: "tag-add", text: $("ui.history.added") || "+新增" });
    if (!version) titleEl.createSpan({ cls: "tag-delete", text: $("ui.history.deleted") || "-删除" });

    const btnGroup = header.createDiv({ cls: "col-btn-group" });
    const rawSideText = side === "local" ? this.localContent : this.serverContent;
    const { btn: copyBtn, labelEl: copyLabel } = createIconButton(btnGroup, {
      text: $("ui.history.copy"),
      icon: "copy",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(rawSideText).then(() => {
        copyLabel.setText($("ui.history.copied"));
        window.setTimeout(() => copyLabel.setText($("ui.history.copy")), 2000);
      }).catch((err) => console.error("Failed to copy diff content:", err));
    });

    if (!unreadable && (version ? version.restore : showAction)) {
      const actionLabel = version ? $("ui.compare.use", { version: version.label }) : actionText.replace(/\s*(?:->|→)\s*$/, "");
      const actionBtn = createIconButton(btnGroup, {
        cls: "conflict-use-btn",
        text: actionLabel,
        icon: version ? "rotate-ccw" : side === "local" ? "arrow-left" : "arrow-right",
        attr: { type: "button" },
      }).btn;
      actionBtn.addEventListener("click", () => {
        if (version) version.restore?.(() => this.close());
        else actionCallback();
      });
    }

    if (!version && this.blocks && showAction && !unreadable) {
      const apply = createIconButton(col, {
        text: $("ui.compare.use_part"), icon: "arrow-right", attr: { type: "button" },
      });
      apply.btn.addEventListener("click", () => {
        if (!this.blocks) return;
        this.editedDraft = true;
        this.blocks.value = this.blocks.parts[this.blocks.index][side];
        this.setIntent("merged");
        this.loadBlock();
      });
    }
    const info = col.createEl("small", { cls: "conflict-modified" });
    const clock = info.createSpan({ cls: "conflict-time" });
    setIcon(clock.createSpan({ cls: "fns-btn-icon", attr: { "aria-hidden": "true" } }), "clock-4");
    const stamp = clock.createSpan();
    const setTime = (time?: number) => {
      const text = $("ui.compare.modified", { time: formatComparisonTime(time) });
      stamp.setText(text);
      stamp.setAttribute("title", text);
    };
    const origin = version ? version.clientName : side === "local" ? this.plugin.getClientName() : undefined;
    const name = typeof origin === "string" ? origin.trim() : "";
    const displayDevice = (name: string) => {
      const device = info.createSpan({ cls: "conflict-origin", attr: { title: name } });
      device.createSpan({ text: $("ui.log.device_from") });
      device.createEl("bdi", { text: name });
    };
    if (name) displayDevice(name);
    else if (!version && side === "remote" && !this.blocks) {
      void this.showRemoteOrigin(displayDevice, setTime);
    }
    setTime(version ? version.mtime : side === "remote" ? undefined : this.file?.stat.mtime);

    // Diff content pane
    const diffScrollEl = col.createDiv({ cls: "conflict-diff-content" });
    if (unreadable) {
      diffScrollEl.createDiv({ cls: "conflict-unreadable-banner", text: $("ui.conflict.read_warning"), attr: { role: "alert" } });
    } else if (!this.blocks && diffLines.length === 0) {
      diffScrollEl.createDiv({
        cls: "conflict-diff-skipped",
        text: $("ui.conflict.diff_skipped") ||
          "文件较大，已跳过逐行差异对比。可点击上方按钮选用本地/远端版本，或切换预览视图查看。"
      });
    } else {
      diffLines.forEach(line => {
        const lineEl = diffScrollEl.createDiv({ cls: `history-detail-line type-${line.type}` });
        lineEl.createDiv({ cls: "line-number", text: line.lineNumber !== undefined ? String(line.lineNumber) : "" });
        lineEl.createDiv({ cls: "line-content", text: line.text });

        if (!version && line.type === "add") {
          const applyBtn = lineEl.createEl("button", {
            cls: "line-apply-btn",
            attr: {
              title: $("ui.conflict.apply_line_title") || "追加此行到冲突解决",
              "aria-label": $("ui.conflict.apply_line_title") || "追加此行到冲突解决"
            }
          });
          setIcon(applyBtn, "arrow-right");
          applyBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this.applyLineToEditor(line, side);
          });
        }
      });
    }

    // Rendered preview pane (MarkdownRenderer or CodeMirror 6 EditorView, lazy mounted on toggle)
    const previewEl = col.createDiv({ cls: "conflict-rendered-pane fns-is-hidden" });

    if (!version && !Platform.isMobile && showAction) {
      this.addSelectionAction(btnGroup, side, diffScrollEl, previewEl);
    }
    return { diffScrollEl, previewEl };
  }

  private addSelectionAction(group: HTMLElement, side: "local" | "remote", diff: HTMLElement, preview: HTMLElement) {
    const label = $("ui.compare.merge");
    const hint = $("ui.compare.merge_hint");
    const { btn } = createIconButton(group, {
      cls: "conflict-merge-selection", text: label, icon: "git-merge",
      attr: { type: "button", title: hint, "aria-label": label, "aria-description": hint },
    });
    btn.disabled = true;
    const doc = group.ownerDocument;
    const selected = () => {
      if (!doc.defaultView || doc.defaultView.innerWidth <= 960) return "";
      const selection = doc.getSelection();
      if (!selection || !selection.rangeCount || selection.isCollapsed) return "";
      const range = selection.getRangeAt(0);
      if (preview.contains(range.commonAncestorContainer)) {
        const view = side === "local" ? this.localCodeView : this.remoteCodeView;
        return view ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to) : selection.toString();
      }
      if (!diff.contains(range.commonAncestorContainer)) return "";
      // Only copy source text. Line numbers, action icons and visual EOL markers must stay out.
      if (!this.blocks) return selectedSourceText([diff], selection);
      for (const el of Array.from(diff.querySelectorAll(".line-content"))) {
        if (!range.intersectsNode(el)) continue;
        const clipped = doc.createRange();
        clipped.selectNodeContents(el);
        if (el.contains(range.startContainer)) clipped.setStart(range.startContainer, range.startOffset);
        if (el.contains(range.endContainer)) clipped.setEnd(range.endContainer, range.endOffset);
        if (this.blocks) {
          const prefix = doc.createRange();
          prefix.selectNodeContents(el);
          prefix.setEnd(clipped.startContainer, clipped.startOffset);
          const start = prefix.toString().length;
          const block = this.blocks.parts[this.blocks.index];
          return selectedBlockText(block[side], block[side === "local" ? "remote" : "local"], start, start + clipped.toString().length);
        }
      }
      return "";
    };
    this.renderComponent?.registerDomEvent(doc, "selectionchange", () => {
      btn.disabled = !selected();
      btn.setAttribute("title", btn.disabled ? hint : label);
    });
    btn.addEventListener("mousedown", event => event.preventDefault());
    btn.addEventListener("click", () => {
      const value = selected();
      const view = this.mergedEditorView;
      if (!view || !value) return;
      view.dispatch({ ...view.state.replaceSelection(value), scrollIntoView: true });
      this.setIntent("merged");
      view.focus();
      this.triggerFlashEffect();
    });
  }

  private applyLineToEditor(line: DiffLine, side: "local" | "remote"): void {
    const next = applyDiffLineToContent(this.getMergedContent(), line, side, this.localDiffLines);
    this.editedDraft = true;
    this.setMergedContent(next, true);
    if (Platform.isMobile || this.contentEl.ownerDocument.body.classList.contains("is-mobile")) {
      showSyncNotice($("ui.conflict.applied_line_notice") || "已插入该行到合并结果", 3000);
    }
  }

  private createEditorColumn(parent: HTMLElement): void {
    const col = parent.createDiv({ cls: "conflict-diff-col conflict-col-merged" });

    const header = col.createDiv({ cls: "conflict-col-header" });
    const titleEl = header.createDiv({ cls: "col-title" });
    titleEl.createSpan({ text: $("ui.conflict.final_title") });

    const btnGroup = header.createDiv({ cls: "col-btn-group" });
    const { btn: copyBtn, labelEl: copyLabel } = createIconButton(btnGroup, {
      text: $("ui.history.copy"),
      icon: "copy",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(this.getMergedContent()).then(() => {
        copyLabel.setText($("ui.history.copied"));
        window.setTimeout(() => copyLabel.setText($("ui.history.copy")), 2000);
      }).catch((err) => console.error("Failed to copy editor content:", err));
    });

    this.intentEl = titleEl.createSpan({ cls: "conflict-intent", attr: { role: "status" } });
    this.setIntent(this.resolveIntent);
    this.mergeWarning = col.createDiv({ cls: "conflict-merge-warning", attr: { role: "status" } });
    const editorContainer = col.createDiv({ cls: "conflict-editor-container conflict-cm-host" });
    this.editorContainerEl = editorContainer;
    this.mergedEditorView = this.mountCodeMirror(
      editorContainer,
      this.blocks ? "" : this.mergedContent,
      false,
      this.localChangedLineSet,
      (val) => {
        if (this.programmaticEditorUpdate) return;
        this.editedDraft = true;
        if (this.blocks) {
          this.blocks.applyEditorValue(val);
          this.setIntent("merged");
          return;
        }
        this.mergedContent = restoreLineEndings(this.mergedContent, val);
        this.setIntent("merged");
      }
    );
  }

  private triggerFlashEffect(): void {
    if (!this.editorContainerEl) return;
    this.editorContainerEl.removeClass("fns-editor-flash");
    void this.editorContainerEl.offsetWidth;
    this.editorContainerEl.addClass("fns-editor-flash");
    window.setTimeout(() => this.editorContainerEl?.removeClass("fns-editor-flash"), 180);
  }

  onClose() {
    this.loading.abort();
    this.find?.destroy();
    this.find = undefined;
    this.mergedEditorView?.destroy();
    this.mergedEditorView = null;
    this.localCodeView?.destroy();
    this.localCodeView = null;
    this.remoteCodeView?.destroy();
    this.remoteCodeView = null;
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
    if (!this.history) ConflictResolveModal.activePaths.delete(this.path);
    this.contentEl.empty();
  }
}

interface DiffLine {
  type: "normal" | "add" | "delete";
  text: string;
  lineNumber?: number;
  baseLineNumber?: number;
}

// Align both panes to the same row IDs, including one-sided insertions.
export function historyRows(before: string, after: string) {
  const rows = computeDiffLines(before, after);
  const left: DiffLine[] = [], right: DiffLine[] = [], hunks: ConflictHunk[] = [];
  const append = (lines: DiffLine[], line?: DiffLine) => {
    lines.push({
      baseLineNumber: lines.length + 1,
      lineNumber: lines === left ? line?.baseLineNumber : line?.lineNumber,
      type: line?.type ?? "normal", text: line?.text ?? "",
    });
  };
  for (let i = 0; i < rows.length;) {
    if (rows[i].type === "normal") {
      append(left, rows[i]);
      append(right, rows[i++]);
      continue;
    }
    const removed: DiffLine[] = [], added: DiffLine[] = [];
    while (i < rows.length && rows[i].type !== "normal") {
      const row = rows[i++];
      (row.type === "delete" ? removed : added).push(row);
    }
    hunks.push({
      localLine: removed[0]?.baseLineNumber ?? Math.max(1, added[0].baseLineNumber ?? 1),
      remoteLine: added[0]?.lineNumber ?? Math.max(1, (rows[i]?.lineNumber ?? after.split(/\r\n|\r|\n/).length + 1) - 1),
      localDiffIdx: left.length, remoteDiffIdx: right.length,
    });
    for (let n = 0; n < Math.max(removed.length, added.length); n++) {
      append(left, removed[n]);
      append(right, added[n]);
    }
  }
  return { left, right, hunks };
}

function collectChangedLines(diffLines: DiffLine[], fallbackLines: number[]): Set<number> {
  const set = new Set<number>();
  for (const l of diffLines) {
    if (l.type === "add" && l.lineNumber !== undefined) set.add(l.lineNumber);
  }
  for (const n of fallbackLines) if (n >= 1) set.add(n);
  return set;
}

/**
 * Finds contiguous conflict hunk start points across Local & Remote so the modal
 * can immediately jump to the first problem line and step through all hunks.
 */
function computeConflictHunks(
  localText: string,
  remoteText: string,
  localDiff: DiffLine[],
  remoteDiff: DiffLine[]
): ConflictHunk[] {
  const hunks: ConflictHunk[] = [];

  if (localDiff.length > 0 || remoteDiff.length > 0) {
    let inHunk = false;
    for (let i = 0; i < localDiff.length; i++) {
      const l = localDiff[i];
      if (l.type !== "normal") {
        if (!inHunk) {
          inHunk = true;
          const localLine = l.lineNumber ?? Math.max(1, (l.baseLineNumber ?? 1));
          const remoteIdx = l.baseLineNumber !== undefined
            ? Math.max(0, remoteDiff.findIndex(r => r.baseLineNumber === l.baseLineNumber))
            : Math.min(i, Math.max(0, remoteDiff.length - 1));
          const remoteLine = remoteDiff[remoteIdx]?.lineNumber ?? localLine;
          hunks.push({ localLine, remoteLine, localDiffIdx: i, remoteDiffIdx: remoteIdx });
        }
      } else {
        inHunk = false;
      }
    }

    // Also include remote-only hunks that didn't overlap a local change
    let inRemoteHunk = false;
    for (let j = 0; j < remoteDiff.length; j++) {
      const r = remoteDiff[j];
      if (r.type !== "normal") {
        if (!inRemoteHunk) {
          inRemoteHunk = true;
          const remoteLine = r.lineNumber ?? Math.max(1, (r.baseLineNumber ?? 1));
          const alreadyNear = hunks.some(h => Math.abs(h.remoteLine - remoteLine) <= 2);
          if (!alreadyNear) {
            const localIdx = r.baseLineNumber !== undefined
              ? Math.max(0, localDiff.findIndex(l => l.baseLineNumber === r.baseLineNumber))
              : Math.min(j, Math.max(0, localDiff.length - 1));
            const localLine = localDiff[localIdx]?.lineNumber ?? remoteLine;
            hunks.push({ localLine, remoteLine, localDiffIdx: localIdx, remoteDiffIdx: j });
          }
        }
      } else {
        inRemoteHunk = false;
      }
    }
    hunks.sort((a, b) => a.localLine - b.localLine);
  }

  // Fallback direct line scan (e.g., large file where Myers DP was skipped, or baseContent === localContent)
  if (hunks.length === 0) {
    const a = localText.split(/\r\n|\r|\n/);
    const b = remoteText.split(/\r\n|\r|\n/);
    const maxLen = Math.max(a.length, b.length);
    let inDiff = false;
    for (let i = 0; i < maxLen; i++) {
      if (a[i] !== b[i]) {
        if (!inDiff) {
          inDiff = true;
          const lineNum = i + 1;
          hunks.push({ localLine: lineNum, remoteLine: lineNum, localDiffIdx: Math.min(i, Math.max(0, localDiff.length - 1)), remoteDiffIdx: Math.min(i, Math.max(0, remoteDiff.length - 1)) });
        }
      } else {
        inDiff = false;
      }
    }
  }

  return hunks;
}

/**
 * Safely injects lightweight inline HTML anchor spans on problem lines outside fenced code blocks
 * so MarkdownRenderer output can be scrolled straight to the exact conflict hunk.
 */
export function injectMarkdownAnchors(markdown: string, targets: Array<{ idx: number; line: number }>): string {
  if (targets.length === 0) return markdown;
  const targetByLine = new Map<number, number>();
  for (const t of targets) {
    if (!targetByLine.has(t.line)) targetByLine.set(t.line, t.idx);
  }
  const lines = markdown.split(/\r\n|\r|\n/);
  let startIndex = 0;
  if (lines.length >= 2 && /^---[ \t]*$/.test(lines[0].replace(/^\uFEFF/, ""))) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j])) {
        startIndex = j + 1;
        break;
      }
    }
  }
  let inFence = false;
  for (let i = startIndex; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    const lineNum = i + 1;
    const hunkIdx = targetByLine.get(lineNum);
    if (hunkIdx !== undefined && !inFence) {
      const anchor = `<span class="fns-md-diff-anchor" data-fns-diff-hunk="${hunkIdx}" data-fns-diff-line="${lineNum}"></span>`;
      lines[i] = lines[i].length > 0 ? `${lines[i]} ${anchor}` : anchor;
    }
  }
  return lines.join("\n");
}

export function computeDiffLines(oldText: string, newText: string): DiffLine[] {
  // Inline resources can be tens of MiB on one line. Avoid duplicating them
  // in two DOM diff columns even when the line count is small.
  if (oldText.length + newText.length > 2 * 1024 * 1024) return [];
  const oldLines = oldText.split(/\r\n|\r|\n/);
  const newLines = newText.split(/\r\n|\r|\n/);
  const M = oldLines.length;
  const N = newLines.length;

  const MAX_LINES_PER_SIDE = 4000;
  const MAX_DP_CELLS = 1_000_000;
  if (M > MAX_LINES_PER_SIDE || N > MAX_LINES_PER_SIDE || M * N > MAX_DP_CELLS) {
    return [];
  }

  const dp: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(0));
  for (let i = 1; i <= M; i++) {
    for (let j = 1; j <= N; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  const result: DiffLine[] = [];
  let i = M, j = N;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: "normal", text: oldLines[i - 1], baseLineNumber: i });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ type: "add", text: newLines[j - 1] });
      j--;
    } else {
      result.push({ type: "delete", text: oldLines[i - 1], baseLineNumber: i });
      i--;
    }
  }
  result.reverse();

  let lineNumberCounter = 1;
  let lastBaseLineNumber = 0;
  for (const line of result) {
    if (line.type !== "delete") {
      line.lineNumber = lineNumberCounter++;
    }
    if (line.baseLineNumber !== undefined) {
      lastBaseLineNumber = line.baseLineNumber;
    } else {
      line.baseLineNumber = lastBaseLineNumber;
    }
  }

  return result;
}

export function needsBlocks(...texts: string[]): boolean {
  if (texts.reduce((total, value) => total + value.length, 0) > 512 * 1024) return true;
  return texts.some(value => {
    let lines = 1;
    let from = 0;
    for (;;) {
      const next = value.indexOf("\n", from);
      if ((next < 0 ? value.length : next) - from > 4096) return true;
      if (next < 0) return false;
      if (++lines > 1000) return true;
      from = next + 1;
    }
  });
}

function splitPair(text: string, offset: number) {
  return offset > 0 && offset < text.length && (
    (text.charCodeAt(offset - 1) === 13 && text.charCodeAt(offset) === 10) ||
    ((text.charCodeAt(offset - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(offset) & 0xfc00) === 0xdc00));
}

// Exclude identical margins, retaining enough context to locate edits in minified JSON.
function changedRange(value: string, other: string) {
  let start = 0;
  const limit = Math.min(value.length, other.length);
  while (start < limit && value.charCodeAt(start) === other.charCodeAt(start)) start++;
  if (splitPair(value, start) || splitPair(other, start)) start--;
  let tail = 0;
  while (tail < limit - start && value.charCodeAt(value.length - 1 - tail) === other.charCodeAt(other.length - 1 - tail)) tail++;
  if (splitPair(value, value.length - tail) || splitPair(other, other.length - tail)) tail--;
  return { start, end: value.length - tail };
}

// In section mode the diff pane shows ↵ before each changed LF and ∅ for
// a missing span. Map the displayed positions back to the unmodified source.
export function selectedBlockText(value: string, other: string, from: number, to: number): string {
  const { start, end } = changedRange(value, other);
  const rawOffset = (target: number) => {
    if (target <= start) return target;
    let shown = start;
    if (start === end && value !== other) shown++;
    for (let i = start; i < end; i++) {
      shown += value[i] === "\n" ? 2 : 1;
      if (target <= shown) return i + 1;
    }
    return end + Math.max(0, target - shown);
  };
  return value.slice(rawOffset(from), rawOffset(to));
}

interface LineWithEol {
  text: string;
  eol: string;
}

function splitLinesWithEol(text: string): LineWithEol[] {
  const lines: LineWithEol[] = [];
  const re = /\r\n|\r|\n/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    lines.push({ text: text.slice(start, match.index), eol: match[0] });
    start = match.index + match[0].length;
  }
  lines.push({ text: text.slice(start), eol: "" });
  return lines;
}

type LineDiffOp = { type: "equal" | "delete" | "insert"; oldIndex?: number; newIndex?: number };

function diffLineOps(a: string[], b: string[]): LineDiffOp[] {
  const n = a.length, m = b.length;
  if (n === 0 && m === 0) return [];
  const max = n + m;
  let v = new Map<number, number>([[1, 0]]);
  const trace: Array<Map<number, number>> = [];
  let finalD = 0;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v.get(k - 1) ?? -Infinity) < (v.get(k + 1) ?? -Infinity))) {
        x = v.get(k + 1) ?? 0;
      } else {
        x = (v.get(k - 1) ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) { finalD = d; break outer; }
    }
  }
  const ops: LineDiffOp[] = [];
  let x = n, y = m;
  for (let d = finalD; d >= 0; d--) {
    const snapshot = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && (snapshot.get(k - 1) ?? -Infinity) < (snapshot.get(k + 1) ?? -Infinity))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = snapshot.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: "equal", oldIndex: x - 1, newIndex: y - 1 });
      x--; y--;
    }
    if (d === 0) break;
    if (x === prevX) {
      ops.push({ type: "insert", newIndex: y - 1 });
      y--;
    } else {
      ops.push({ type: "delete", oldIndex: x - 1 });
      x--;
    }
  }
  ops.reverse();
  return ops;
}

/**
 * Restore original line endings onto CodeMirror-normalized text.
 * Untouched lines keep their exact original EOL; edited lines inherit the EOL
 * of the line they replace; inserted lines use nearby/dominant original EOL.
 * 恢复原始行尾：未改动行严格保留原 EOL，仅被编辑内容变化。
 */
export function restoreLineEndings(original: string, edited: string): string {
  if (!original.includes("\r") && !edited.includes("\r")) return edited;
  const normalizedEdited = edited.replace(/\r\n|\r/g, "\n");
  const oldLines = splitLinesWithEol(original);
  const newLines = splitLinesWithEol(normalizedEdited);
  const oldTexts = oldLines.map(line => line.text);
  const newTexts = newLines.map(line => line.text);
  const ops = diffLineOps(oldTexts, newTexts);
  const newToOld: Array<number | null> = Array.from({ length: newTexts.length }, () => null);
  let pendingDeletes: number[] = [];
  let pendingInserts: number[] = [];
  const flush = () => {
    const count = Math.min(pendingDeletes.length, pendingInserts.length);
    for (let i = 0; i < count; i++) newToOld[pendingInserts[i]] = pendingDeletes[i];
    pendingDeletes = [];
    pendingInserts = [];
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      newToOld[op.newIndex!] = op.oldIndex!;
    } else if (op.type === "delete") {
      pendingDeletes.push(op.oldIndex!);
    } else {
      pendingInserts.push(op.newIndex!);
    }
  }
  flush();
  let dominant = "\n";
  const counts = new Map<string, number>();
  for (const line of oldLines) {
    if (!line.eol) continue;
    const count = (counts.get(line.eol) ?? 0) + 1;
    counts.set(line.eol, count);
    if (count > (counts.get(dominant) ?? 0)) dominant = line.eol;
  }
  let result = "";
  let lastKnownEol = "";
  for (let i = 0; i < newLines.length; i++) {
    const isLast = i === newLines.length - 1;
    let eol = "";
    if (!isLast) {
      const oldIndex = newToOld[i];
      let resolved: string | null = null;
      if (oldIndex !== null) {
        const originalEol = oldLines[oldIndex].eol;
        if (originalEol) resolved = originalEol;
        else if (oldIndex > 0 && oldLines[oldIndex - 1].eol) resolved = oldLines[oldIndex - 1].eol;
      }
      eol = resolved || lastKnownEol || dominant;
      lastKnownEol = eol;
    }
    result += newLines[i].text + eol;
  }
  return result;
}

/**
 * Map a remote-added line's base line number onto a 0-based insertion index in
 * the local merged text using local diff metadata. Local lines mapped to base
 * lines <= the boundary (including local insertions after that boundary) come
 * first, so remote indices stay correct when line counts differ.
 * 将远端新增行的基准行号映射为本地合并文本的 0 基插入位置，避免行数差异导致错位。
 */
export function mapBaseLineToLocalInsertIndex(baseLineNumber: number, localDiffLines: DiffLine[]): number | null {
  if (!Array.isArray(localDiffLines) || localDiffLines.length === 0) return null;
  if (baseLineNumber <= 0) return 0;
  let localCount = 0;
  for (const item of localDiffLines) {
    if (item.type === "delete") continue;
    const base = item.baseLineNumber ?? 0;
    if (base > baseLineNumber) break;
    localCount++;
  }
  return localCount;
}

/**
 * Apply one diff line to the merged content while preserving untouched lines'
 * exact line endings (CRLF, LF or lone CR) via restoreLineEndings.
 * 应用单行差异时通过 restoreLineEndings 精确保留未改动行原始行尾。
 */
function reconstructLocalLines(localDiffLines: DiffLine[]): string[] | null {
  if (!Array.isArray(localDiffLines) || localDiffLines.length === 0) return null;
  return localDiffLines.filter(item => item.type !== "delete").map(item => item.text);
}

function mapLocalLinesToMerged(localLines: string[], mergedLines: string[]): Map<number, number> {
  const mapping = new Map<number, number>();
  for (const op of diffLineOps(localLines, mergedLines)) {
    if (op.type === "equal" && op.oldIndex !== undefined && op.newIndex !== undefined) {
      mapping.set(op.oldIndex, op.newIndex);
    }
  }
  return mapping;
}

/**
 * Dynamically map a remote base boundary (number of local lines preceding the
 * insertion gap) onto the current merged lines. Previously applied remote lines
 * at the same boundary sit before the next surviving local line, so repeated
 * applications keep their order instead of all landing on the same index.
 * 动态将远端基准边界映射到当前合并文本：同一边界已应用的行会先于下一条本地行，连续应用保持顺序。
 */
function mapRemoteBoundaryToMerged(lines: string[], localLines: string[] | null, boundary: number): number {
  if (!localLines) return boundary;
  if (boundary >= localLines.length) return lines.length;
  const mapping = mapLocalLinesToMerged(localLines, lines);
  for (let i = Math.max(0, boundary); i < localLines.length; i++) {
    const mapped = mapping.get(i);
    if (mapped !== undefined) return mapped;
  }
  return lines.length;
}

/**
 * Dynamically map a local insertion gap onto the current merged lines so remote
 * lines inserted earlier cannot shift it. Local additions stay before already
 * applied remote additions at the same boundary.
 * 动态把本地插入位置映射到当前合并文本，远端已插入行不再使本地位置偏移。
 */
function mapLocalBoundaryToMerged(lines: string[], localLines: string[] | null, boundary: number): number {
  if (!localLines) return boundary;
  if (boundary <= 0) return 0;
  if (boundary >= localLines.length) return lines.length;
  const mapping = mapLocalLinesToMerged(localLines, lines);
  for (let i = Math.min(boundary - 1, localLines.length - 1); i >= 0; i--) {
    const mapped = mapping.get(i);
    if (mapped !== undefined) return mapped + 1;
  }
  for (let i = boundary; i < localLines.length; i++) {
    const mapped = mapping.get(i);
    if (mapped !== undefined) return mapped;
  }
  return lines.length;
}

/**
 * Apply one diff line to the merged content while preserving untouched lines'
 * exact line endings (CRLF, LF or lone CR) via restoreLineEndings.
 * 应用单行差异时通过 restoreLineEndings 精确保留未改动行原始行尾。
 */
export function applyDiffLineToContent(
  merged: string,
  line: DiffLine,
  side: "local" | "remote",
  localDiffLines: DiffLine[],
): string {
  const normalized = merged.replace(/\r\n|\r/g, "\n");
  // Empty documents have zero lines, not one phantom empty line.
  const lines = normalized === "" ? [] : normalized.split("\n");
  const inserted = String(line.text ?? "").replace(/\r\n|\r/g, "\n").split("\n");
  const localLines = reconstructLocalLines(localDiffLines);
  let targetIdx: number;
  if (side === "remote") {
    if (line.baseLineNumber !== undefined) {
      const mapped = mapBaseLineToLocalInsertIndex(line.baseLineNumber, localDiffLines);
      targetIdx = mapped !== null
        ? mapRemoteBoundaryToMerged(lines, localLines, mapped)
        : line.lineNumber !== undefined ? line.lineNumber - 1 : lines.length;
    } else {
      targetIdx = line.lineNumber !== undefined ? line.lineNumber - 1 : lines.length;
    }
  } else {
    targetIdx = line.lineNumber !== undefined
      ? mapLocalBoundaryToMerged(lines, localLines, line.lineNumber - 1)
      : lines.length;
  }
  const index = Math.max(0, Math.min(targetIdx, lines.length));
  lines.splice(index, 0, ...inserted);
  return restoreLineEndings(merged, lines.join("\n"));
}

export class ConflictBlocks {
  index = 0;
  readonly parts: {local: string; remote: string; merged: string}[] = [];
  readonly changes: number[] = [];
  private before = "";
  private after = "";

  static async create(local: string, remote: string, signal?: AbortSignal) {
    const blocks = new ConflictBlocks();
    const scan = blocks.scan(local, remote);
    // Paint the spinner before scanning and yield between bounded work slices.
    do {
      await new Promise<void>(resolve => window.setTimeout(resolve, 16));
      if (signal?.aborted) return;
      const until = performance.now() + 6;
      do {
        if (scan.next().done) return blocks;
      } while (performance.now() < until);
    } while (!signal?.aborted);
    return;
  }

  private *scan(local: string, remote: string) {
    const size = 65536;
    const min = Math.min(local.length, remote.length);
    let start = 0, tail = 0;
    while (start + size <= min && local.slice(start, start + size) === remote.slice(start, start + size)) {
      start += size;
      yield;
    }
    while (start < min && local.charCodeAt(start) === remote.charCodeAt(start)) start++;
    if (splitPair(local, start) || splitPair(remote, start)) start--;
    while (tail + size <= min - start &&
      local.slice(local.length - tail - size, local.length - tail) === remote.slice(remote.length - tail - size, remote.length - tail)) {
      tail += size;
      yield;
    }
    while (tail < min - start && local.charCodeAt(local.length - tail - 1) === remote.charCodeAt(remote.length - tail - 1)) tail++;
    if (splitPair(local, local.length - tail) || splitPair(remote, remote.length - tail)) tail--;
    const end = local.length - tail;
    let left = Math.max(0, start - 128);
    let right = Math.min(local.length, end + 128);
    if (splitPair(local, left)) left--;
    if (splitPair(local, right)) right++;
    this.before = local.slice(0, left);
    this.after = local.slice(right);
    const limit = Math.max(local.length, remote.length) - this.after.length;
    do {
      let next = Math.min(limit, left + 2048);
      while (next < limit && (splitPair(local, next) || splitPair(remote, next))) next++;
      const a = local.slice(left, Math.min(next, right));
      const b = remote.slice(left, Math.min(next, remote.length - this.after.length));
      if (a !== b) this.changes.push(this.parts.length);
      this.parts.push({ local: a, remote: b, merged: a });
      left = next;
      yield;
    } while (left < limit);
    this.index = this.changes[0] ?? 0;
  }

  get value() { return this.parts[this.index].merged; }
  set value(value: string) { this.parts[this.index].merged = value; }

  /** Map CodeMirror's normalized editor text back onto exact original EOLs. */
  applyEditorValue(edited: string): void {
    this.value = restoreLineEndings(this.value, edited);
  }

  reset(remote: boolean) {
    for (const part of this.parts) part.merged = remote ? part.remote : part.local;
  }

  join() { return this.before + this.parts.map(part => part.merged).join("") + this.after; }
}
