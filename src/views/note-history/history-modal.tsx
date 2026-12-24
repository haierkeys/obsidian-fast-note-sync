import { Root, createRoot } from "react-dom/client";
import { Modal, App, setIcon } from "obsidian";

import { HistoryView } from "./history-view";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * Modal that displays the version history of a note.
 * 展示笔记版本历史的模态框。
 */
export class NoteHistoryModal extends Modal {
    private root: Root | null = null;

    /**
     * Create the note history modal.
     * 创建笔记历史模态框。
     * @param app Obsidian app instance / Obsidian 应用实例
     * @param plugin Plugin instance / 插件实例
     * @param filePath Path of the note / 笔记路径
     */
    constructor(app: App, private plugin: FastSync, private filePath: string) {
        super(app);
    }

    /**
     * Set up the title and mount the React history view.
     * 设置标题并挂载 React 历史视图。
     */
    onOpen() {
        const { contentEl, titleEl } = this;
        this.containerEl.addClass("note-history-modal");

        titleEl.empty();
        const iconSpan = titleEl.createSpan({ cls: "title-prefix" });
        setIcon(iconSpan, "history");
        iconSpan.createSpan({ text: ` ${$("ui.history.title")}：` });
        titleEl.createSpan({ text: this.filePath, cls: "title-path" });

        this.root = createRoot(contentEl);
        this.root.render(
            <HistoryView plugin={this.plugin} filePath={this.filePath} />
        );
    }

    /**
     * Unmount the React root and clear content.
     * 卸载 React 根节点并清空内容。
     */
    onClose() {
        if (this.root) {
            this.root.unmount();
        }
        this.contentEl.empty();
    }
}
