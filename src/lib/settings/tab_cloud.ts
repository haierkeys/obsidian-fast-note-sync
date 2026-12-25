import type { SettingDefinitionRender } from "obsidian";
import { $ } from "../../i18n/lang";
import { createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Builds declarative setting definitions for the Cloud Preview tab.
 * 构建“附件云预览”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Cloud Preview tab / 附件云预览选项卡的声明式设置项数组
 */
export function getCloudSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "CLOUD", {
      id: "cloud-preview-enabled",
      name: $("setting.cloud.title"),
      rawDesc: $("setting.cloud.desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.cloudPreviewEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.cloudPreviewEnabled) {
              ctx.plugin.settings.cloudPreviewEnabled = value;
              await ctx.plugin.saveAndReloadServices();
              ctx.refreshState();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "CLOUD", {
      id: "cloud-type-limit",
      name: $("setting.cloud.type_limit"),
      rawDesc: $("setting.cloud.type_limit_desc"),
      visible: () => ctx.plugin.settings.cloudPreviewEnabled,
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.cloudPreviewTypeRestricted).onChange(async (value) => {
            if (value != ctx.plugin.settings.cloudPreviewTypeRestricted) {
              ctx.plugin.settings.cloudPreviewTypeRestricted = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "CLOUD", {
      id: "cloud-remote-source",
      name: $("setting.cloud.remote_source"),
      rawDesc: $("setting.cloud.remote_source_desc"),
      visible: () => ctx.plugin.settings.cloudPreviewEnabled,
      configure: (setting) => {
        setting.settingEl.addClass("fast-note-sync-remote-url-setting");
        setting.addTextArea((text) =>
          text
            .setPlaceholder("prefix@.jpg$.png#http://domain.com/{path}")
            .setValue(ctx.plugin.settings.cloudPreviewRemoteUrl)
            .onChange(async (value) => {
              if (value != ctx.plugin.settings.cloudPreviewRemoteUrl) {
                ctx.plugin.settings.cloudPreviewRemoteUrl = value;
                await ctx.plugin.saveAndReloadServices();
              }
            })
            .inputEl.addClass("fast-note-sync-remote-url-area"),
        );
      },
    }),
    createSettingDef(ctx, "CLOUD", {
      id: "cloud-delete-after-upload",
      name: $("setting.cloud.delete_after_upload"),
      rawDesc: $("setting.cloud.delete_after_upload_desc"),
      visible: () => ctx.plugin.settings.cloudPreviewEnabled,
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.cloudPreviewAutoDeleteLocal).onChange(async (value) => {
            if (value != ctx.plugin.settings.cloudPreviewAutoDeleteLocal) {
              ctx.plugin.settings.cloudPreviewAutoDeleteLocal = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "CLOUD", {
      id: "cloud-dynamic-attachment",
      name: $("setting.cloud.dynamic_attachment"),
      rawDesc: $("setting.cloud.dynamic_attachment_desc"),
      visible: () => ctx.plugin.settings.cloudPreviewEnabled,
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.cloudPreviewDynamicAttachment).onChange(async (value) => {
            if (value != ctx.plugin.settings.cloudPreviewDynamicAttachment) {
              ctx.plugin.settings.cloudPreviewDynamicAttachment = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
  ];
}

/**
 * Renders the Cloud Preview settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“附件云预览”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderCloudSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getCloudSettingDefinitions(ctx), ctx, set);
}
