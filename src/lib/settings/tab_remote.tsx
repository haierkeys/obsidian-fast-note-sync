import { Setting } from "obsidian";
import { createRoot } from "react-dom/client";
import { showSyncNotice } from "../utils/helpers";
import { SettingsView } from "../../views/settings-view";
import { $ } from "../../i18n/lang";
import { updateVaultName } from "./vault_name";
import { VaultNameModal } from "./setting_modals";
import type { SettingTabRenderContext } from "./setting_helpers";

/**
 * Renders the Remote configuration settings tab.
 * 渲染“远端配置”设置选项卡。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderRemoteSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  new Setting(set).setDesc($("setting.remote.setup_desc")).setHeading().setClass("fast-note-sync-settings-tag-desc")

  const apiSet = set.createDiv()
  apiSet.addClass("fast-note-sync-settings")

  const root = createRoot(apiSet)
  ctx.roots.push(root)
  // Set a placeholder space so search does not treat it as an empty element and hide it
  // 预设一个小文本，防止被搜索逻辑判定为“空元素”而隐藏
  apiSet.setText(" ")
  window.setTimeout(() => {
    root.render(<SettingsView plugin={ctx.plugin} />)
  }, 50)

  new Setting(set)
    .setClass("fns-setting-item-vertical")
    .setName($("setting.remote.api_url"))
    .addText((text) =>
      text
        .setPlaceholder($("setting.remote.api_url_placeholder"))
        .setValue(ctx.plugin.settings.api)
        .onChange(async (value) => {
          if (value != ctx.plugin.settings.api) {
            ctx.plugin.wsSettingChange = true
            ctx.plugin.settings.api = value
            ctx.plugin.localStorageManager.clearSyncTime()
            await ctx.plugin.saveAndReloadServices()
          }
        }),
    )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.api_url_desc"))

  if (ctx.plugin.settings.api && ctx.plugin.settings.api.toLowerCase().startsWith("http://")) {
    const warningEl = set.createDiv("fns-setting-warning");
    warningEl.setText($("setting.remote.http_warning"));
  }

  new Setting(set)
    .setClass("fns-setting-item-vertical")
    .setName($("setting.remote.api_token"))
    .addText((text) =>
      text
        .setPlaceholder($("setting.remote.api_token_placeholder"))
        .setValue(ctx.plugin.settings.apiToken)
        .onChange(async (value) => {
          if (value != ctx.plugin.settings.apiToken) {
            ctx.plugin.wsSettingChange = true
            ctx.plugin.settings.apiToken = value
            ctx.plugin.localStorageManager.clearSyncTime()
            await ctx.plugin.saveAndReloadServices()
          }
        }),
    )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.api_token_desc"))

  new Setting(set)
    .setName($("setting.remote.vault_name"))
    .addText((text) => {
      text
        .setPlaceholder($("setting.remote.vault_name"))
        .setValue(ctx.plugin.settings.vault);

      text.inputEl.readOnly = true;
      text.inputEl.addClass("fns-clickable");

      text.inputEl.addEventListener("focus", () => {
        text.inputEl.blur();
      });

      text.inputEl.onclick = () => {
        new VaultNameModal(ctx.app, ctx.plugin.settings.vault, async (newValue) => {
          await updateVaultName(ctx.plugin, newValue, () => ctx.plugin.syncRuntime.onVaultReset(ctx.plugin));
          text.setValue(newValue);
          showSyncNotice($("setting.debug.clear_cache_success") || "Sync cache cleared successfully");
        }).open();
      };
    });
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.vault_name_desc"))

  new Setting(set).setName($("setting.remote.auto_redirect")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.autoRedirectEnabled).onChange(async (value) => {
      ctx.plugin.settings.autoRedirectEnabled = value
      await ctx.plugin.saveAndReloadServices()
      ctx.refresh()
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.auto_redirect_desc"))

  if (ctx.plugin.settings.autoRedirectEnabled) {
    new Setting(set)
      .setName($("setting.remote.allowed_redirect_domains") || "跳转域名允许清单")
      .addTextArea((text) =>
        text
          .setPlaceholder($("setting.remote.allowed_redirect_domains_placeholder"))
          .setValue(ctx.plugin.settings.allowedRedirectDomains || "")
          .onChange(async (value) => {
            ctx.plugin.settings.allowedRedirectDomains = value
            await ctx.plugin.saveSettings()
          }),
      )
    ctx.setDescWithBreaks(
      set.lastElementChild as HTMLElement,
      $("setting.remote.allowed_redirect_domains_desc") || "设置允许自动重定向的目标域名列表。相同域名下的重定向默认允许。多条规则请使用换行或逗号分隔，支持通配符（如 *.example.com）。"
    )
  }

  new Setting(set).setName($("setting.remote.ws_pre_probe")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
    toggle.setValue(ctx.plugin.settings.wsPreProbeEnabled).onChange(async (value) => {
      ctx.plugin.settings.wsPreProbeEnabled = value
      await ctx.plugin.saveAndReloadServices()
    }),
  )
  ctx.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.ws_pre_probe_desc"))

  new Setting(set).setName($("setting.remote.client_name")).addText((text) =>
    text
      .setPlaceholder($("setting.remote.client_name_placeholder"))
      .setValue(ctx.plugin.localStorageManager.getMetadata("clientName") as string)
      .onChange(async (value) => {
        const trimmedValue = value.trim()
        if (trimmedValue != ctx.plugin.localStorageManager.getMetadata("clientName")) {
          ctx.plugin.localStorageManager.setMetadata("clientName", trimmedValue)
        }
      }),
  )
  ctx.setDescWithBreaks(
    set.lastElementChild as HTMLElement,
    $("setting.remote.client_name_desc") + $("setting.remote.client_name_privacy_note")
  )
}
