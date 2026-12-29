import { App, Modal, Setting } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { explainPathSyncRules } from "../lib/utils/path_rule_explainer";
import { PathSuggest } from "./path-suggest";

/*
 * Read-only modal that explains why a vault path is synced or skipped
 * according to the sync exclusion rules.
 * 依据同步排除规则、只读解释某条库内路径为何同步或跳过的弹窗。
 *
 * The explanation only reports the rule judgment and never modifies
 * settings, the sync pipeline, or any stored state.
 * 该解释只汇报规则判定，不修改设置、同步流程或任何存储状态。
 */
export class PathRuleExplainerModal extends Modal {
  private plugin: FastSync;
  private initialPath: string;
  private pathInput: HTMLInputElement | HTMLTextAreaElement;
  private resultEl: HTMLElement;

  /**
   * Create the path rule explainer modal.
   * 创建路径规则解释弹窗。
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param initialPath Path to explain initially (defaults to the active file) / 初始解释路径（默认当前文件）
   */
  constructor(app: App, plugin: FastSync, initialPath?: string) {
    super(app);
    this.plugin = plugin;
    // Default to the currently active file in the workspace.
    // 默认取工作区当前打开的文件。
    const activeFile = this.app.workspace.getActiveFile();
    this.initialPath = initialPath !== undefined ? initialPath : (activeFile ? activeFile.path : "");
  }

  /**
   * Render the path input and the explanation when the modal opens.
   * 弹窗打开时渲染路径输入与解释结果。
   */
  onOpen() {
    const { contentEl, titleEl, modalEl } = this;
    modalEl.addClass("fns-path-rule-explainer-modal");
    titleEl.setText($("ui.path_explainer.title"));

    this.resultEl = contentEl.createDiv({ cls: "fns-path-explainer-result" });

    new Setting(contentEl)
      .setName($("ui.path_explainer.path"))
      .setDesc($("ui.path_explainer.path_desc"))
      .addText((text) => {
        this.pathInput = text.inputEl;
        text.setPlaceholder($("ui.path_explainer.path_placeholder"));
        if (this.initialPath) {
          text.setValue(this.initialPath);
        }
        new PathSuggest(this.app, this.pathInput, (value) => {
          (this.pathInput as HTMLInputElement).value = value;
          this.renderExplanation();
        });
      });

    new Setting(contentEl)
      .addButton((btn) => btn
        .setButtonText($("ui.path_explainer.check"))
        .onClick(() => this.renderExplanation())
      )
      .addButton((btn) => btn
        .setButtonText($("ui.button.cancel"))
        .onClick(() => this.close())
      );

    // Recompute as the user types so stale results are never shown for a new path.
    // 输入时即时重算，避免对着新路径显示旧结果。
    this.pathInput.addEventListener("input", () => this.renderExplanation());

    this.renderExplanation();
  }

  /**
   * Render the read-only rule judgment for the current input path.
   * 渲染当前输入路径的规则只读判定。
   */
  private renderExplanation() {
    const rawPath = this.pathInput.value.trim();
    this.resultEl.empty();

    if (!rawPath) {
      this.resultEl.createDiv({ text: $("ui.path_explainer.empty"), cls: "fns-setting-no-results" });
      return;
    }

    const result = explainPathSyncRules(this.plugin, rawPath);

    const summary = this.resultEl.createDiv({ cls: "fns-path-explainer-summary" });
    summary.setText(
      result.excluded ? $("ui.path_explainer.skipped") : $("ui.path_explainer.synced")
    );

    for (const hit of result.whitelistHits) {
      this.addReasonLine($("ui.path_explainer.whitelist_hit", { pattern: hit.pattern }));
    }
    if (result.external) {
      this.addReasonLine($("ui.path_explainer.external"));
    }
    if (result.trash) {
      this.addReasonLine($("ui.path_explainer.trash"));
    }
    for (const pattern of result.extensionHits) {
      this.addReasonLine($("ui.path_explainer.extension_hit", { pattern }));
    }
    for (const hit of result.folderHits) {
      this.addReasonLine($("ui.path_explainer.folder_hit", { pattern: hit.pattern }));
    }

    if (result.configScope) {
      this.resultEl.createDiv({ text: $("ui.path_explainer.config_scope"), cls: "fns-setting-desc" });
    }
    this.resultEl.createDiv({ text: $("ui.path_explainer.note"), cls: "fns-setting-desc" });
  }

  /**
   * Add one reason line to the explanation area.
   * 向解释区域添加一行原因说明。
   * @param text Already localized reason text / 已本地化的原因文本
   */
  private addReasonLine(text: string) {
    const line = this.resultEl.createDiv({ cls: "fns-path-explainer-reason" });
    line.setText(text);
  }

  /**
   * Clear content when the modal closes.
   * 弹窗关闭时清空内容。
   */
  onClose() {
    this.contentEl.empty();
  }
}
