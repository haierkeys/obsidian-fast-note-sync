import { Setting, type SettingDefinitionRender } from "obsidian";
import { createRoot } from "react-dom/client";
import { SupportView } from "../../views/settings-view";
import { $ } from "../../i18n/lang";
import { createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";
import { getDebugToolsSettingDef } from "./tab_debug";

/**
 * Builds declarative setting definitions for the General tab.
 * 构建“通用”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the General tab / 通用选项卡的声明式设置项数组
 */
export function getGeneralSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "GENERAL", {
      id: "general-startup-delay",
      name: $("setting.sync.startup_delay"),
      rawDesc: $("setting.sync.startup_delay_desc"),
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder($("setting.sync.startup_delay_placeholder"))
            .setValue(ctx.plugin.settings.startupDelay.toString())
            .onChange(async (value) => {
              const numValue = parseInt(value);
              if (!isNaN(numValue) && numValue >= 0) {
                ctx.plugin.settings.startupDelay = numValue;
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "GENERAL", {
      id: "general-update-source",
      name: $("setting.debug.update_source"),
      rawDesc: $("setting.debug.update_source_desc"),
      configure: (setting) => {
        setting.addDropdown((dropdown) =>
          dropdown
            .addOption("github", "GitHub")
            .addOption("cnb", $("setting.remote.option_cnb"))
            .setValue(ctx.plugin.settings.updateSource || "github")
            .onChange(async (value: "github" | "cnb") => {
              ctx.plugin.settings.updateSource = value;
              await ctx.plugin.saveAndReloadServices();
            }),
        );
      },
    }),
    createSettingDef(ctx, "GENERAL", {
      id: "general-support-view",
      name: $("setting.support.title"),
      searchDesc: $("setting.support.desc"),
      customBlock: true,
      configure: (setting) => {
        new Setting(setting.settingEl)
          .setName($("setting.support.title"))
          .setHeading()
          .setClass("fast-note-sync-settings-tag");

        const supportSet = setting.settingEl.createDiv("fns-custom-block-body");
        const root = createRoot(supportSet);
        ctx.roots.push(root);
        root.render(<SupportView plugin={ctx.plugin} />);

        return () => {
          const idx = ctx.roots.indexOf(root);
          if (idx !== -1) ctx.roots.splice(idx, 1);
          try {
            root.unmount();
          } catch {
            // Ignore unmount errors for already-detached roots.
            // 忽略已分离根节点的卸载异常。
          }
        };
      },
    }),
    getDebugToolsSettingDef(ctx, "GENERAL", true),
  ];
}

/**
 * Renders the General settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“通用”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderGeneralSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getGeneralSettingDefinitions(ctx), ctx, set);
}
