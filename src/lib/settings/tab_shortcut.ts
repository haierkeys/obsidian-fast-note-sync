import { Platform, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type { SettingTabRenderContext } from "./setting_helpers";

/**
 * Renders the Shortcut settings tab.
 * 渲染“快捷键”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderShortcutSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setDesc($("setting.shortcut.title_desc")).setHeading().setClass("fast-note-sync-settings-tag-desc")

  const shortcutSetting = new Setting(set).setName($("setting.shortcut.open_log")).setDesc($("setting.shortcut.open_log_desc"))

  const displayShortcut = (val: string) => {
    if (!val) return ""
    let display = val
    if (Platform.isMacOS) {
      display = display.replace(/Mod/g, "Cmd").replace(/Ctrl/g, "Control")
    } else {
      display = display.replace(/Mod/g, "Ctrl")
    }
    return display
  }

  shortcutSetting.addText((text) => {
    text.setPlaceholder("Ctrl+Shift+Q").setValue(displayShortcut(ctx.plugin.getCommandHotkey("open-sync-log")))

    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      void (async () => {
        e.preventDefault()
        e.stopPropagation()

        const modifiers = []
        if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Control" : "Ctrl")
        if (e.metaKey) modifiers.push(Platform.isMacOS ? "Cmd" : "Meta")
        if (e.altKey) modifiers.push("Alt")
        if (e.shiftKey) modifiers.push("Shift")

        let key = e.key
        if (["Control", "Meta", "Alt", "Shift"].includes(key)) {
          key = ""
        }

        if (modifiers.length > 0 || key) {
          let shortcutStr = modifiers.join("+")
          if (key) {
            if (shortcutStr) shortcutStr += "+"
            shortcutStr += key.toUpperCase()
          }

          let storageStr = shortcutStr
          if (Platform.isMacOS) {
            storageStr = storageStr.replace(/Cmd/g, "Mod").replace(/Control/g, "Ctrl")
          } else {
            storageStr = storageStr.replace(/Ctrl/g, "Mod")
          }

          text.setValue(shortcutStr)
          await ctx.plugin.setCommandHotkey("open-sync-log", storageStr)
        }
      })();
    })
  })

  shortcutSetting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await ctx.plugin.setCommandHotkey("open-sync-log", "Ctrl+Shift+Q")
      // Force content re-render
      // 强制重新渲染内容
      ctx.resetLastViewMode()
      ctx.refresh()
    })
  })

  const menuShortcutSetting = new Setting(set).setName($("setting.shortcut.open_menu")).setDesc($("setting.shortcut.open_menu_desc"))

  menuShortcutSetting.addText((text) => {
    text.setPlaceholder("Ctrl+Shift+W").setValue(displayShortcut(ctx.plugin.getCommandHotkey("open-sync-menu")))

    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      void (async () => {
        e.preventDefault()
        e.stopPropagation()

        const modifiers = []
        if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Control" : "Ctrl")
        if (e.metaKey) modifiers.push(Platform.isMacOS ? "Cmd" : "Meta")
        if (e.altKey) modifiers.push("Alt")
        if (e.shiftKey) modifiers.push("Shift")

        let key = e.key
        if (["Control", "Meta", "Alt", "Shift"].includes(key)) {
          key = ""
        }

        if (modifiers.length > 0 || key) {
          let shortcutStr = modifiers.join("+")
          if (key) {
            if (shortcutStr) shortcutStr += "+"
            shortcutStr += key.toUpperCase()
          }

          let storageStr = shortcutStr
          if (Platform.isMacOS) {
            storageStr = storageStr.replace(/Cmd/g, "Mod").replace(/Control/g, "Ctrl")
          } else {
            storageStr = storageStr.replace(/Ctrl/g, "Mod")
          }

          text.setValue(shortcutStr)
          await ctx.plugin.setCommandHotkey("open-sync-menu", storageStr)
        }
      })();
    })
  })

  menuShortcutSetting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await ctx.plugin.setCommandHotkey("open-sync-menu", "Ctrl+Shift+W")
      // Force content re-render
      // 强制重新渲染内容
      ctx.resetLastViewMode()
      ctx.refresh()
    })
  })

  const settingShortcutSetting = new Setting(set).setName($("setting.shortcut.open_settings")).setDesc($("setting.shortcut.open_settings_desc"))

  settingShortcutSetting.addText((text) => {
    text.setPlaceholder("Ctrl+Shift+S").setValue(displayShortcut(ctx.plugin.getCommandHotkey("open-settings")))

    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      void (async () => {
        e.preventDefault()
        e.stopPropagation()

        const modifiers = []
        if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Control" : "Ctrl")
        if (e.metaKey) modifiers.push(Platform.isMacOS ? "Cmd" : "Meta")
        if (e.altKey) modifiers.push("Alt")
        if (e.shiftKey) modifiers.push("Shift")

        let key = e.key
        if (["Control", "Meta", "Alt", "Shift"].includes(key)) {
          key = ""
        }

        if (modifiers.length > 0 || key) {
          let shortcutStr = modifiers.join("+")
          if (key) {
            if (shortcutStr) shortcutStr += "+"
            shortcutStr += key.toUpperCase()
          }

          let storageStr = shortcutStr
          if (Platform.isMacOS) {
            storageStr = storageStr.replace(/Cmd/g, "Mod").replace(/Control/g, "Ctrl")
          } else {
            storageStr = storageStr.replace(/Ctrl/g, "Mod")
          }

          text.setValue(shortcutStr)
          await ctx.plugin.setCommandHotkey("open-settings", storageStr)
        }
      })();
    })
  })

  settingShortcutSetting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await ctx.plugin.setCommandHotkey("open-settings", "Ctrl+Shift+S")
      // Force content re-render
      // 强制重新渲染内容
      ctx.resetLastViewMode()
      ctx.refresh()
    })
  })
}
