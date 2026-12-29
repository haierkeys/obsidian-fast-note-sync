import { setIcon } from "obsidian";
import { $ } from "../i18n/lang";
import { isSelectableChangeSide, type MergePlan } from "../lib/ui/merge_draft";

type Side = "local" | "remote";

function control(parent: HTMLElement, icon: string, text: string) {
  const btn = parent.createEl("button", { attr: { type: "button" } });
  const glyph = btn.createSpan({ cls: "fns-btn-icon", attr: { "aria-hidden": "true" } });
  setIcon(glyph, icon);
  const label = btn.createSpan({ text });
  return { btn, glyph, label };
}

export function installMergeControls(
  group: HTMLElement,
  plan: MergePlan,
  target: (side: Side, line: number, deletion: boolean) => HTMLElement | undefined,
  toggle: (enabled: boolean) => void,
  apply: (result: ReturnType<MergePlan["render"]>, reviewLines: string[]) => void,
) {
  const picks = new Map<number, Set<Side>>();
  const all = control(group, "git-merge", $("ui.compare.merge_all"));
  const mode = control(group, "square", $("ui.compare.selective"));
  mode.btn.setAttribute("aria-pressed", "false");
  mode.btn.setAttribute("title", $("ui.compare.pick_hint"));
  const hasSelectable = plan.changes.some(change =>
    isSelectableChangeSide(change, "local") || isSelectableChangeSide(change, "remote"),
  );
  mode.btn.disabled = !hasSelectable;
  const selected = control(group, "check", "");
  const checkboxes: HTMLButtonElement[] = [];
  const marked = new Set<HTMLElement>();
  const updateCount = () => {
    let count = 0;
    for (const set of picks.values()) count += set.size;
    selected.btn.disabled = count === 0;
    selected.label.setText($("ui.compare.apply", { count }));
  };
  const addChoices = () => {
    let choiceNum = 0;
    plan.changes.forEach((change, index) => {
      const sides = (["local", "remote"] as const).filter(side => isSelectableChangeSide(change, side));
      if (!sides.length) return;
      choiceNum++;
      for (const side of sides) {
        const deletion = change[side] === "";
        const row = target(side, side === "local" ? change.localLine : change.remoteLine, deletion);
        if (!row) continue;
        const count = change[side].match(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/g)?.length ?? 1;
        const rows = [row];
        let sibling = row.nextElementSibling as HTMLElement | null;
        while (sibling && (deletion ? sibling.classList.contains("type-delete") : rows.length < count)) {
          if (deletion || !sibling.classList.contains("type-delete")) rows.push(sibling);
          sibling = sibling.nextElementSibling as HTMLElement | null;
        }
        const label = $(deletion ? "ui.compare.pick_delete" : "ui.compare.pick", { index: choiceNum });
        const btn = row.createEl("button", { cls: "conflict-pick", attr: {
          type: "button", role: "checkbox", "aria-checked": "false", "aria-label": label, title: label,
        } });
        row.prepend(btn);
        checkboxes.push(btn);
        setIcon(btn, "square");
        btn.addEventListener("click", () => {
          const sides = picks.get(index) ?? new Set<Side>();
          if (sides.has(side)) sides.delete(side);
          else sides.add(side);
          if (sides.size) picks.set(index, sides);
          else picks.delete(index);
          const checked = sides.has(side);
          btn.setAttribute("aria-checked", String(checked));
          setIcon(btn, checked ? "square-check" : "square");
          for (const el of rows) {
            if (checked) marked.add(el);
            else marked.delete(el);
            el.toggleClass("is-merge-picked", checked);
          }
          updateCount();
        });
      }
    });
  };
  let enabled = false;
  const setMode = (active: boolean) => {
    enabled = active;
    mode.btn.setAttribute("aria-pressed", String(active));
    setIcon(mode.glyph, active ? "square-check" : "square");
    selected.btn.hidden = !active;
    if (active) addChoices();
    else {
      for (const btn of checkboxes) btn.remove();
      for (const row of marked) row.removeClass("is-merge-picked");
      marked.clear();
      picks.clear();
      checkboxes.length = 0;
    }
    toggle(active);
    updateCount();
  };
  setMode(false);
  mode.btn.addEventListener("click", () => setMode(!enabled));
  const renderDraft = (choices?: typeof picks) => {
    const result = plan.render(choices);
    const reviewLines = plan.changes.filter((change, idx) => change.review &&
      (!choices || choices.get(idx)?.size === 2)).map(change => "L" + change.localLine + "/L" + change.remoteLine);
    apply(result, reviewLines);
  };
  all.btn.addEventListener("click", () => renderDraft());
  selected.btn.addEventListener("click", () => {
    if (enabled && picks.size) renderDraft(picks);
  });
}
