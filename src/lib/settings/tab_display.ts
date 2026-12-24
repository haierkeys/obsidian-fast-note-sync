import { Platform, Setting, setIcon } from "obsidian";
import { ShareManageModal } from "../../views/share-manage-modal";
import { $ } from "../../i18n/lang";
import { showTestToast, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Renders the Display UI settings tab.
 * 渲染“显示 UI”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderDisplaySettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setName($("setting.general.show_notice")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.isShowNotice).onChange(async (value) => {
      if (value != ctx.plugin.settings.isShowNotice) {
        ctx.plugin.settings.isShowNotice = value
        await ctx.plugin.saveAndReloadServices()
        ctx.refresh()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_notice_desc"))

  // Show sub-option only on mobile with notifications enabled
  // 仅移动端且通知开启时显示子选项
  if (Platform.isMobile && ctx.plugin.settings.isShowNotice) {
    // Capture TextComponent so the test button can read the current input value
    // 用闭包保存 TextComponent，供测试按钮读取当前输入值
    let toastTopText: import("obsidian").TextComponent
    new Setting(set)
      .setName($("setting.general.mobile_toast_top"))
      .addText((text) => {
        text
          .setPlaceholder(Platform.isTablet ? "126" : "110")
          .setValue(ctx.plugin.settings.mobileToastTop.toString())
          .onChange(async (value) => {
            const numValue = parseInt(value)
            if (!isNaN(numValue) && numValue >= 0) {
              ctx.plugin.settings.mobileToastTop = numValue
              ctx.plugin.applyMobileToastTop()
              await ctx.plugin.saveAndReloadServices()
            }
          })
        toastTopText = text
      })
      .addButton((btn) =>
        btn.setButtonText($("setting.general.mobile_toast_top_test")).onClick(() => {
          const current = parseInt(toastTopText.getValue())
          const top = isNaN(current) ? ctx.plugin.settings.mobileToastTop : current
          showTestToast(top)
        }),
      )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.mobile_toast_top_desc"))
  }

  new Setting(set).setName($("setting.general.show_share_icon")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.showShareIcon).onChange(async (value) => {
      if (value != ctx.plugin.settings.showShareIcon) {
        ctx.plugin.settings.showShareIcon = value
        await ctx.plugin.saveAndReloadServices()
        ctx.plugin.shareIndicatorManager.regenerateCss()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_share_icon_desc"))

  new Setting(set).setName($("setting.general.share_manage")).addButton((btn) =>
    btn.setButtonText($("setting.general.share_manage_button")).onClick(() => {
      new ShareManageModal(ctx.app, ctx.plugin).open()
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.share_manage_desc"))

  new Setting(set).setName($("setting.general.show_upgrade_badge")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.showUpgradeBadge).onChange(async (value) => {
      if (value != ctx.plugin.settings.showUpgradeBadge) {
        ctx.plugin.settings.showUpgradeBadge = value
        await ctx.plugin.saveAndReloadServices()
        ctx.plugin.menuManager?.refreshUpgradeBadge()
        // Trigger settings change event to notify React views
        // 触发设置变更事件以通知 React 视图
        ctx.app.workspace.trigger("fns:settings-change")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_upgrade_badge_desc"))

  // Sync status indicator
  // 同步状态指示器
  const syncSetting = new Setting(set).setName($("setting.display.show_sync_indicator")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.showSyncIndicator).onChange(async (value) => {
      ctx.plugin.settings.showSyncIndicator = value
      await ctx.plugin.saveSettings()
    }),
  )
  // Embed static composite icon preview next to label
  // 在标签右侧嵌入合成图标的静态预览
  const preview = syncSetting.nameEl.createDiv("fns-sync-indicator-preview")
  const previewContainer = preview.createDiv("fns-ribbon-container")
  setIcon(previewContainer, "wifi")
  const previewSpinner = previewContainer.createDiv("fns-sync-spinner")
  previewSpinner.classList.add("fns-sync-preview")
  setIcon(previewSpinner, "refresh-cw")
  const syncDescEl = set.lastElementChild as HTMLElement
  ctx.setDescWithBreaks(syncDescEl, $("setting.display.show_sync_indicator_desc"))

  new Setting(set).setName($("setting.sync.show_concurrency_indicator")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.showConcurrencyIndicator).onChange(async (value) => {
      if (value != ctx.plugin.settings.showConcurrencyIndicator) {
        ctx.plugin.settings.showConcurrencyIndicator = value
        ctx.plugin.menuManager.refreshConcurrencyIndicator()
        await ctx.plugin.saveAndReloadServices("showConcurrencyIndicator")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.show_concurrency_indicator_desc"))

  new Setting(set).setName($("setting.debug.show_version")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.showVersionInfo).onChange(async (value) => {
      ctx.plugin.settings.showVersionInfo = value
      await ctx.plugin.saveAndReloadServices()
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.show_version_desc"))

  new Setting(set).setName($("setting.remote.mobile_status_dot_pos")).addDropdown((dropdown) =>
    dropdown
      .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
      .addOption("top-right", $("setting.remote.mobile_status_dot_pos_tr"))
      .addOption("top-left", $("setting.remote.mobile_status_dot_pos_tl"))
      .addOption("bottom-right", $("setting.remote.mobile_status_dot_pos_br"))
      .addOption("bottom-left", $("setting.remote.mobile_status_dot_pos_bl"))
      .addOption("menu-bar", $("setting.remote.mobile_status_dot_pos_menu"))
      .setValue(ctx.plugin.settings.mobileStatusDotPosition || "top-right")
      .setDisabled(!Platform.isMobile)
      .onChange(async (value: string) => {
        ctx.plugin.settings.mobileStatusDotPosition = value as "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
        await ctx.plugin.saveAndReloadServices()
        ctx.plugin.menuManager?.updateRibbonIcon(ctx.plugin.websocket.isAuth)
      }),
  )
  let posDesc = $("setting.remote.mobile_status_dot_pos_desc")
  if (!Platform.isMobile) {
    posDesc += "\n\n" + $("setting.remote.mobile_status_dot_pos_hint")
  }
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, posDesc)
}
