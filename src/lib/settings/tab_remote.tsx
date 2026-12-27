import { testConnection } from "../ui/connection_test";
import { Setting, type SettingDefinitionRender } from "obsidian";
import { createRoot } from "react-dom/client";
import { showSyncNotice } from "../utils/helpers";
import { SettingsView } from "../../views/settings-view";
import { $ } from "../../i18n/lang";
import { updateVaultName } from "./vault_name";
import { VaultNameModal } from "./setting_modals";
import { createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Builds declarative setting definitions for the Remote configuration tab.
 * 构建“远端配置”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Remote tab / 远端配置选项卡的声明式设置项数组
 */
export function getRemoteSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "REMOTE", {
      id: "remote-setup-panel",
      name: $("setting.remote.paste_config"),
      searchDesc: `${$("setting.remote.setup_desc")} ${$("setting.remote.paste_config")}`,
      customBlock: true,
      configure: (setting) => {
        new Setting(setting.settingEl)
          .setDesc($("setting.remote.setup_desc"))
          .setHeading()
          .setClass("fast-note-sync-settings-tag-desc");

        const apiSet = setting.settingEl.createDiv();
        apiSet.addClass("fast-note-sync-settings");

        const root = createRoot(apiSet);
        ctx.roots.push(root);
        // Set a placeholder space so search does not treat it as an empty element and hide it.
        // 预设一个小文本，防止被搜索逻辑判定为“空元素”而隐藏。
        apiSet.setText(" ");
        const timerId = window.setTimeout(() => {
          root.render(<SettingsView plugin={ctx.plugin} />);
        }, 50);

        return () => {
          window.clearTimeout(timerId);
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
    createSettingDef(ctx, "REMOTE", {
      id: "remote-api-url",
      name: $("setting.remote.api_url"),
      rawDesc: $("setting.remote.api_url_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-vertical").addText((text) =>
          text
            .setPlaceholder($("setting.remote.api_url_placeholder"))
            .setValue(ctx.plugin.settings.api)
            .onChange(async (value) => {
              if (value != ctx.plugin.settings.api) {
                ctx.plugin.wsSettingChange = true;
                ctx.plugin.settings.api = value;
                ctx.plugin.localStorageManager.clearSyncTime();
                ctx.refreshState();
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-http-warning",
      name: "",
      searchable: false,
      customBlock: true,
      visible: () => Boolean(ctx.plugin.settings.api && ctx.plugin.settings.api.toLowerCase().startsWith("http://")),
      configure: (setting) => {
        const warningEl = setting.settingEl.createDiv("fns-setting-warning");
        warningEl.setText($("setting.remote.http_warning"));
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-test-connection",
      name: $("ui.probe.title"),
      rawDesc: $("ui.probe.desc"),
      configure: (setting) => {
        setting.addButton(button => button.setButtonText($("ui.probe.title")).onClick(async () => {
          button.setDisabled(true);
          try { await testConnection(ctx.plugin); }
          finally { button.setDisabled(false); }
        }));
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-api-token",
      name: $("setting.remote.api_token"),
      rawDesc: $("setting.remote.api_token_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-vertical").addText((text) =>
          text
            .setPlaceholder($("setting.remote.api_token_placeholder"))
            .setValue(ctx.plugin.settings.apiToken)
            .onChange(async (value) => {
              if (value != ctx.plugin.settings.apiToken) {
                ctx.plugin.wsSettingChange = true;
                ctx.plugin.settings.apiToken = value;
                ctx.plugin.localStorageManager.clearSyncTime();
                await ctx.plugin.saveAndReloadServices();
              }
            }),
        );
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-vault-name",
      name: $("setting.remote.vault_name"),
      rawDesc: $("setting.remote.vault_name_desc"),
      configure: (setting) => {
        setting.addText((text) => {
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
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-auto-redirect",
      name: $("setting.remote.auto_redirect"),
      rawDesc: $("setting.remote.auto_redirect_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.autoRedirectEnabled).onChange(async (value) => {
            ctx.plugin.settings.autoRedirectEnabled = value;
            await ctx.plugin.saveAndReloadServices();
            ctx.refreshState();
          }),
        );
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-allowed-redirect-domains",
      name: $("setting.remote.allowed_redirect_domains") || "跳转域名允许清单",
      rawDesc:
        $("setting.remote.allowed_redirect_domains_desc") ||
        "设置允许自动重定向的目标域名列表。相同域名下的重定向默认允许。多条规则请使用换行或逗号分隔，支持通配符（如 *.example.com）。",
      visible: () => ctx.plugin.settings.autoRedirectEnabled,
      configure: (setting) => {
        setting.addTextArea((text) =>
          text
            .setPlaceholder($("setting.remote.allowed_redirect_domains_placeholder"))
            .setValue(ctx.plugin.settings.allowedRedirectDomains || "")
            .onChange(async (value) => {
              ctx.plugin.settings.allowedRedirectDomains = value;
              await ctx.plugin.saveSettings();
            }),
        );
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-ws-pre-probe",
      name: $("setting.remote.ws_pre_probe"),
      rawDesc: $("setting.remote.ws_pre_probe_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.wsPreProbeEnabled).onChange(async (value) => {
            ctx.plugin.settings.wsPreProbeEnabled = value;
            await ctx.plugin.saveAndReloadServices();
          }),
        );
      },
    }),
    createSettingDef(ctx, "REMOTE", {
      id: "remote-client-name",
      name: $("setting.remote.client_name"),
      rawDesc: $("setting.remote.client_name_desc") + $("setting.remote.client_name_privacy_note"),
      configure: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder($("setting.remote.client_name_placeholder"))
            .setValue(ctx.plugin.localStorageManager.getMetadata("clientName") as string)
            .onChange(async (value) => {
              const trimmedValue = value.trim();
              if (trimmedValue != ctx.plugin.localStorageManager.getMetadata("clientName")) {
                ctx.plugin.localStorageManager.setMetadata("clientName", trimmedValue);
              }
            }),
        );
      },
    }),
  ];
}

/**
 * Renders the Remote configuration settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“远端配置”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderRemoteSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getRemoteSettingDefinitions(ctx), ctx, set);
}
