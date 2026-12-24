import { App, Modal } from "obsidian";
import { showSyncNotice } from "../utils/helpers";
import { $ } from "../../i18n/lang";

/**
 * Native input modal for version installation and other text input scenarios.
 * 原生输入模态框，用于指定版本安装等文本输入场景。
 */
export class InputModal extends Modal {
  private onSubmit: (value: string) => void;
  private inputEl: HTMLInputElement;

  /**
   * Creates an InputModal instance.
   * 创建 InputModal 实例。
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param titleStr Modal title text / 模态框标题文本
   * @param descStr Modal description text / 模态框描述文本
   * @param placeholderStr Placeholder text for the input field / 输入框占位符文本
   * @param onSubmit Callback invoked with the trimmed input value / 提交去空格后输入值的回调函数
   */
  constructor(
    app: App,
    private titleStr: string,
    private descStr: string,
    private placeholderStr: string,
    onSubmit: (value: string) => void
  ) {
    super(app);
    this.onSubmit = onSubmit;
  }

  /**
   * Renders the modal title, description, input field, and action buttons when opened.
   * 模态框打开时渲染标题、描述、输入框与操作按钮。
   */
  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.titleStr);

    contentEl.createEl("p", {
      text: this.descStr,
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: this.placeholderStr
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.focus();

    // Bind Enter key to submit
    // 绑定 Enter 键触发提交
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $("ui.button.confirm") || "确认"
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => this.submit();

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  /**
   * Validates the input value, closes the modal, and invokes the submit callback.
   * 校验输入值、关闭模态框并调用提交回调。
   */
  private submit() {
    const val = this.inputEl.value.trim();
    this.close();
    if (val) {
      this.onSubmit(val);
    } else {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号");
    }
  }

  /**
   * Clears the modal content when closed.
   * 模态框关闭时清空内容容器。
   */
  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Native modal for editing the remote vault name with a confirmation warning.
 * 原生库名输入模态框，用于点击库名输入框时弹出修改并提示确认风险。
 */
export class VaultNameModal extends Modal {
  private onSubmit: (value: string) => Promise<void> | void;
  private currentValue: string;
  private inputEl: HTMLInputElement;

  /**
   * Creates a VaultNameModal instance.
   * 创建 VaultNameModal 实例。
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param currentValue Current remote vault name / 当前远端笔记库名称
   * @param onSubmit Callback invoked when a new vault name is confirmed / 确认新库名后调用的回调函数
   */
  constructor(
    app: App,
    currentValue: string,
    onSubmit: (value: string) => Promise<void> | void
  ) {
    super(app);
    this.currentValue = currentValue;
    this.onSubmit = onSubmit;
  }

  /**
   * Renders the vault name confirmation modal and selects existing text on open.
   * 模态框打开时渲染库名确认表单并自动全选当前文本。
   */
  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("setting.remote.vault_name_confirm_title") || "确认修改远端笔记库名");

    contentEl.createEl("p", {
      text: $("setting.remote.vault_name_confirm_desc") || "修改远端笔记库名将会清空本地同步时间缓存，并在下一次同步时重新同步所有笔记。确定要修改吗？",
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: $("setting.remote.vault_name")
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.value = this.currentValue;
    this.inputEl.focus();

    // Select all text
    // 选中全部文本
    this.inputEl.select();

    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $("ui.button.confirm") || "确认"
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => this.submit();

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  /**
   * Validates the new vault name, closes the modal, and invokes onSubmit if changed.
   * 校验新库名、关闭模态框，并在值发生变化时调用 onSubmit。
   */
  private async submit() {
    const val = this.inputEl.value.trim();
    if (!val) {
      showSyncNotice($("setting.remote.vault_name_empty") || "库名不能为空！");
      return;
    }
    this.close();
    if (val !== this.currentValue) {
      await this.onSubmit(val);
    }
  }

  /**
   * Clears the modal content when closed.
   * 模态框关闭时清空内容容器。
   */
  onClose() {
    this.contentEl.empty();
  }
}
