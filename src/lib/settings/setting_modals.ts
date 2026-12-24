import { App, Modal } from "obsidian";
import { showSyncNotice } from "../utils/helpers";
import { $ } from "../../i18n/lang";

/**
 * 优雅的原生输入模态框，用于指定版本安装等输入场景
 * Elegant native input modal for version installation and other text input scenarios
 */
export class InputModal extends Modal {
  private onSubmit: (value: string) => void;
  private inputEl: HTMLInputElement;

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

    // 绑定 Enter 键触发提交 / Bind Enter key to submit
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

  private submit() {
    const val = this.inputEl.value.trim();
    this.close();
    if (val) {
      this.onSubmit(val);
    } else {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号");
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * 优雅的原生库名输入模态框，用于点击库名输入框时弹出进行修改
 * Native modal for editing the remote vault name with confirmation warning
 */
export class VaultNameModal extends Modal {
  private onSubmit: (value: string) => Promise<void> | void;
  private currentValue: string;
  private inputEl: HTMLInputElement;

  constructor(
    app: App,
    currentValue: string,
    onSubmit: (value: string) => Promise<void> | void
  ) {
    super(app);
    this.currentValue = currentValue;
    this.onSubmit = onSubmit;
  }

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

    // 选中全部文本 / Select all text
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

  onClose() {
    this.contentEl.empty();
  }
}
