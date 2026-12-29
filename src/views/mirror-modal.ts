import { FuzzySuggestModal, Modal, Setting, Notice } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { MirrorReview, type Change, type Direction, type FileTarget } from "../lib/sync/mirror";

export class MirrorModal extends Modal {
  private opened = false;

  constructor(private plugin: FastSync, private direction: Direction, private loaded: () => boolean,
              private target?: FileTarget, private onSuccess?: () => void) {
    super(plugin.app);
  }

  onOpen() {
    this.opened = true;
    const title = this.target?.retryDelete ? $("mirror.retryDelete") : this.target
      ? $(this.direction === "pull" ? "mirror.pullFile" : "mirror.pushFile") : $(`mirror.${this.direction}`);
    this.setTitle(title);
    this.contentEl.addClass("fns-mirror-review");
    const {settings, websocket} = this.plugin;
    if (!settings.manualSyncEnabled || !settings.syncEnabled || !websocket.isAuth ||
        (this.direction !== "pull" && settings.readonlySyncEnabled)) {
      this.contentEl.createEl("p", {text: $("mirror.requirements")});
      return;
    }
    this.contentEl.createEl("p", {text: settings.vault + " · " + (this.plugin.runApi || settings.api)});
    const hint = this.target?.retryDelete ? $("mirror.retryDeleteHint") : this.target
      ? $(this.direction === "pull" ? "mirror.pullFileHint" : "mirror.pushFileHint")
      : $(this.direction === "cleanup" ? "mirror.cleanupHint" : "mirror.warning");
    this.contentEl.createEl("p", {text: hint});
    const status = this.contentEl.createEl("p", {text: $("mirror.scanning")});
    const review = new MirrorReview(this.plugin, this.direction, () => this.opened, this.loaded, this.target);
    void review.scan().then(changes => {
      if (!this.opened) return;
      if (!changes.length) {
        status.setText($("mirror.empty"));
        return;
      }
      const selective = this.direction === "cleanup";
      const chosen = new Set<Change>(selective ? [] : changes);
      const list = this.contentEl.createDiv();
      const controls = this.contentEl.createDiv();
      const update = () => {
        status.setText($("mirror.selected") + " " + chosen.size + " / " + changes.length);
        controls.empty();
        if (!chosen.size) return;
        new Setting(controls).addButton(button => button.setButtonText($("mirror.review")).onClick(() => {
          controls.empty();
          list.empty();
          for (const c of chosen) list.createEl("p", {text: $(`mirror.${c.op}`) + " · " + c.path});
          new Setting(controls).setName(title).addButton(confirm => confirm
            .setButtonText($("mirror.apply")).setClass("mod-warning").onClick(async () => {
              controls.empty();
              list.empty();
              const updateProgress = (done: number) => status.setText($("mirror.done") + " " + done + " / " + chosen.size);
              updateProgress(0);
              try {
                await review.apply(chosen, updateProgress);
                if (this.loaded()) this.onSuccess?.();
              } catch {
                status.setText($("mirror.failed") + " " + review.completed + " / " + chosen.size);
              }
            }));
        }));
      };
      for (const c of changes) {
        const label = $(`mirror.${c.op}`) + (c.excluded ? " · " + $("mirror.excluded") : "");
        if (!selective) list.createEl("p", {text: label + " · " + c.path});
        else new Setting(list).setName(c.path).setDesc(label).addToggle(toggle => toggle.setValue(false).onChange(value => {
          if (value) chosen.add(c);
          else chosen.delete(c);
          update();
        }));
      }
      update();
    }).catch(() => status.setText($(this.target ? "mirror.fileUnavailable" : "mirror.failed")));
  }

  onClose() {
    this.opened = false;
    this.contentEl.empty();
  }
}

type FileChoice = { path:string; direction:"pull" | "push" };

export async function pickMirrorFile(plugin: FastSync, loaded: () => boolean) {
  const {api, apiToken, vault} = plugin.settings;
  const server = plugin.runApi;
  const current = () => loaded() && plugin.settings.api === api && plugin.settings.apiToken === apiToken &&
    plugin.settings.vault === vault && plugin.runApi === server;
  if (!plugin.settings.manualSyncEnabled || !plugin.settings.syncEnabled || !plugin.websocket.isAuth) {
    new Notice($("mirror.requirements"));
    return;
  }
  const notice = new Notice($("mirror.scanning"), 0);
  try {
    const items = await new MirrorReview(plugin, "pull", current, loaded).fileOptions();
    if (!current()) return;
    if (!items.length) {
      new Notice($("mirror.empty"));
      return;
    }
    class Picker extends FuzzySuggestModal<FileChoice> {
      getItems() { return items; }
      getItemText(item: FileChoice) {
        return $(item.direction === "pull" ? "mirror.pullFile" : "mirror.pushFile") + " · " + item.path;
      }
      onChooseItem(item: FileChoice) {
        if (!current() || !plugin.canMirrorFile(item.direction, item.path)) {
          new Notice($("mirror.fileUnavailable"));
          return;
        }
        plugin.openMirrorReview(item.direction, item.path);
      }
    }
    const picker = new Picker(plugin.app);
    picker.setPlaceholder($("mirror.pickFile"));
    picker.open();
  } catch {
    if (current()) new Notice($("mirror.fileUnavailable"));
  } finally {
    notice.hide();
  }
}
