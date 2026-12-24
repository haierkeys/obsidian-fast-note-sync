import { Setting } from "obsidian";
import { parseRules } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import type { SettingTabRenderContext } from "./setting_helpers";

/**
 * Renders the Sync Control settings tab.
 * 渲染“同步控制”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderSyncSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setName($("setting.sync.auto_note")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.syncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.syncEnabled) {
        ctx.plugin.settings.syncEnabled = value
        ctx.refresh()
        await ctx.plugin.saveAndReloadServices("syncEnabled")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_note_desc"))

  new Setting(set).setName($("setting.sync.auto_config")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.configSyncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.configSyncEnabled) {
        ctx.plugin.settings.configSyncEnabled = value
        await ctx.plugin.saveAndReloadServices("configSyncEnabled")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_config_desc"))

  new Setting(set).setName($("setting.sync.binary_limit")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.binarySyncLimitEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.binarySyncLimitEnabled) {
        ctx.plugin.settings.binarySyncLimitEnabled = value
        ctx.refresh()
        await ctx.plugin.saveAndReloadServices("binarySyncLimitEnabled")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.binary_limit_desc"))

  if (ctx.plugin.settings.binarySyncLimitEnabled) {
    new Setting(set).setName($("setting.sync.attachment_limit")).addText((text) =>
      text
        .setPlaceholder("50")
        .setValue((ctx.plugin.settings.attachmentSyncLimit ?? 50).toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            ctx.plugin.settings.attachmentSyncLimit = numValue
            await ctx.plugin.saveAndReloadServices()
          }
        }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.attachment_limit_desc") + "\n" + $("setting.sync.hash_sampling_desc"))
  }

  new Setting(set).setName($("setting.sync.note_limit")).addText((text) =>
    text
      .setPlaceholder("20")
      .setValue((ctx.plugin.settings.noteSyncLimit ?? 20).toString())
      .onChange(async (value) => {
        const numValue = parseInt(value)
        if (!isNaN(numValue) && numValue >= 0) {
          ctx.plugin.settings.noteSyncLimit = numValue
          await ctx.plugin.saveAndReloadServices()
        }
      }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.note_limit_desc"))

  new Setting(set).setName($("setting.sync.hash_limit_toggle")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.hashSyncLimitEnabled !== false).onChange(async (value) => {
      if (value != ctx.plugin.settings.hashSyncLimitEnabled) {
        ctx.plugin.settings.hashSyncLimitEnabled = value
        ctx.refresh()
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.hash_limit_toggle_desc"))

  if (ctx.plugin.settings.hashSyncLimitEnabled !== false) {
    new Setting(set).setName($("setting.sync.hash_limit")).addText((text) =>
      text
        .setPlaceholder("20000")
        .setValue((ctx.plugin.settings.hashSyncLimit ?? 20000).toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            ctx.plugin.settings.hashSyncLimit = numValue
            await ctx.plugin.saveAndReloadServices()
          }
        }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.hash_limit_desc"))
  }

  new Setting(set).setName($("setting.sync.pdf_state")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.pdfSyncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.pdfSyncEnabled) {
        ctx.plugin.settings.pdfSyncEnabled = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.pdf_state_desc"))

  new Setting(set).setName($("setting.sync.concurrency_control")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.concurrencyControlEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.concurrencyControlEnabled) {
        ctx.plugin.settings.concurrencyControlEnabled = value
        ctx.plugin.menuManager.refreshConcurrencyIndicator()
        ctx.refresh()
        await ctx.plugin.saveAndReloadServices("concurrencyControlEnabled")
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.concurrency_control_desc"))

  if (ctx.plugin.settings.concurrencyControlEnabled) {
    new Setting(set).setName($("setting.sync.max_concurrency")).addSlider((slider) =>
      slider
        .setLimits(1, 200, 1)
        .setValue(ctx.plugin.settings.maxConcurrentUploads)
        .onChange(async (value) => {
          if (value != ctx.plugin.settings.maxConcurrentUploads) {
            ctx.plugin.settings.maxConcurrentUploads = value
            ctx.plugin.menuManager.refreshConcurrencyIndicator()
            await ctx.plugin.saveAndReloadServices("maxConcurrentUploads")
          }
        }),
    )
    ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.max_concurrency_desc"))
  }

  new Setting(set).setName($("setting.sync.offline_delete")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.offlineDeleteSyncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.offlineDeleteSyncEnabled) {
        ctx.plugin.settings.offlineDeleteSyncEnabled = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.offline_delete_desc"))

  new Setting(set).setName($("setting.sync.manual_sync")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.manualSyncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.manualSyncEnabled) {
        ctx.plugin.settings.manualSyncEnabled = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.manual_sync_desc"))

  new Setting(set).setName($("setting.sync.readonly_sync")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.readonlySyncEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.readonlySyncEnabled) {
        ctx.plugin.settings.readonlySyncEnabled = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.readonly_sync_desc"))

  new Setting(set).setName($("setting.sync.auto_pause_minimized")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.autoPauseMinimized).onChange(async (value) => {
      if (value != ctx.plugin.settings.autoPauseMinimized) {
        ctx.plugin.settings.autoPauseMinimized = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_pause_minimized_desc"))

  new Setting(set).setName($("setting.sync.mobile_blur_pause")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.mobileBlurPauseEnabled).onChange(async (value) => {
      if (value != ctx.plugin.settings.mobileBlurPauseEnabled) {
        ctx.plugin.settings.mobileBlurPauseEnabled = value
        await ctx.plugin.saveAndReloadServices()
      }
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.mobile_blur_pause_desc"))

  ctx.addRuleSetting(
    set,
    $("setting.sync.exclude"),
    $("setting.sync.exclude_desc"),
    () => parseRules(ctx.plugin.settings.syncExcludeFolders),
    async (rules) => {
      ctx.plugin.settings.syncExcludeFolders = JSON.stringify(rules)
      await ctx.plugin.saveAndReloadServices()
    },
    true,
    $("ui.button.add_rule"),
    $("setting.sync.exclude_placeholder"),
    $("ui.button.edit_exclude"),
    true,
  )

  ctx.addRuleSetting(
    set,
    $("setting.sync.exclude_extensions"),
    $("setting.sync.exclude_extensions_desc"),
    () => parseRules(ctx.plugin.settings.syncExcludeExtensions),
    async (rules) => {
      ctx.plugin.settings.syncExcludeExtensions = JSON.stringify(rules)
      await ctx.plugin.saveAndReloadServices()
    },
    false,
    $("ui.button.add_rule"),
    $("setting.sync.exclude_extensions_placeholder"),
    $("ui.button.edit_extension"),
  )

  ctx.addRuleSetting(
    set,
    $("setting.sync.exclude_whitelist"),
    $("setting.sync.exclude_whitelist_desc"),
    () => parseRules(ctx.plugin.settings.syncExcludeWhitelist),
    async (rules) => {
      ctx.plugin.settings.syncExcludeWhitelist = JSON.stringify(rules)
      await ctx.plugin.saveAndReloadServices()
    },
    true,
    $("ui.button.add_rule"),
    $("setting.sync.exclude_placeholder"),
    $("ui.button.edit_whitelist"),
    true,
  )

  ctx.addRuleSetting(
    set,
    $("setting.sync.config_dirs"),
    $("setting.sync.config_dirs_desc"),
    () => parseRules(ctx.plugin.settings.configSyncOtherDirs),
    async (rules) => {
      ctx.plugin.settings.configSyncOtherDirs = JSON.stringify(rules)
      await ctx.plugin.saveAndReloadServices()
    },
    false,
    $("ui.button.add_dir"),
    $("setting.sync.config_dirs_placeholder"),
    $("ui.button.edit_dir"),
    true,
    { onlyFolders: true, onlyHidden: false, excludeConfigDir: true },
  )

  new Setting(set).setName($("setting.sync.sync_delay")).addText((text) =>
    text
      .setPlaceholder("0")
      .setValue(ctx.plugin.settings.syncUpdateDelay.toString())
      .onChange(async (value) => {
        const numValue = parseInt(value)
        if (!isNaN(numValue) && numValue >= 0) {
          ctx.plugin.settings.syncUpdateDelay = numValue
          await ctx.plugin.saveAndReloadServices()
        }
      }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.sync_delay_desc"))

  new Setting(set)
    .setName($("setting.sync.merge_strategy"))
    .setClass("fns-setting-item-vertical")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("", $("setting.sync.strategy_default"))
        .addOption("newTimeMerge", $("setting.sync.strategy_new"))
        .addOption("ignoreTimeMerge", $("setting.sync.strategy_force"))
        .addOption("manualMerge", $("setting.sync.strategy_manual"))
        .setValue(ctx.plugin.settings.offlineSyncStrategy || "")
        .onChange(async (value) => {
          ctx.plugin.settings.offlineSyncStrategy = value
          await ctx.plugin.saveAndReloadServices("offlineSyncStrategy")
          ctx.plugin.websocket.sendClientInfo()
        }),
    )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.merge_strategy_desc"))
}
