import { App, Modal } from "obsidian";
import { SyncRule } from "../lib/utils/helpers";
import { RuleEditor } from "./rule-editor";
import { PathSuggestOptions } from "./path-suggest";

/**
 * Modal wrapper around RuleEditor for editing sync rules.
 * 包装 RuleEditor 的同步规则编辑弹窗。
 */
export class RuleEditorModal extends Modal {
  private editor: RuleEditor;

  /**
   * Create the rule editor modal.
   * 创建规则编辑弹窗。
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param title Modal title / 弹窗标题
   * @param description Markdown description text / Markdown 描述文本
   * @param rules Initial rule list / 初始规则列表
   * @param onSave Callback invoked with saved rules / 保存规则时调用的回调
   * @param showCaseSensitive Whether to show the case-sensitive toggle / 是否显示大小写敏感开关
   * @param addButtonText Optional add-button text / 可选的添加按钮文本
   * @param inputPlaceholder Optional input placeholder / 可选的输入框占位符
   * @param usePathSuggest Whether to enable path suggestions / 是否启用路径补全
   * @param pathSuggestOptions Path suggestion options / 路径补全选项
   */
  constructor(
    app: App,
    title: string,
    description: string,
    rules: SyncRule[],
    onSave: (rules: SyncRule[]) => void | Promise<void>,
    showCaseSensitive: boolean = true,
    addButtonText?: string,
    inputPlaceholder?: string,
    usePathSuggest: boolean = false,
    pathSuggestOptions: PathSuggestOptions = {}
  ) {
    super(app);
    this.titleEl.setText(title);
    this.editor = new RuleEditor(
      this.contentEl,
      app,
      title,
      description,
      rules,
      onSave,
      showCaseSensitive,
      addButtonText,
      inputPlaceholder,
      usePathSuggest,
      pathSuggestOptions
    );
  }

  /**
   * Load and render the editor when the modal opens.
   * 弹窗打开时加载并渲染编辑器。
   */
  onOpen() {
    this.modalEl.addClass("fns-rule-editor-modal-container");
    this.editor.load();
    this.editor.render();

    // Delay to counteract the default auto-focus behavior of Obsidian Modal
    // 延迟处理以抵消 Obsidian Modal 默认的自动聚焦行为
    window.setTimeout(() => {
      const activeEl = activeDocument.activeElement;
      if ((activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) && this.contentEl.contains(activeEl)) {
        (activeEl as HTMLElement).blur();
      }
    }, 50);
  }

  /**
   * Clear content and unload the editor when closed.
   * 弹窗关闭时清空内容并卸载编辑器。
   */
  onClose() {
    this.contentEl.empty();
    this.editor.unload();
  }
}
