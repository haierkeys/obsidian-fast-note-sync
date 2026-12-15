import { Root, createRoot } from "react-dom/client";
import { Modal, App, setIcon } from "obsidian";
import * as React from "react";

import { HistoryView } from "./history-view";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


export class NoteHistoryModal extends Modal {
    private root: Root | null = null;

    constructor(app: App, private plugin: FastSync, private filePath: string) {
        super(app);
    }

    onOpen() {
        this.openWithKind("note");
    }

    onClose() {
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }

    protected openWithKind(kind: "note" | "setting") {
        const { contentEl, titleEl } = this;
        this.containerEl.addClass("note-history-modal");

        titleEl.empty();
        const iconSpan = titleEl.createSpan({ cls: "title-prefix" });
        setIcon(iconSpan, "history");
        const title = kind === "setting" ? $("ui.history.setting_title") : $("ui.history.title");
        iconSpan.createSpan({ text: ` ${title}：` });
        titleEl.createSpan({ text: this.filePath, cls: "title-path" });

        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.root = createRoot(contentEl);
        this.root.render(
            <HistoryView plugin={this.plugin} filePath={this.filePath} kind={kind} />
        );
    }
}

export class SettingHistoryModal extends NoteHistoryModal {
    onOpen() {
        this.openWithKind("setting");
    }
}
