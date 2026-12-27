/// <reference lib="dom.iterable" />
import { setIcon } from "obsidian";
import { $ } from "../i18n/lang";

type Hit = { node: Text; offset: number; length: number };

export function findHits(nodes: Text[], query: string): Hit[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const hits: Hit[] = [];
  for (const node of nodes) {
    for (const match of node.data.matchAll(pattern)) {
      hits.push({ node, offset: match.index, length: match[0].length });
    }
  }
  return hits;
}

// Read only source text. Keep line numbers, controls and the editable draft out of the index.
// 仅索引来源文本，不包含行号、操作按钮和可编辑草稿。
function collect(panes: HTMLElement[]) {
  const nodes: Text[] = [];
  for (const pane of panes) {
    const walker = pane.ownerDocument.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.hasClass("line-content")) nodes.push(node as Text);
    }
  }
  return nodes;
}

function reveal({ node, offset, length }: Hit) {
  const doc = node.ownerDocument;
  const range = doc.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + length);
  const cell = node.parentElement;
  const pane = cell?.closest(".conflict-diff-content");
  if (pane) pane.scrollTop += range.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2;
  const view = doc.defaultView;
  const registry = (view?.CSS as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const HighlightCtor = (view as { Highlight?: typeof Highlight } | null)?.Highlight
    ?? (typeof Highlight !== "undefined" ? Highlight : undefined);
  if (!registry || !HighlightCtor) {
    cell?.addClass("fns-find-match");
    return () => cell?.removeClass("fns-find-match");
  }
  const key = "fns-conflict-find";
  const highlight = registry.get(key) ?? new HighlightCtor();
  highlight.add(range);
  registry.set(key, highlight);
  return () => {
    highlight.delete(range);
    if (!highlight.size) registry.delete(key);
  };
}

export function installConflictFind(toolbar: HTMLElement, panes: HTMLElement[]) {
  const label = $("ui.conflict.find");
  toolbar.setAttr("role", "search");
  const input = toolbar.createEl("input", { type: "search", placeholder: label, attr: { "aria-label": label } });
  const status = toolbar.createSpan({ attr: { role: "status" } });
  const button = (label: string, icon: string) => {
    const btn = toolbar.createEl("button", { attr: { type: "button", "aria-label": label } });
    setIcon(btn, icon);
    btn.disabled = true;
    return btn;
  };
  const prev = button($("ui.conflict.find_previous"), "arrow-up");
  const next = button($("ui.conflict.find_next"), "arrow-down");
  let nodes: Text[] | undefined;
  let hits: Hit[] = [];
  let index = 0;
  let clear: (() => void) | undefined;
  const show = (step: number) => {
    clear?.();
    clear = undefined;
    prev.disabled = next.disabled = !hits.length;
    if (hits.length) {
      index = (index + step + hits.length) % hits.length;
      clear = reveal(hits[index]);
    }
    status.setText(input.value ? String(hits.length ? index + 1 : 0) + "/" + hits.length : "");
  };
  input.addEventListener("input", () => {
    nodes ??= collect(panes);
    hits = findHits(nodes, input.value);
    index = 0;
    show(0);
  });
  input.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      show(e.shiftKey ? -1 : 1);
    }
  });
  prev.onClickEvent(() => show(-1));
  next.onClickEvent(() => show(1));
  return { focus: () => { input.focus(); input.select(); }, destroy: () => clear?.() };
}

// Preserve blank lines without copying line numbers or diff actions.
// 保留空行，排除行号与差异操作。
export function selectedSourceText(panes: HTMLElement[], selection: Selection | null): string {
  if (!selection?.rangeCount || selection.isCollapsed) return "";
  const range = selection.getRangeAt(0);
  const pane = panes.find(el => el.contains(range.commonAncestorContainer));
  if (!pane) return "";
  const parts: string[] = [];
  for (const cell of Array.from(pane.querySelectorAll(".line-content"))) {
    if (!range.intersectsNode(cell)) continue;
    const clipped = pane.ownerDocument.createRange();
    clipped.selectNodeContents(cell);
    if (cell.contains(range.startContainer)) clipped.setStart(range.startContainer, range.startOffset);
    if (cell.contains(range.endContainer)) clipped.setEnd(range.endContainer, range.endOffset);
    parts.push(clipped.toString());
  }
  return parts.join("\n");
}
