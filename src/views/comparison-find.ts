/// <reference lib="dom.iterable" />
import { findHits } from "./conflict-find";
import { setIcon } from "obsidian";
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

// A decoration leaves the merge editor's cursor and selection untouched.
const mark = StateEffect.define<{ from: number; to: number } | null>();
export const findDecoration = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(mark)) {
        return effect.value ? Decoration.set([Decoration.mark({ class: "fns-find-match" })
          .range(effect.value.from, effect.value.to)]) : Decoration.none;
      }
    }
    return transaction.docChanged ? Decoration.none : value;
  },
  provide: field => EditorView.decorations.from(field),
});

type Source = EditorView | HTMLElement | null;
type Hit = { source: Text | EditorView; from: number; to: number };

export function findMatches(sources: Source[], query: string) {
  const hits: Hit[] = [];
  if (!query) return hits;
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "giu");
  const scan = (source: Hit["source"], value: string) => {
    for (const match of value.matchAll(pattern)) {
      hits.push({ source, from: match.index, to: match.index + match[0].length });
    }
  };
  for (const source of sources) {
    if (!source) continue;
    if (source instanceof EditorView) {
      scan(source, source.state.doc.toString());
      continue;
    }
    const walker = source.ownerDocument.createTreeWalker(source, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest(".line-number, .line-apply-btn, [aria-hidden=true], style, script")) continue;
      for (const hit of findHits([node as Text], query)) {
        hits.push({ source: hit.node, from: hit.offset, to: hit.offset + hit.length });
      }
    }
  }
  return hits;
}

function reveal(hit: Hit, scroll = true) {
  const { source, from, to } = hit;
  if (source instanceof EditorView) {
    source.dispatch({
      effects: scroll
        ? [mark.of({ from, to }), EditorView.scrollIntoView(from, { y: "center" })]
        : mark.of({ from, to }),
    });
    return () => {
      if (source.dom.isConnected) source.dispatch({ effects: mark.of(null) });
    };
  }
  const doc = source.ownerDocument;
  const range = doc.createRange();
  range.setStart(source, from);
  range.setEnd(source, to);
  const view = doc.defaultView;
  const registry = (view?.CSS as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const HighlightCtor = (view as { Highlight?: typeof Highlight } | null)?.Highlight
    ?? (typeof Highlight !== "undefined" ? Highlight : undefined);
  const parent = source.parentElement;
  if (registry && HighlightCtor) {
    const name = "fns-comparison-find";
    const highlight = registry.get(name) ?? new HighlightCtor();
    highlight.add(range);
    registry.set(name, highlight);
    if (scroll) {
      const pane = parent?.closest(".conflict-diff-content, .conflict-rendered-pane");
      if (pane) pane.scrollTop += range.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2;
    }
    return () => {
      highlight.delete(range);
      if (!highlight.size) registry.delete(name);
    };
  }
  parent?.addClass("fns-find-match");
  if (scroll) parent?.scrollIntoView({ block: "center" });
  return () => parent?.removeClass("fns-find-match");
}

export function createComparisonFind(toolbar: HTMLElement, sources: () => Source[], labels: {
  find: string; previous: string; next: string;
}) {
  const group = toolbar.createDiv({ cls: "conflict-find", attr: { role: "search" } });
  const input = group.createEl("input", { attr: { type: "search", placeholder: labels.find, "aria-label": labels.find } });
  const count = group.createSpan({ attr: { role: "status" } });
  const button = (label: string, icon: string) => {
    const btn = group.createEl("button", { cls: "conflict-nav-btn", attr: { type: "button", "aria-label": label } });
    setIcon(btn, icon);
    return btn;
  };
  const previous = button(labels.previous, "arrow-up");
  const next = button(labels.next, "arrow-down");
  let hits: Hit[] = [];
  let index = 0;
  let clear: (() => void) | undefined;
  const show = (step: number, scroll = true) => {
    clear?.();
    clear = undefined;
    previous.disabled = next.disabled = hits.length === 0;
    if (hits.length) {
      index = (index + step + hits.length) % hits.length;
      clear = reveal(hits[index], scroll);
    }
    count.setText(input.value ? (hits.length ? index + 1 : 0) + "/" + hits.length : "");
  };
  const refresh = (scroll = false) => {
    hits = findMatches(sources(), input.value);
    if (scroll) index = 0;
    else index = hits.length ? Math.min(index, hits.length - 1) : 0;
    show(0, scroll);
  };
  previous.addEventListener("click", () => show(-1));
  next.addEventListener("click", () => show(1));
  input.addEventListener("input", () => refresh(true));
  input.addEventListener("keydown", event => {
    if (event.isComposing || event.key !== "Enter") return;
    event.preventDefault();
    show(event.shiftKey ? -1 : 1);
  });
  refresh(false);
  return {
    refresh,
    focus: () => { input.focus(); input.select(); },
    destroy: () => clear?.(),
  };
}
