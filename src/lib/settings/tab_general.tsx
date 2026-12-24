import { Setting } from "obsidian";
import { createRoot } from "react-dom/client";
import { SupportView } from "../../views/settings-view";
import { $ } from "../../i18n/lang";
import type { SettingTabRenderContext } from "./setting_helpers";
import { renderDebugTools } from "./tab_debug";

/**
 * Renders the General settings tab.
 * 渲染“通用”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderGeneralSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setName($("setting.sync.startup_delay")).addText((text) =>
    text
      .setPlaceholder($("setting.sync.startup_delay_placeholder"))
      .setValue(ctx.plugin.settings.startupDelay.toString())
      .onChange(async (value) => {
        const numValue = parseInt(value)
        if (!isNaN(numValue) && numValue >= 0) {
          ctx.plugin.settings.startupDelay = numValue
          await ctx.plugin.saveAndReloadServices()
        }
      }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.startup_delay_desc"))

  new Setting(set).setName($("setting.debug.update_source")).addDropdown((dropdown) =>
    dropdown
      .addOption("github", "GitHub")
      .addOption("cnb", $("setting.remote.option_cnb"))
      .setValue(ctx.plugin.settings.updateSource || "github")
      .onChange(async (value: "github" | "cnb") => {
        ctx.plugin.settings.updateSource = value
        await ctx.plugin.saveAndReloadServices()
      }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.update_source_desc"))

  new Setting(set).setName($("setting.support.title")).setHeading().setClass("fast-note-sync-settings-tag")

  const supportSet = set.createDiv()
  const root = createRoot(supportSet)
  ctx.roots.push(root)
  root.render(<SupportView plugin={ctx.plugin} />)

  renderDebugTools(ctx, set, true)
}
