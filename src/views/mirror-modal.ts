import { Modal, Setting } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { MirrorReview, type Change, type Direction } from "../lib/sync/mirror";

export class MirrorModal extends Modal {
  private opened = false;

  constructor(private plugin: FastSync, private direction: Direction, private loaded: () => boolean) {
    super(plugin.app);
  }

  onOpen() {
    this.opened = true;
    this.setTitle($(`mirror.${this.direction}`));
    const {settings, websocket} = this.plugin;
    if (!settings.manualSyncEnabled || !settings.syncEnabled || !websocket.isAuth ||
        (this.direction !== "pull" && settings.readonlySyncEnabled)) {
      this.contentEl.createEl("p", {text: $("mirror.requirements")});
      return;
    }
    this.contentEl.createEl("p", {text: settings.vault + " · " + (this.plugin.runApi || settings.api)});
    this.contentEl.createEl("p", {text: this.direction === "cleanup" ? $("mirror.cleanupHint") : $("mirror.warning")});
    const status = this.contentEl.createEl("p", {text: $("mirror.scanning")});
    const review = new MirrorReview(this.plugin, this.direction, () => this.opened, this.loaded);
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
          new Setting(controls).setName($(`mirror.${this.direction}`)).addButton(confirm => confirm
            .setButtonText($("mirror.apply")).setClass("mod-warning").onClick(async () => {
              controls.empty();
              list.empty();
              const updateProgress = (done: number) => status.setText($("mirror.done") + " " + done + " / " + chosen.size);
              updateProgress(0);
              try {
                await review.apply(chosen, updateProgress);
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
    }).catch(() => status.setText($("mirror.failed")));
  }

  onClose() {
    this.opened = false;
    this.contentEl.empty();
  }
}
