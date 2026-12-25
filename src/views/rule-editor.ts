import { App, MarkdownRenderer, Component, Platform } from "obsidian";
import { PathSuggest, PathSuggestOptions } from "./path-suggest";
import { SyncRule } from "../lib/utils/helpers";
import { $ } from "../i18n/lang";

/**
 * Inline editor for a list of sync rules with auto-save.
 * 支持自动保存的同步规则列表内联编辑器。
 */
export class RuleEditor {
  private containerEl: HTMLElement;
  private app: App;
  private title: string;
  private description: string;
  private rules: SyncRule[];
  private onSave: (rules: SyncRule[]) => void | Promise<void>;
  private showCaseSensitive: boolean;
  private addButtonText: string;
  private inputPlaceholder: string;
  private component: Component;
  private usePathSuggest: boolean;
  private pathSuggestOptions: PathSuggestOptions;
  private saveTimer: number | null = null;
  private lastSavedJson: string = "";

  /**
   * Create a rule editor.
   * 创建规则编辑器。
   * @param containerEl Container element to render into / 渲染目标容器元素
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param title Editor title / 编辑器标题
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
    containerEl: HTMLElement,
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
    this.containerEl = containerEl;
    this.app = app;
    this.title = title;
    this.description = description;
    this.rules = [...rules];
    this.onSave = onSave;
    this.showCaseSensitive = showCaseSensitive;
    this.addButtonText = addButtonText || $("ui.button.add_rule") || "Add Rule";
    this.inputPlaceholder = inputPlaceholder || $("setting.sync.exclude_placeholder");
    this.component = new Component();
    this.usePathSuggest = usePathSuggest;
    this.pathSuggestOptions = pathSuggestOptions;
    
    // Initialize the last saved state
    // 初始化最后一次保存的状态
    this.lastSavedJson = JSON.stringify(this.getFilteredRules());
  }

  /**
   * Get a copy of rules with non-empty patterns.
   * 获取模式非空的规则副本。
   * @returns Filtered rule list / 过滤后的规则列表
   */
  private getFilteredRules(): SyncRule[] {
    return this.rules
      .filter((r: SyncRule) => r.pattern && r.pattern.trim() !== "")
      .map((r: SyncRule) => ({ ...r }));
  }

  /**
   * Render the rule list and controls.
   * 渲染规则列表和控件。
   */
  render() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("fns-rule-editor");

    if (this.description) {
      const descEl = containerEl.createDiv("fns-rule-editor-desc");
      void MarkdownRenderer.render(this.app, this.description, descEl, "", this.component);
    }

    if (this.rules.length > 0) {
      const listEl = containerEl.createDiv("fns-rule-list");

      this.rules.forEach((rule: SyncRule, index: number) => {
        const rowEl = listEl.createDiv("fns-rule-row");

        // Input field
        // 输入框
        const inputEl = rowEl.createEl("textarea", {
          cls: "fns-rule-input fns-rule-textarea",
          placeholder: this.inputPlaceholder,
          attr: { rows: "1", wrap: "off" }
        });
        inputEl.value = rule.pattern;

        const updateHeight = (el: HTMLTextAreaElement, forceExpand: boolean) => {
          if (forceExpand && (el.scrollWidth > el.clientWidth || el.scrollHeight > 32)) {
            el.setAttr("wrap", "soft");
            // Temporarily apply auto-height class to measure natural scrollHeight before setting dynamic height
            // 临时应用自适应高度类以测量自然 scrollHeight，再设置动态高度
            el.removeClass("fns-rule-textarea-base");
            el.setCssProps({ height: "" });
            el.addClass("fns-rule-textarea-auto");
            const targetHeight = el.scrollHeight;
            el.removeClass("fns-rule-textarea-auto");
            el.setCssProps({ height: `${targetHeight}px` });
          } else {
            el.setAttr("wrap", "off");
            // Clear inline height to allow CSS class to take effect
            // 清除内联高度，允许类名生效
            el.removeClass("fns-rule-textarea-auto");
            el.setCssProps({ height: "" });
            el.addClass("fns-rule-textarea-base");
          }
        };

        const handleInput = () => {
          const val = inputEl.value;
          this.rules[index].pattern = val;
          updateHeight(inputEl, true);
          // Delayed save
          // 延时保存
          this.save(false);
        };

        inputEl.addEventListener("input", handleInput);
        inputEl.addEventListener("change", handleInput);

        inputEl.addEventListener("focus", () => {
          updateHeight(inputEl, true);
          if (Platform.isMobile) {
            window.setTimeout(() => {
              inputEl.scrollIntoView({ behavior: "smooth", block: "center" });
            }, 300);
          }
        });

        inputEl.addEventListener("blur", () => {
          updateHeight(inputEl, false);
          // Save immediately on blur if there are changes and timer is running
          // 失去焦点时，如果有变更且计时器在跑，立即执行保存
          this.save(true);
        });

        inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
          if (e.key === "Enter") {
            // Only execute blur logic if the suggestion menu is not open
            // 如果建议菜单没打开，才执行失去焦点逻辑
            const suggestContainer = activeDocument.querySelector(".suggestion-container");
            const isSuggestVisible = suggestContainer && (suggestContainer as HTMLElement).style.display !== "none";
            
            if (!isSuggestVisible) {
              e.preventDefault();
              inputEl.blur();
            }
          }
        });

        // Initial height adjustment
        // 初始高度调整
        window.setTimeout(() => updateHeight(inputEl, false), 50);

        if (this.usePathSuggest) {
          new PathSuggest(this.app, inputEl, (val) => {
            this.rules[index].pattern = val;
            updateHeight(inputEl, true);
            // Better to save immediately after completion selection
            // 补全选择后立即保存比较好
            this.save(true);
          }, this.pathSuggestOptions);
        }

        // Case sensitive toggle (Aa)
        // 大小写敏感开关 (Aa)
        if (this.showCaseSensitive) {
          const caseBtn = rowEl.createEl("button", {
            text: "Aa",
            cls: "fns-case-toggle" + (rule.caseSensitive ? " is-active" : ""),
            title: "Case sensitive"
          });
          caseBtn.onclick = () => {
            this.rules[index].caseSensitive = !this.rules[index].caseSensitive;
            caseBtn.toggleClass("is-active", this.rules[index].caseSensitive);
            // Save immediately after toggling
            // 切换开关立即保存
            this.save(true);
          };
        }

        // Delete button
        // 删除按钮
        const deleteBtn = rowEl.createEl("button", {
          text: $("ui.button.delete") || "Delete",
          cls: "fns-rule-delete",
          title: $("ui.button.delete")
        });
        deleteBtn.onclick = () => {
          this.rules.splice(index, 1);
          // Save immediately after deletion
          // 删除后立即保存
          this.save(true);
          this.render();
        };
      });
    }

    // Add rule button
    // 添加规则按钮
    const addContainer = containerEl.createDiv("fns-rule-add-container");
    const addBtn = addContainer.createEl("button", {
      text: this.addButtonText,
      cls: "fns-rule-add"
    });
    addBtn.onclick = () => {
      this.rules.push({ pattern: "", caseSensitive: false });
      this.render();
    };

    // Ensure no auto-focus on opening to prevent mobile keyboard from popping up
    // 确保打开时不自动聚焦输入框，防止移动端键盘弹出
    const preventAutoFocus = () => {
      const activeEl = activeDocument.activeElement;
      if ((activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) && containerEl.contains(activeEl)) {
        (activeEl as HTMLElement).blur();
      }
    };
    
    preventAutoFocus();
    // Execute once with delay to catch auto-focus behavior after some components initialize
    // 延迟执行一次，捕获某些组件初始化后的自动聚焦行为
    window.setTimeout(preventAutoFocus, 50);
    window.setTimeout(preventAutoFocus, 150);
  }

  /**
   * Save filtered rules immediately or after a debounce delay.
   * 立即或延时防抖保存过滤后的规则。
   * @param immediate Whether to save immediately / 是否立即保存
   */
  private save(immediate: boolean = false) {
    const rulesToSave = this.getFilteredRules();
    const currentJson = JSON.stringify(rulesToSave);
    
    // Skip saving if there are no substantive changes
    // 如果没有实质性修改，不执行保存
    if (currentJson === this.lastSavedJson) {
      return;
    }

    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    const performSave = () => {
      this.lastSavedJson = currentJson;
      void this.onSave(rulesToSave);
      this.saveTimer = null;
    };

    if (immediate) {
      performSave();
    } else {
      // Save after a 2s delay
      // 延时 2s 保存
      this.saveTimer = window.setTimeout(performSave, 2000);
    }
  }
  
  /**
   * Load the internal render component.
   * 加载内部渲染组件。
   */
  load() {
    this.component.load();
  }
  
  /**
   * Unload the internal render component.
   * 卸载内部渲染组件。
   */
  unload() {
    this.component.unload();
  }
}
