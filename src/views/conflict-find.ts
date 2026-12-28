/// <reference lib="dom.iterable" />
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
