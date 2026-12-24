import { Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type { SettingTabRenderContext } from "./setting_helpers";

/**
 * Renders the Cloud Preview settings tab.
 * 渲染“附件云预览”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderCloudSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setName($("setting.cloud.title")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.cloudPreviewEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.cloudPreviewEnabled) {
        ctx.plugin.settings.cloudPreviewEnabled = value
        await ctx.plugin.saveAndReloadServices()
        ctx.refresh()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.desc"))

  if (ctx.plugin.settings.cloudPreviewEnabled) {
    new Setting(set).setName($("setting.cloud.type_limit")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(ctx.plugin.settings.cloudPreviewTypeRestricted).onChange(async (value) => {
        if (value != ctx.plugin.settings.cloudPreviewTypeRestricted) {
          ctx.plugin.settings.cloudPreviewTypeRestricted = value
          await ctx.plugin.saveAndReloadServices()
        }
      }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.type_limit_desc"))

    new Setting(set).setName($("setting.cloud.remote_source")).addTextArea((text) =>
      text
        .setPlaceholder("prefix@.jpg$.png#http://domain.com/{path}")
        .setValue(ctx.plugin.settings.cloudPreviewRemoteUrl)
        .onChange(async (value) => {
          if (value != ctx.plugin.settings.cloudPreviewRemoteUrl) {
            ctx.plugin.settings.cloudPreviewRemoteUrl = value
            await ctx.plugin.saveAndReloadServices()
          }
        })
        .inputEl.addClass("fast-note-sync-remote-url-area"),
    )
    const remoteUrlSetting = set.lastElementChild as HTMLElement
    remoteUrlSetting.addClass("fast-note-sync-remote-url-setting")
    ctx.setDescWithBreaks(remoteUrlSetting, $("setting.cloud.remote_source_desc"))

    new Setting(set).setName($("setting.cloud.delete_after_upload")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(ctx.plugin.settings.cloudPreviewAutoDeleteLocal).onChange(async (value) => {
        if (value != ctx.plugin.settings.cloudPreviewAutoDeleteLocal) {
          ctx.plugin.settings.cloudPreviewAutoDeleteLocal = value
          await ctx.plugin.saveAndReloadServices()
        }
      }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.delete_after_upload_desc"))

    new Setting(set).setName($("setting.cloud.dynamic_attachment")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(ctx.plugin.settings.cloudPreviewDynamicAttachment).onChange(async (value) => {
        if (value != ctx.plugin.settings.cloudPreviewDynamicAttachment) {
          ctx.plugin.settings.cloudPreviewDynamicAttachment = value
          await ctx.plugin.saveAndReloadServices()
        }
      }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.dynamic_attachment_desc"))
  }
}
