import { Modal, setIcon, TFolder } from "obsidian";

import type FastSync from "../main";
import type { LogCategory } from "../lib/sync/sync_log_manager";
import { $ } from "../i18n/lang";
import { dumpError, parseRules, showSyncNotice } from "../lib/utils/helpers";
import {
  applyLogRuleToPlugin,
  buildLogRuleTypeOptions,
  inspectLogRuleTarget,
  isLogRuleDuplicate,
  type LogRuleScopeOption,
  type LogRuleTargetInfo,
  type LogRuleType,
  type LogRuleTypeOption,
} from "../lib/settings/log_rule_actions";

const RULE_TYPE_ICONS: Readonly<Record<LogRuleType, string>> = {
  exclude: "ban",
  whitelist: "shield-check",
  extension: "file-x",
  configDir: "folder-cog",
};

function getRuleTypeLabel(type: LogRuleType): string {
  switch (type) {
    case "exclude":
      return $("ui.log.rule_type_exclude");
    case "whitelist":
      return $("ui.log.rule_type_whitelist");
    case "extension":
      return $("ui.log.rule_type_extension");
    case "configDir":
      return $("ui.log.rule_type_config_dir");
  }
}

function getRuleTypeDesc(type: LogRuleType, target: LogRuleTargetInfo): string {
  switch (type) {
    case "exclude":
      return $("ui.log.rule_type_exclude_desc");
    case "whitelist":
      return $("ui.log.rule_type_whitelist_desc");
    case "extension":
      return $("ui.log.rule_type_extension_desc", { ext: target.extension || "" });
    case "configDir":
      return $("ui.log.rule_type_config_dir_desc");
  }
}

function getScopeTag(scope: LogRuleScopeOption, allScopes: readonly LogRuleScopeOption[]): string {
  if (scope.kind === "file") return $("ui.log.rule_scope_file");
  if (scope.kind === "virtual") return $("ui.log.rule_scope_virtual");
  if (scope.kind === "extension") return $("ui.log.rule_scope_ext");
  const dirScopes = allScopes.filter((s) => s.kind === "folder" || s.kind === "configDir");
  const dirIndex = dirScopes.indexOf(scope);
  if (dirIndex <= 0) return $("ui.log.rule_scope_dir");
  if (dirIndex === dirScopes.length - 1 && dirScopes.length > 1) return $("ui.log.rule_scope_top");
  return $("ui.log.rule_scope_parent");
}

/**
 * 渲染完整路径并在每个 `/` 后插入 `<wbr>` 软换行点：
 * 在手机端窄屏上自动按目录边界折行展示完整路径，杜绝菜单/单行省略号截断。
 * Render the complete path with `<wbr>` after every `/` so mobile screens wrap cleanly
 * at directory boundaries and never hide deep paths behind ellipsis truncation.
 */
function renderFullWrappablePath(container: HTMLElement, pathText: string): void {
  const parts = pathText.split("/");
  parts.forEach((segment, idx) => {
    const isLast = idx === parts.length - 1;
    if (isLast) {
      container.createSpan({ cls: "fns-add-rule-path-leaf", text: segment });
    } else {
      container.appendText(`${segment}/`);
      container.createEl("wbr");
    }
  });
}

/**
 * 同步日志两步「加入同步规则」弹窗：
 * 第 1 步选类型（排除排在第一项），第 2 步从具体文件到各级上级目录逐层选择范围。
 * 2-step "Add to sync rules" modal from the Sync Log view:
 * Step 1 picks rule type (Exclude first), Step 2 picks scope from concrete file up through ancestor folders.
 */
export class AddLogRuleModal extends Modal {
  private target: LogRuleTargetInfo | null = null;
  private typeOptions: LogRuleTypeOption[] = [];
  private step: 1 | 2 = 1;
  private selectedType: LogRuleType = "exclude";
  private selectedScopeId = "";
  private saving = false;

  constructor(
    private plugin: FastSync,
    private rawPath: string,
    private category?: LogCategory
  ) {
    super(plugin.app);
  }

  onOpen(): void {
    this.modalEl.addClass("fns-add-rule-modal");
    this.titleEl.setText($("ui.log.rule_modal_title"));

    const abstractFile = this.plugin.app?.vault?.getAbstractFileByPath?.(this.rawPath);
    const isExistingFolder = typeof TFolder !== "undefined" && abstractFile instanceof TFolder;

    this.target = inspectLogRuleTarget(this.rawPath, {
      category: this.category,
      configDir: this.plugin.app?.vault?.configDir,
      virtualPrefix: this.plugin.localStorageManager?.syncPathPrefix,
      isFolder: isExistingFolder,
    });

    if (!this.target) {
      this.close();
      return;
    }

    this.typeOptions = buildLogRuleTypeOptions(this.target);
    this.step = 1;
    this.selectedType = "exclude";
    this.selectedScopeId = "";
    this.saving = false;
    this.render();
  }

  onClose(): void {
    this.saving = false;
    this.contentEl.empty();
  }

  private getActiveTypeOption(): LogRuleTypeOption | undefined {
    return this.typeOptions.find((opt) => opt.type === this.selectedType);
  }

  private getActiveScope(): LogRuleScopeOption | undefined {
    const typeOpt = this.getActiveTypeOption();
    if (!typeOpt || typeOpt.scopes.length === 0) return undefined;
    return typeOpt.scopes.find((s) => s.id === this.selectedScopeId) ?? typeOpt.scopes[0];
  }

  private selectRuleType(typeOpt: LogRuleTypeOption): void {
    if (!typeOpt.enabled || this.saving) return;
    this.selectedType = typeOpt.type;
    this.selectedScopeId = typeOpt.scopes[0]?.id ?? "";
    this.step = 2;
    this.render();
  }

  private async confirmAddRule(): Promise<void> {
    if (this.saving) return;
    const typeOpt = this.getActiveTypeOption();
    const scope = this.getActiveScope();
    if (!typeOpt || !scope) return;

    this.saving = true;
    this.render();
    try {
      const result = await applyLogRuleToPlugin(this.plugin, typeOpt.type, scope);
      if (result.status === "duplicate") {
        showSyncNotice($("ui.log.rule_already_exists", { target: scope.targetPath }), 3000);
        this.saving = false;
        this.render();
        return;
      }
      showSyncNotice(
        $("ui.log.rule_added", { type: getRuleTypeLabel(typeOpt.type), target: scope.targetPath }),
        3000
      );
      this.close();
    } catch (error) {
      dumpError("Failed to add sync rule from sync log:", error);
      showSyncNotice($("ui.log.rule_save_failed"), 4000);
      this.saving = false;
      this.render();
    }
  }

  private render(): void {
    const { contentEl, target } = this;
    contentEl.empty();
    if (!target) return;

    // 顶部完整展示来源路径（支持手机端按目录边界自动折行，不省略）
    const sourceBox = contentEl.createDiv({ cls: "fns-add-rule-source" });
    const sourcePathEl = sourceBox.createEl("code", { cls: "fns-add-rule-source-path" });
    renderFullWrappablePath(sourcePathEl, target.normalizedPath);

    // 两步进度指示栏
    const stepper = contentEl.createDiv({ cls: "fns-add-rule-stepper" });
    const step1El = stepper.createEl("button", {
      type: "button",
      cls: `fns-add-rule-step${this.step === 1 ? " is-active" : " is-done"}`,
      text: $("ui.log.rule_step_type"),
    });
    step1El.disabled = this.step === 1 || this.saving;
    step1El.addEventListener("click", () => {
      if (this.saving || this.step === 1) return;
      this.step = 1;
      this.render();
    });

    const sepEl = stepper.createSpan({ cls: "fns-add-rule-step-sep" });
    setIcon(sepEl, "chevron-right");

    const step2Label = this.step === 2
      ? `${$("ui.log.rule_step_scope")} · ${getRuleTypeLabel(this.selectedType)}`
      : $("ui.log.rule_step_scope");
    stepper.createSpan({
      cls: `fns-add-rule-step${this.step === 2 ? " is-active" : ""}`,
      text: step2Label,
    });

    if (this.step === 1) {
      this.renderStepType(contentEl, target);
    } else {
      this.renderStepScope(contentEl);
    }
  }

  private renderStepType(container: HTMLElement, target: LogRuleTargetInfo): void {
    const list = container.createDiv({ cls: "fns-add-rule-type-list" });
    for (const option of this.typeOptions) {
      const btn = list.createEl("button", {
        type: "button",
        cls: `fns-add-rule-type-card${option.type === "exclude" ? " is-primary" : ""}${option.enabled ? "" : " is-disabled"}`,
      });
      btn.disabled = !option.enabled || this.saving;

      const iconWrap = btn.createSpan({ cls: "fns-add-rule-type-icon" });
      setIcon(iconWrap, RULE_TYPE_ICONS[option.type]);

      const textWrap = btn.createDiv({ cls: "fns-add-rule-type-body" });
      const titleRow = textWrap.createDiv({ cls: "fns-add-rule-type-title-row" });
      titleRow.createSpan({ cls: "fns-add-rule-type-title", text: getRuleTypeLabel(option.type) });
      if (option.type === "extension" && target.extension) {
        titleRow.createSpan({ cls: "fns-add-rule-chip", text: target.extension });
      }
      const desc = option.enabled
        ? getRuleTypeDesc(option.type, target)
        : (option.disabledReasonKey ? $(option.disabledReasonKey) : "");
      if (desc) {
        textWrap.createDiv({ cls: "fns-add-rule-type-desc", text: desc });
      }

      if (option.enabled) {
        const arrow = btn.createSpan({ cls: "fns-add-rule-type-arrow" });
        setIcon(arrow, "chevron-right");
        btn.addEventListener("click", () => this.selectRuleType(option));
      }
    }

    const footer = container.createDiv({ cls: "fns-add-rule-footer" });
    const cancelBtn = footer.createEl("button", { type: "button", text: $("ui.button.cancel") });
    cancelBtn.addEventListener("click", () => this.close());
  }

  private renderStepScope(container: HTMLElement): void {
    const typeOpt = this.getActiveTypeOption();
    const activeScope = this.getActiveScope();
    if (!typeOpt || !activeScope) return;

    const existingRules = parseRules(this.plugin.settings[typeOpt.settingKey] || "");
    const list = container.createDiv({ cls: "fns-add-rule-scope-list", attr: { role: "radiogroup" } });

    for (const scope of typeOpt.scopes) {
      const isSelected = scope.id === activeScope.id;
      const isDup = isLogRuleDuplicate(existingRules, typeOpt.type, {
        pattern: scope.pattern,
        caseSensitive: scope.caseSensitive,
      });

      const itemBtn = list.createEl("button", {
        type: "button",
        cls: `fns-add-rule-scope-item${isSelected ? " is-selected" : ""}${isDup ? " is-duplicate" : ""}`,
        attr: { role: "radio", "aria-checked": String(isSelected) },
      });
      itemBtn.disabled = this.saving;

      // 第 1 行：准确简短的范围词 + 可选「已存在」标记
      const headRow = itemBtn.createDiv({ cls: "fns-add-rule-scope-head" });
      headRow.createSpan({
        cls: "fns-add-rule-scope-tag",
        text: getScopeTag(scope, typeOpt.scopes),
      });
      if (isDup) {
        headRow.createSpan({
          cls: "fns-add-rule-exists-tag",
          text: $("ui.log.rule_exists_badge"),
        });
      }

      // 第 2 行：100% 完整路径（手机端按 `/` 软换行，不截断、不省略）
      const pathEl = itemBtn.createDiv({ cls: "fns-add-rule-scope-path" });
      renderFullWrappablePath(pathEl, scope.targetPath);

      itemBtn.addEventListener("click", () => {
        if (this.saving || this.selectedScopeId === scope.id) return;
        this.selectedScopeId = scope.id;
        this.render();
      });
    }

    // 规则预览区
    const preview = container.createDiv({ cls: "fns-add-rule-preview" });
    preview.createDiv({ cls: "fns-add-rule-preview-label", text: $("ui.log.rule_preview_label") });
    const previewCode = preview.createEl("code", { cls: "fns-add-rule-preview-code" });
    renderFullWrappablePath(previewCode, activeScope.pattern);

    const activeIsDup = isLogRuleDuplicate(existingRules, typeOpt.type, {
      pattern: activeScope.pattern,
      caseSensitive: activeScope.caseSensitive,
    });

    const footer = container.createDiv({ cls: "fns-add-rule-footer" });
    const backBtn = footer.createEl("button", { type: "button", text: $("ui.log.rule_back") });
    backBtn.disabled = this.saving;
    backBtn.addEventListener("click", () => {
      if (this.saving) return;
      this.step = 1;
      this.render();
    });

    const spacer = footer.createDiv({ cls: "fns-add-rule-footer-spacer" });
    spacer.setAttribute("aria-hidden", "true");

    const cancelBtn = footer.createEl("button", { type: "button", text: $("ui.button.cancel") });
    cancelBtn.disabled = this.saving;
    cancelBtn.addEventListener("click", () => this.close());

    const confirmBtn = footer.createEl("button", {
      type: "button",
      cls: "mod-cta",
      text: activeIsDup ? $("ui.log.rule_exists_badge") : $("ui.log.rule_confirm"),
    });
    confirmBtn.disabled = this.saving;
    confirmBtn.addEventListener("click", () => {
      void this.confirmAddRule();
    });
  }
}
