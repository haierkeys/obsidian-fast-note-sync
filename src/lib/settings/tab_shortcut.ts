import { Platform, Setting, type SettingDefinitionRender } from "obsidian";
import { $ } from "../../i18n/lang";
import { createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Formats a stored Obsidian hotkey string for platform-appropriate display.
 * 将存储的 Obsidian 快捷键字符串格式化为适配当前平台的展示文案。
 */
function formatShortcutDisplay(val: string): string {
  if (!val) return "";
  if (Platform.isMacOS) {
    return val.replace(/Mod/g, "Cmd").replace(/Ctrl/g, "Control");
  }
  return val.replace(/Mod/g, "Ctrl");
}

/**
 * Attaches a shortcut capture input and reset button onto a Setting row.
 * 在 Setting 行上挂载快捷键录制输入框与重置按钮。
 */
function attachShortcutControls(
  ctx: SettingTabRenderContext,
  setting: Setting,
  commandId: string,
  defaultHotkey: string,
): void {
  let textInput: import("obsidian").TextComponent | null = null;

  setting.addText((text) => {
    textInput = text;
    text.setPlaceholder(defaultHotkey).setValue(formatShortcutDisplay(ctx.plugin.getCommandHotkey(commandId)));

    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      void (async () => {
        e.preventDefault();
        e.stopPropagation();

        const modifiers: string[] = [];
        if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Control" : "Ctrl");
        if (e.metaKey) modifiers.push(Platform.isMacOS ? "Cmd" : "Meta");
        if (e.altKey) modifiers.push("Alt");
        if (e.shiftKey) modifiers.push("Shift");

        let key = e.key;
        if (["Control", "Meta", "Alt", "Shift"].includes(key)) {
          key = "";
        }

        if (modifiers.length > 0 || key) {
          let shortcutStr = modifiers.join("+");
          if (key) {
            if (shortcutStr) shortcutStr += "+";
            shortcutStr += key.toUpperCase();
          }

          let storageStr = shortcutStr;
          if (Platform.isMacOS) {
            storageStr = storageStr.replace(/Cmd/g, "Mod").replace(/Control/g, "Ctrl");
          } else {
            storageStr = storageStr.replace(/Ctrl/g, "Mod");
          }

          text.setValue(shortcutStr);
          await ctx.plugin.setCommandHotkey(commandId, storageStr);
        }
      })();
    });
  });

  setting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await ctx.plugin.setCommandHotkey(commandId, defaultHotkey);
      if (textInput) {
        textInput.setValue(formatShortcutDisplay(ctx.plugin.getCommandHotkey(commandId)));
      }
      // Force content re-render when in legacy mode.
      // 旧版模式下强制重新渲染内容。
      ctx.resetLastViewMode();
      ctx.refresh();
    });
  });
}

/**
 * Builds declarative setting definitions for the Shortcut tab.
 * 构建“快捷键”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Shortcut tab / 快捷键选项卡的声明式设置项数组
 */
export function getShortcutSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "SHORTCUT", {
      id: "shortcut-title-desc",
      name: "",
      searchable: false,
      customBlock: true,
      configure: (setting) => {
        new Setting(setting.settingEl)
          .setDesc($("setting.shortcut.title_desc"))
          .setHeading()
          .setClass("fast-note-sync-settings-tag-desc");
      },
    }),
    createSettingDef(ctx, "SHORTCUT", {
      id: "shortcut-open-log",
      name: $("setting.shortcut.open_log"),
      rawDesc: $("setting.shortcut.open_log_desc"),
      useMarkdownDesc: false,
      configure: (setting) => {
        setting.setDesc($("setting.shortcut.open_log_desc"));
        attachShortcutControls(ctx, setting, "open-sync-log", "Ctrl+Shift+Q");
      },
    }),
    createSettingDef(ctx, "SHORTCUT", {
      id: "shortcut-open-menu",
      name: $("setting.shortcut.open_menu"),
      rawDesc: $("setting.shortcut.open_menu_desc"),
      useMarkdownDesc: false,
      configure: (setting) => {
        setting.setDesc($("setting.shortcut.open_menu_desc"));
        attachShortcutControls(ctx, setting, "open-sync-menu", "Ctrl+Shift+W");
      },
    }),
    createSettingDef(ctx, "SHORTCUT", {
      id: "shortcut-open-settings",
      name: $("setting.shortcut.open_settings"),
      rawDesc: $("setting.shortcut.open_settings_desc"),
      useMarkdownDesc: false,
      configure: (setting) => {
        setting.setDesc($("setting.shortcut.open_settings_desc"));
        attachShortcutControls(ctx, setting, "open-settings", "Ctrl+Shift+S");
      },
    }),
  ];
}

/**
 * Renders the Shortcut settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“快捷键”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderShortcutSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getShortcutSettingDefinitions(ctx), ctx, set);
}
