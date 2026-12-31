import { configIsPathExcluded, showSyncNotice } from "../utils/helpers";
import { decodeUi, encodeUi, uiSnapshot } from "./ui_profile";
import { Platform, setIcon, type SettingDefinitionRender, type TextComponent } from "obsidian";
import { ShareManageModal } from "../../views/share-manage-modal";
import { $ } from "../../i18n/lang";
import { createSettingDef, renderDefinitionsLegacy, showTestToast, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Builds declarative setting definitions for the Display UI tab.
 * 构建“显示 UI”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Display tab / 显示 UI 选项卡的声明式设置项数组
 */
export function getDisplaySettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  let posDesc = $("setting.remote.mobile_status_dot_pos_desc");
  if (!Platform.isMobile) {
    posDesc += "\n\n" + $("setting.remote.mobile_status_dot_pos_hint");
  }

  const plugin = ctx.plugin;
  return [
    createSettingDef(ctx, "DISPLAY", {
      id: "display-share-profile",
      name: $("setting.display.profile_share"),
      rawDesc: $("setting.display.profile_desc"),
      configure: (setting) => {
        setting.addToggle(toggle => toggle.setValue(plugin.uiProfile.enabled).onChange(async enabled => {
          toggle.setDisabled(true);
          try {
            if (enabled && (!plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled ||
              configIsPathExcluded(plugin.uiProfilePath, plugin))) {
              toggle.setValue(false);
              showSyncNotice($("setting.display.profile_error"));
              return;
            }
            await plugin.saveUiProfile(enabled);
          } catch {
            toggle.setValue(plugin.uiProfile.enabled);
            showSyncNotice($("setting.display.profile_error"));
            await plugin.reloadUiProfile();
          } finally {
            toggle.setDisabled(false);
          }
        }));
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-transfer-profile",
      name: $("setting.display.transfer"),
      rawDesc: $("setting.display.transfer_desc"),
      configure: (setting) => {
        setting.addButton(btn => btn.setButtonText($("ui.history.copy")).onClick(async () => {
          try {
            await navigator.clipboard.writeText(encodeUi(plugin.settings));
            showSyncNotice($("ui.history.copied"));
          } catch {
            showSyncNotice($("setting.display.profile_error"));
          }
        }));
        setting.addButton(btn => btn.setButtonText($("setting.display.import")).setDisabled(plugin.uiProfile.enabled).onClick(async () => {
          try {
            const profile = decodeUi(await navigator.clipboard.readText());
            if (!profile || plugin.uiProfile.enabled) throw new Error("Cannot import profile");
            const previous = uiSnapshot(plugin.settings);
            Object.assign(plugin.settings, profile);
            try {
              await plugin.saveSettings();
            } catch (error) {
              Object.assign(plugin.settings, previous);
              throw error;
            }
            plugin.refreshProfileUi();
            showSyncNotice($("setting.display.imported"));
          } catch {
            showSyncNotice($("setting.display.profile_error"));
          }
        }));
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-desktop-status-icon",
      visible: () => !Platform.isMobile,
      name: $("setting.display.desktop_icon"),
      configure: (setting) => {
        setting.addDropdown(dropdown => dropdown
          .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
          .addOption("top-left", $("setting.display.tl"))
          .addOption("top-right", $("setting.display.tr"))
          .addOption("bottom-left", $("setting.display.bl"))
          .addOption("bottom-right", $("setting.display.br"))
          .setValue(plugin.settings.desktopStatusIconPosition)
          .onChange(async value => {
            plugin.settings.desktopStatusIconPosition = value as typeof plugin.settings.desktopStatusIconPosition;
            await plugin.saveSettings();
            plugin.menuManager?.updateRibbonIcon(plugin.websocket.isAuth);
          }));
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-notice",
      name: $("setting.general.show_notice"),
      rawDesc: $("setting.general.show_notice_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.isShowNotice).onChange(async (value) => {
            if (value != ctx.plugin.settings.isShowNotice) {
              ctx.plugin.settings.isShowNotice = value;
              await ctx.plugin.saveAndReloadServices();
              ctx.refreshState();
            }
          }),
        );
      },
    }),
    // Show sub-option only on mobile with notifications enabled.
    // 仅移动端且通知开启时显示子选项。
    createSettingDef(ctx, "DISPLAY", {
      id: "display-mobile-toast-top",
      name: $("setting.general.mobile_toast_top"),
      rawDesc: $("setting.general.mobile_toast_top_desc"),
      visible: () => Platform.isMobile && ctx.plugin.settings.isShowNotice,
      configure: (setting) => {
        // Capture TextComponent so the test button can read the current input value.
        // 用闭包保存 TextComponent，供测试按钮读取当前输入值。
        let toastTopText: TextComponent;
        setting
          .addText((text) => {
            text
              .setPlaceholder(Platform.isTablet ? "126" : "110")
              .setValue(ctx.plugin.settings.mobileToastTop.toString())
              .onChange(async (value) => {
                const numValue = parseInt(value);
                if (!isNaN(numValue) && numValue >= 0) {
                  ctx.plugin.settings.mobileToastTop = numValue;
                  ctx.plugin.applyMobileToastTop();
                  await ctx.plugin.saveAndReloadServices();
                }
              });
            toastTopText = text;
          })
          .addButton((btn) =>
            btn.setButtonText($("setting.general.mobile_toast_top_test")).onClick(() => {
              const current = parseInt(toastTopText.getValue());
              const top = isNaN(current) ? ctx.plugin.settings.mobileToastTop : current;
              showTestToast(top);
            }),
          );
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-share-icon",
      name: $("setting.general.show_share_icon"),
      rawDesc: $("setting.general.show_share_icon_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.showShareIcon).onChange(async (value) => {
            if (value != ctx.plugin.settings.showShareIcon) {
              ctx.plugin.settings.showShareIcon = value;
              await ctx.plugin.saveAndReloadServices();
              ctx.plugin.shareIndicatorManager.regenerateCss();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-share-manage",
      name: $("setting.general.share_manage"),
      rawDesc: $("setting.general.share_manage_desc"),
      configure: (setting) => {
        setting.addButton((btn) =>
          btn.setButtonText($("setting.general.share_manage_button")).onClick(() => {
            new ShareManageModal(ctx.app, ctx.plugin).open();
          }),
        );
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-upgrade-badge",
      name: $("setting.general.show_upgrade_badge"),
      rawDesc: $("setting.general.show_upgrade_badge_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.showUpgradeBadge).onChange(async (value) => {
            if (value != ctx.plugin.settings.showUpgradeBadge) {
              ctx.plugin.settings.showUpgradeBadge = value;
              await ctx.plugin.saveAndReloadServices();
              ctx.plugin.menuManager?.refreshUpgradeBadge();
              // Trigger settings change event to notify React views.
              // 触发设置变更事件以通知 React 视图。
              ctx.app.workspace.trigger("fns:settings-change");
            }
          }),
        );
      },
    }),
    // Sync status indicator.
    // 同步状态指示器。
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-sync-indicator",
      name: $("setting.display.show_sync_indicator"),
      rawDesc: $("setting.display.show_sync_indicator_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.showSyncIndicator).onChange(async (value) => {
            ctx.plugin.settings.showSyncIndicator = value;
            await ctx.plugin.saveSettings();
          }),
        );
        // Embed static composite icon preview next to label.
        // 在标签右侧嵌入合成图标的静态预览。
        const preview = setting.nameEl.createDiv("fns-sync-indicator-preview");
        const previewContainer = preview.createDiv("fns-ribbon-container");
        setIcon(previewContainer, "wifi");
        const previewSpinner = previewContainer.createDiv("fns-sync-spinner");
        previewSpinner.classList.add("fns-sync-preview");
        setIcon(previewSpinner, "refresh-cw");
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-concurrency-indicator",
      name: $("setting.sync.show_concurrency_indicator"),
      rawDesc: $("setting.sync.show_concurrency_indicator_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.showConcurrencyIndicator).onChange(async (value) => {
            if (value != ctx.plugin.settings.showConcurrencyIndicator) {
              ctx.plugin.settings.showConcurrencyIndicator = value;
              ctx.plugin.menuManager.refreshConcurrencyIndicator();
              await ctx.plugin.saveAndReloadServices("showConcurrencyIndicator");
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-show-version",
      name: $("setting.debug.show_version"),
      rawDesc: $("setting.debug.show_version_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.showVersionInfo).onChange(async (value) => {
            ctx.plugin.settings.showVersionInfo = value;
            await ctx.plugin.saveAndReloadServices();
          }),
        );
      },
    }),
    createSettingDef(ctx, "DISPLAY", {
      id: "display-mobile-status-dot-pos",
      name: $("setting.remote.mobile_status_dot_pos"),
      rawDesc: posDesc,
      configure: (setting) => {
        setting.addDropdown((dropdown) =>
          dropdown
            .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
            .addOption("top-right", $("setting.remote.mobile_status_dot_pos_tr"))
            .addOption("top-left", $("setting.remote.mobile_status_dot_pos_tl"))
            .addOption("bottom-right", $("setting.remote.mobile_status_dot_pos_br"))
            .addOption("bottom-left", $("setting.remote.mobile_status_dot_pos_bl"))
            .addOption("menu-bar", $("setting.remote.mobile_status_dot_pos_menu"))
            .setValue(ctx.plugin.settings.mobileStatusDotPosition || "top-right")
            .onChange(async (value: string) => {
              ctx.plugin.settings.mobileStatusDotPosition = value as "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar";
              await ctx.plugin.saveSettings();
              if (Platform.isMobile) ctx.plugin.menuManager?.updateRibbonIcon(ctx.plugin.websocket.isAuth);
            }),
        );
      },
    }),
  ];
}

/**
 * Renders the Display UI settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“显示 UI”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderDisplaySettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getDisplaySettingDefinitions(ctx), ctx, set);
}
