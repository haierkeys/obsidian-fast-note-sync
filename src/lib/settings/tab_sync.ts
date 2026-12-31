import type { SettingDefinitionRender } from "obsidian";
import { parseRules } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import { attachRuleSetting, createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Builds declarative setting definitions for the Sync Control tab.
 * 构建“同步控制”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Sync tab / 同步控制选项卡的声明式设置项数组
 */
export function getSyncSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "SYNC", {
      id: "sync-auto-note",
      name: $("setting.sync.auto_note"),
      rawDesc: $("setting.sync.auto_note_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.syncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.syncEnabled) {
              ctx.plugin.settings.syncEnabled = value;
              ctx.refreshState();
              await ctx.plugin.saveAndReloadServices("syncEnabled");
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-auto-config",
      name: $("setting.sync.auto_config"),
      rawDesc: $("setting.sync.auto_config_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.configSyncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.configSyncEnabled) {
              ctx.plugin.settings.configSyncEnabled = value;
              await ctx.plugin.saveAndReloadServices("configSyncEnabled");
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-binary-limit",
      name: $("setting.sync.binary_limit"),
      rawDesc: $("setting.sync.binary_limit_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.binarySyncLimitEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.binarySyncLimitEnabled) {
              ctx.plugin.settings.binarySyncLimitEnabled = value;
              ctx.refreshState();
              await ctx.plugin.saveAndReloadServices("binarySyncLimitEnabled");
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-attachment-limit",
      name: $("setting.sync.attachment_limit"),
      rawDesc: $("setting.sync.attachment_limit_desc") + "\n" + $("setting.sync.hash_sampling_desc"),
      visible: () => ctx.plugin.settings.binarySyncLimitEnabled,
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder("50")
            .setValue((ctx.plugin.settings.attachmentSyncLimit ?? 50).toString())
            .onChange(async (value) => {
              const numValue = parseInt(value);
              if (!isNaN(numValue) && numValue >= 0) {
                ctx.plugin.settings.attachmentSyncLimit = numValue;
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-note-limit",
      name: $("setting.sync.note_limit"),
      rawDesc: $("setting.sync.note_limit_desc"),
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder("20")
            .setValue((ctx.plugin.settings.noteSyncLimit ?? 20).toString())
            .onChange(async (value) => {
              const numValue = parseInt(value);
              if (!isNaN(numValue) && numValue >= 0) {
                ctx.plugin.settings.noteSyncLimit = numValue;
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-hash-limit-toggle",
      name: $("setting.sync.hash_limit_toggle"),
      rawDesc: $("setting.sync.hash_limit_toggle_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.hashSyncLimitEnabled !== false).onChange(async (value) => {
            if (value != ctx.plugin.settings.hashSyncLimitEnabled) {
              ctx.plugin.settings.hashSyncLimitEnabled = value;
              ctx.refreshState();
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-hash-limit",
      name: $("setting.sync.hash_limit"),
      rawDesc: $("setting.sync.hash_limit_desc"),
      visible: () => ctx.plugin.settings.hashSyncLimitEnabled !== false,
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder("20000")
            .setValue((ctx.plugin.settings.hashSyncLimit ?? 20000).toString())
            .onChange(async (value) => {
              const numValue = parseInt(value);
              if (!isNaN(numValue) && numValue >= 0) {
                ctx.plugin.settings.hashSyncLimit = numValue;
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-pdf-state",
      name: $("setting.sync.pdf_state"),
      rawDesc: $("setting.sync.pdf_state_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.pdfSyncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.pdfSyncEnabled) {
              ctx.plugin.settings.pdfSyncEnabled = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-concurrency-control",
      name: $("setting.sync.concurrency_control"),
      rawDesc: $("setting.sync.concurrency_control_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.concurrencyControlEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.concurrencyControlEnabled) {
              ctx.plugin.settings.concurrencyControlEnabled = value;
              ctx.plugin.menuManager.refreshConcurrencyIndicator();
              ctx.refreshState();
              await ctx.plugin.saveAndReloadServices("concurrencyControlEnabled");
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-max-concurrency",
      name: $("setting.sync.max_concurrency"),
      rawDesc: $("setting.sync.max_concurrency_desc"),
      visible: () => ctx.plugin.settings.concurrencyControlEnabled,
      configure: (setting) => {
        setting.addSlider((slider) =>
          slider
            .setLimits(1, 200, 1)
            .setValue(ctx.plugin.settings.maxConcurrentUploads)
            .onChange(async (value) => {
              if (value != ctx.plugin.settings.maxConcurrentUploads) {
                ctx.plugin.settings.maxConcurrentUploads = value;
                ctx.plugin.menuManager.refreshConcurrencyIndicator();
                await ctx.plugin.saveAndReloadServices("maxConcurrentUploads");
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-offline-delete",
      name: $("setting.sync.offline_delete"),
      rawDesc: $("setting.sync.offline_delete_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.offlineDeleteSyncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.offlineDeleteSyncEnabled) {
              ctx.plugin.settings.offlineDeleteSyncEnabled = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-manual-sync",
      name: $("setting.sync.manual_sync"),
      rawDesc: $("setting.sync.manual_sync_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.manualSyncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.manualSyncEnabled) {
              ctx.plugin.settings.manualSyncEnabled = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-readonly-sync",
      name: $("setting.sync.readonly_sync"),
      rawDesc: $("setting.sync.readonly_sync_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.readonlySyncEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.readonlySyncEnabled) {
              ctx.plugin.settings.readonlySyncEnabled = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-idle-pause-days",
      name: $("setting.sync.idle_pause_days"),
      rawDesc: $("setting.sync.idle_pause_days_desc"),
      configure: (setting) => {
        setting.addText((text) => {
          const input = text.inputEl;
          input.type = "number";
          input.min = "0";
          input.step = "1";
          input.inputMode = "numeric";
          input.required = true;
          input.setAttribute("aria-label", $("setting.sync.idle_pause_days"));
          const store = ctx.plugin.localStorageManager;
          const restore = () => text.setValue(String(Number(store.getMetadata("idlePauseDays")) || 0));
          restore();
          input.addEventListener("change", () => {
            const days = input.valueAsNumber;
            if (!input.validity.valid || !Number.isSafeInteger(days) || days < 0) {
              restore();
              return;
            }
            store.setMetadata("idlePauseDays", days);
            ctx.plugin.websocket.idlePause.refresh();
          });
        });
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-auto-pause-minimized",
      name: $("setting.sync.auto_pause_minimized"),
      rawDesc: $("setting.sync.auto_pause_minimized_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.autoPauseMinimized).onChange(async (value) => {
            if (value != ctx.plugin.settings.autoPauseMinimized) {
              ctx.plugin.settings.autoPauseMinimized = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-mobile-blur-pause",
      name: $("setting.sync.mobile_blur_pause"),
      rawDesc: $("setting.sync.mobile_blur_pause_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.mobileBlurPauseEnabled).onChange(async (value) => {
            if (value != ctx.plugin.settings.mobileBlurPauseEnabled) {
              ctx.plugin.settings.mobileBlurPauseEnabled = value;
              await ctx.plugin.saveAndReloadServices();
            }
          }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-exclude",
      name: $("setting.sync.exclude"),
      rawDesc: $("setting.sync.exclude_desc"),
      configure: (setting) =>
        attachRuleSetting(
          ctx.app,
          setting,
          $("setting.sync.exclude"),
          $("setting.sync.exclude_desc"),
          () => parseRules(ctx.plugin.settings.syncExcludeFolders),
          async (rules) => {
            ctx.plugin.settings.syncExcludeFolders = JSON.stringify(rules);
            await ctx.plugin.saveAndReloadServices();
          },
          true,
          $("ui.button.add_rule"),
          $("setting.sync.exclude_placeholder"),
          $("ui.button.edit_exclude"),
          true,
        ),
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-exclude-extensions",
      name: $("setting.sync.exclude_extensions"),
      rawDesc: $("setting.sync.exclude_extensions_desc"),
      configure: (setting) =>
        attachRuleSetting(
          ctx.app,
          setting,
          $("setting.sync.exclude_extensions"),
          $("setting.sync.exclude_extensions_desc"),
          () => parseRules(ctx.plugin.settings.syncExcludeExtensions),
          async (rules) => {
            ctx.plugin.settings.syncExcludeExtensions = JSON.stringify(rules);
            await ctx.plugin.saveAndReloadServices();
          },
          false,
          $("ui.button.add_rule"),
          $("setting.sync.exclude_extensions_placeholder"),
          $("ui.button.edit_extension"),
        ),
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-exclude-whitelist",
      name: $("setting.sync.exclude_whitelist"),
      rawDesc: $("setting.sync.exclude_whitelist_desc"),
      configure: (setting) =>
        attachRuleSetting(
          ctx.app,
          setting,
          $("setting.sync.exclude_whitelist"),
          $("setting.sync.exclude_whitelist_desc"),
          () => parseRules(ctx.plugin.settings.syncExcludeWhitelist),
          async (rules) => {
            ctx.plugin.settings.syncExcludeWhitelist = JSON.stringify(rules);
            await ctx.plugin.saveAndReloadServices();
          },
          true,
          $("ui.button.add_rule"),
          $("setting.sync.exclude_placeholder"),
          $("ui.button.edit_whitelist"),
          true,
        ),
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-config-dirs",
      name: $("setting.sync.config_dirs"),
      rawDesc: $("setting.sync.config_dirs_desc"),
      configure: (setting) =>
        attachRuleSetting(
          ctx.app,
          setting,
          $("setting.sync.config_dirs"),
          $("setting.sync.config_dirs_desc"),
          () => parseRules(ctx.plugin.settings.configSyncOtherDirs),
          async (rules) => {
            ctx.plugin.settings.configSyncOtherDirs = JSON.stringify(rules);
            await ctx.plugin.saveAndReloadServices();
          },
          false,
          $("ui.button.add_dir"),
          $("setting.sync.config_dirs_placeholder"),
          $("ui.button.edit_dir"),
          true,
          { onlyFolders: true, onlyHidden: false, excludeConfigDir: true },
        ),
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-update-delay",
      name: $("setting.sync.sync_delay"),
      rawDesc: $("setting.sync.sync_delay_desc"),
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder("0")
            .setValue(ctx.plugin.settings.syncUpdateDelay.toString())
            .onChange(async (value) => {
              const numValue = parseInt(value);
              if (!isNaN(numValue) && numValue >= 0) {
                ctx.plugin.settings.syncUpdateDelay = numValue;
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "SYNC", {
      id: "sync-merge-strategy",
      name: $("setting.sync.merge_strategy"),
      rawDesc: $("setting.sync.merge_strategy_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-vertical").addDropdown((dropdown) =>
          dropdown
            .addOption("", $("setting.sync.strategy_default"))
            .addOption("newTimeMerge", $("setting.sync.strategy_new"))
            .addOption("ignoreTimeMerge", $("setting.sync.strategy_force"))
            .addOption("manualMerge", $("setting.sync.strategy_manual"))
            .setValue(ctx.plugin.settings.offlineSyncStrategy || "")
            .onChange(async (value) => {
              ctx.plugin.settings.offlineSyncStrategy = value;
              await ctx.plugin.saveAndReloadServices("offlineSyncStrategy");
              ctx.plugin.websocket.sendClientInfo();
            }),
        );
      },
    }),
  ];
}

/**
 * Renders the Sync Control settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“同步控制”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderSyncSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getSyncSettingDefinitions(ctx), ctx, set);
}
