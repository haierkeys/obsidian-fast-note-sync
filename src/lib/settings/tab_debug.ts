import { SyncLogManager } from "../sync/sync_log_manager";
import { Platform, requestUrl, type SettingDefinitionRender } from "obsidian";
import { unzipSync } from "fflate";
import { getPluginDir, showSyncNotice, dump, dumpError } from "../utils/helpers";
import { resetSettingSyncTime, rebuildAllHashes, clearAllHashes } from "../sync/operator";
import { DebugLogModal } from "../../views/debug-log-modal";
import { ConfirmModal } from "../../views/confirm-modal";
import type { AppWithInternal } from "../utils/types";
import { copySyncDiagnostics } from "../utils/sync_diagnostics";
import { $ } from "../../i18n/lang";
import { DEFAULT_SETTINGS, type TabId } from "./setting_schema";
import { InputModal } from "./setting_modals";
import { buildDebugInfo, createSettingDef, renderDefinitionsLegacy, type SettingTabRenderContext } from "./setting_helpers";

/**
 * Downloads, unzips, and overwrites the plugin with a specific version, then safely hot-reloads it.
 * 下载、解压并覆盖安装指定版本的插件，并在完成后安全热重载插件。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param inputVersion Version string entered by the user (e.g., "2.0.12" or "v2.0.12") / 用户输入的版本号字符串（如 "2.0.12" 或 "v2.0.12"）
 * @param btn Button element disabled during installation / 安装期间禁用的按钮元素
 */
async function startVersionInstall(ctx: SettingTabRenderContext, inputVersion: string, btn: HTMLButtonElement): Promise<void> {
  dump("[fast-note-sync] startVersionInstall called with input:", inputVersion);
  let latest = inputVersion.trim();
  if (!latest) {
    showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号");
    dump("[fast-note-sync] version input is empty");
    return;
  }

  // 1. Strip possible 'v' or 'V' prefix.
  // 1. 剥离可能存在的 'v' 或 'V' 前缀。
  if (latest.startsWith("v") || latest.startsWith("V")) {
    latest = latest.substring(1);
  }
  dump("[fast-note-sync] sanitized version input:", latest);

  // 2. Strict regex validation for x.x.x format.
  // 2. 严格的 x.x.x 格式正则表达式校验。
  const versionRegex = /^\d+\.\d+\.\d+$/;
  if (!versionRegex.test(latest)) {
    showSyncNotice($("setting.debug.version_install_invalid") || "版本号格式错误，必须为 x.x.x 格式（例如: 2.0.12）");
    dump("[fast-note-sync] version format check failed:", latest);
    return;
  }

  const tag = "v" + latest;
  const confirmMsg = ($("setting.debug.version_install_confirm") || "确认要从更新源下载并覆盖安装版本为 ${version} 的插件吗？").replace("${version}", tag);

  dump("[fast-note-sync] opening ConfirmModal for tag:", tag);
  new ConfirmModal(
    ctx.app,
    $("ui.title.notice"),
    confirmMsg,
    () => {
      void (async () => {
        dump("[fast-note-sync] ConfirmModal confirmed. Disabling button...");

        btn.disabled = true;
        const originalText = btn.textContent || "";
        dump("[fast-note-sync] original button text:", originalText);
        btn.textContent = $("setting.debug.version_installing") || "正在安装...";

        try {
          const source = ctx.plugin.settings.updateSource || "github";
          const zipFileName = `fast-note-sync-v${latest}.zip`;
          const pluginDir = getPluginDir(ctx.plugin);

          let url = "";
          if (source === "github") {
            url = `https://github.com/haierkeys/obsidian-fast-note-sync/releases/download/${latest}/${zipFileName}`;
          } else {
            // CNB release URL format: releases/download/{version}/fast-note-sync-v{version}.zip
            // CNB 链接格式：releases/download/{version}/fast-note-sync-v{version}.zip
            url = `https://cnb.cool/haierkeys/obsidian-fast-note-sync/-/releases/download/${latest}/${zipFileName}`;
          }

          dump(`[fast-note-sync] preparing download. Source: ${source}, Tag: ${tag}, Zip: ${zipFileName}, Dir: ${pluginDir}, URL: ${url}`);
          showSyncNotice($("ui.version.downloading_file", { file: zipFileName }) || `正在下载 ${zipFileName}...`);

          // 3. Download zip with requestUrl to bypass CORS and improve reliability.
          // 3. 跨域下载 Zip 包。
          dump("[fast-note-sync] initiating requestUrl request to:", url);
          const response = await requestUrl({
            url: url,
            method: "GET",
          });

          dump("[fast-note-sync] requestUrl returned. status:", response.status);
          if (response.status !== 200) {
            throw new Error(`Failed to download ${zipFileName}: ${response.status}`);
          }

          showSyncNotice($("ui.notice.version_download_extract"));
          const arrayBuffer = response.arrayBuffer;
          dump("[fast-note-sync] arrayBuffer loaded. size in bytes:", arrayBuffer.byteLength);

          dump("[fast-note-sync] unzipping file contents with fflate...");
          const unzipped: Record<string, Uint8Array> = unzipSync(new Uint8Array(arrayBuffer));
          dump("[fast-note-sync] unzip completed. Total items in zip:", Object.keys(unzipped).length);

          // 4. Automatically detect root prefix in zip by locating manifest.json.
          // 4. 自动检测根目录前缀（寻找 manifest.json 所在位置）。
          let rootPrefix = "";
          const fileNames = Object.keys(unzipped);
          const manifestFile = fileNames.find((f) => f.endsWith("manifest.json"));
          if (manifestFile) {
            rootPrefix = manifestFile.replace("manifest.json", "");
          }
          dump("[fast-note-sync] zip root prefix detected:", rootPrefix || "(none)");

          const files = Object.entries(unzipped).filter(([name]) => !name.endsWith("/") && name.startsWith(rootPrefix));
          dump("[fast-note-sync] total files filtered to extract:", files.length);

          // 5. Extract and overwrite files recursively.
          // 5. 递归解压并覆盖写入。
          let count = 0;
          for (const [realFilename, content] of files) {
            const relativeFilename = realFilename.substring(rootPrefix.length);
            if (!relativeFilename) continue;

            const path = `${pluginDir}/${relativeFilename}`;
            dump(`[fast-note-sync] extracting file [${++count}/${files.length}]: ${relativeFilename} -> ${path}`);

            // Ensure parent directory exists.
            // 确保父目录存在。
            const pathParts = relativeFilename.split("/");
            if (pathParts.length > 1) {
              let currentPath = pluginDir;
              for (let i = 0; i < pathParts.length - 1; i++) {
                currentPath += `/${pathParts[i]}`;
                if (!(await ctx.plugin.app.vault.adapter.exists(currentPath))) {
                  dump(`[fast-note-sync] creating directory: ${currentPath}`);
                  await ctx.plugin.app.vault.adapter.mkdir(currentPath);
                }
              }
            }

            dump(`[fast-note-sync] writing binary data to: ${path}`);
            await ctx.plugin.app.vault.adapter.writeBinary(path, content.buffer as ArrayBuffer);
          }
          dump("[fast-note-sync] all files successfully extracted and written to filesystem.");

          // 6. Hot reload plugin.
          // 6. 热重载插件。
          showSyncNotice($("setting.debug.version_installing_notice") || "正在安装指定版本插件...");
          dump("[fast-note-sync] initiating plugin hot reload...");

          const app = ctx.app as AppWithInternal;
          const plugins = app.plugins;
          if (!plugins) {
            throw new Error("Cannot find plugin manager.");
          }

          const id = ctx.plugin.manifest.id;
          dump("[fast-note-sync] target plugin ID to reload:", id);

          await new Promise((resolve) => window.setTimeout(resolve, 500));

          dump("[fast-note-sync] disabling plugin...");
          await plugins.disablePlugin(id);
          dump("[fast-note-sync] loading plugin manifests...");
          await plugins.loadManifests();
          dump("[fast-note-sync] enabling plugin...");
          await plugins.enablePlugin(id);

          dump("[fast-note-sync] hot reload finished successfully.");
          showSyncNotice($("setting.debug.version_install_success") || "插件安装并重载成功", 10000);
        } catch (e) {
          const errorMsg = e instanceof Error ? e.message : String(e);
          dumpError("[fast-note-sync] manual version install failed with error:", e);
          showSyncNotice(($("setting.debug.version_install_fail") || "插件安装失败") + ": " + errorMsg);
        } finally {
          dump("[fast-note-sync] startVersionInstall execution completed. Restoring button state.");
          btn.disabled = false;
          btn.textContent = originalText || "开始安装";
        }
      })();
    },
    $("ui.button.confirm"),
    $("ui.button.cancel"),
    false,
  ).open();
}

/**
 * Renders shared debug action buttons (used on both General and Debug tabs).
 * 渲染通用与调试选项卡复用的调试工具按钮组。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 * @param isHomePage Whether rendering on the General tab instead of the Debug tab / 是否渲染在通用选项卡而非调试选项卡
 */
export function renderDebugTools(ctx: SettingTabRenderContext, set: HTMLElement, isHomePage: boolean = false): void {
  const cardEl = set.createDiv("fns-debug-tools-card");
  const debugDiv = cardEl.createDiv("fast-note-sync-settings-debug");

  const debugButton = debugDiv.createEl("button");
  debugButton.setText($("setting.support.debug_copy"));
  debugButton.onclick = async () => {
    try {
      await navigator.clipboard.writeText(buildDebugInfo(ctx.app, ctx.plugin));
      showSyncNotice($("setting.support.debug_desc"));
    } catch (e) {
      console.error("[fast-note-sync] copy debug info failed:", e);
      // TODO(i18n): replace with localized key, e.g. $("setting.support.debug_copy_failed")
      // 待办（i18n）：替换为本地化键值，例如 $("setting.support.debug_copy_failed")
      showSyncNotice("Failed to copy debug info.");
    }
  };

  const diagButton = debugDiv.createEl("button");
  diagButton.setText($("setting.support.copy_diagnostics"));
  diagButton.setAttribute("title", $("setting.support.copy_diagnostics_desc"));
  diagButton.onclick = async () => {
    const ok = await copySyncDiagnostics(ctx.plugin);
    showSyncNotice(ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"));
  };

  if (isHomePage) {
    const issueButton = debugDiv.createEl("button");
    issueButton.setText($("setting.support.issue"));
    issueButton.onclick = async () => {
      try {
        await navigator.clipboard.writeText(buildDebugInfo(ctx.app, ctx.plugin));
        showSyncNotice($("setting.support.debug_desc"));
      } catch (e) {
        console.error("[fast-note-sync] copy debug info failed:", e);
        // TODO(i18n): replace with localized key, e.g. $("setting.support.debug_copy_failed")
        // 待办（i18n）：替换为本地化键值，例如 $("setting.support.debug_copy_failed")
        showSyncNotice("Failed to copy debug info.");
      }
      new ConfirmModal(
        ctx.app,
        $("ui.title.notice"),
        $("setting.support.issue_notice"),
        () => {
          window.open("https://github.com/haierkeys/obsidian-fast-note-sync/issues", "_blank");
        },
        $("ui.button.goto_feedback"),
        $("ui.button.cancel"),
        false,
      ).open();
    };

    const featureButton = debugDiv.createEl("button");
    featureButton.setText($("setting.support.feature"));
    featureButton.onclick = () => {
      window.open("https://github.com/haierkeys/obsidian-fast-note-sync/issues", "_blank");
    };

    const telegramButton = debugDiv.createEl("button");
    telegramButton.setText($("setting.support.telegram"));
    telegramButton.onclick = () => {
      window.open("https://t.me/obsidian_users", "_blank");
    };

    const logViewButton = debugDiv.createEl("button");
    logViewButton.setText($("ui.log.view_log"));
    logViewButton.onclick = () => {
      void ctx.plugin.activateLogView();
    };
  } else {
    const clearCacheButton = debugDiv.createEl("button");
    clearCacheButton.setText($("ui.menu.clear_cache"));
    clearCacheButton.onclick = () => {
      new ConfirmModal(
        ctx.app,
        $("ui.title.notice"),
        $("setting.debug.clear_cache_confirm"),
        () => {
          void (async () => {
            await resetSettingSyncTime(ctx.plugin, true);
            await clearAllHashes(ctx.plugin);
            showSyncNotice($("setting.debug.clear_cache_success"));
          })();
        },
        $("ui.button.confirm"),
        $("ui.button.cancel"),
        false,
      ).open();
    };

    const clearHashButton = debugDiv.createEl("button");
    clearHashButton.setText($("ui.menu.rebuild_hash"));
    clearHashButton.onclick = () => {
      new ConfirmModal(
        ctx.app,
        $("ui.title.notice"),
        $("setting.debug.clear_hash_desc"),
        () => {
          void rebuildAllHashes(ctx.plugin);
        },
        $("ui.button.confirm"),
        $("ui.button.cancel"),
        false,
      ).open();
    };

    const installButton = debugDiv.createEl("button");
    installButton.setText($("setting.debug.version_install_title") || "指定版本安装");
    installButton.onclick = () => {
      new InputModal(
        ctx.app,
        $("setting.debug.version_install_title") || "指定版本安装",
        $("setting.debug.version_install_desc") || "直接绕开远端服务下载并覆盖安装指定版本的插件。",
        $("setting.debug.version_install_example"),
        (val) => {
          void startVersionInstall(ctx, val, installButton);
        }
      ).open();
    };

    const resetAllButton = debugDiv.createEl("button");
    resetAllButton.addClass("mod-cta", "fns-white-text");
    resetAllButton.setText($("setting.debug.reset_all"));
    resetAllButton.onclick = () => {
      new ConfirmModal(
        ctx.app,
        $("setting.debug.reset_all"),
        $("setting.debug.reset_all_desc"),
        () => {
          void (async () => {
            // Trigger remote config clear first.
            // 先运行远端配置清理逻辑。
            if (ctx.plugin.settings.configSyncEnabled) {
              ctx.plugin.isWaitClearSync = true;
            }
            void ctx.plugin.websocket.SendMessage("SettingClear", {
              vault: ctx.plugin.settings.vault,
            }).catch((e) => dumpError(e));

            // Back up core remote connection settings.
            // 备份需要保留的远端核心配置。
            const backup = {
              api: ctx.plugin.settings.api,
              apiToken: ctx.plugin.settings.apiToken,
              vault: ctx.plugin.settings.vault,
              debugRemoteUrls: ctx.plugin.settings.debugRemoteUrls,
              networkLibrary: ctx.plugin.settings.networkLibrary,
            };
            // Back up clientName metadata.
            // 备份客户端名称（元数据）。
            const clientNameBackup = ctx.plugin.localStorageManager.getMetadata("clientName");

            // Reset settings to defaults.
            // 重置 settings 为默认值。
            ctx.plugin.settings = Object.assign({}, DEFAULT_SETTINGS);

            // Restore backed up remote settings.
            // 恢复备份的远端设置。
            ctx.plugin.settings.api = backup.api;
            ctx.plugin.settings.apiToken = backup.apiToken;
            ctx.plugin.settings.vault = backup.vault;
            ctx.plugin.settings.debugRemoteUrls = backup.debugRemoteUrls;
            ctx.plugin.settings.networkLibrary = backup.networkLibrary;

            // Reinitialize dynamic default values that depend on vault paths.
            // 重新初始化某些依赖库路径的动态默认值。
            const defaultExcludes = [
              `${getPluginDir(ctx.plugin)}/data.json`,
              `${getPluginDir(ctx.plugin)}/configHashMap.json`,
              `${getPluginDir(ctx.plugin)}/fileHashMap.json`,
              `${getPluginDir(ctx.plugin)}/folderSnapshot.json`,
              `${ctx.app.vault.configDir}/community-plugins.json`,
            ];
            ctx.plugin.settings.syncExcludeFolders = JSON.stringify(defaultExcludes.map((pattern) => ({ pattern, caseSensitive: false })));

            // Preserve clientName metadata.
            // 确保客户端名称不被重置。
            if (clientNameBackup) {
              ctx.plugin.localStorageManager.setMetadata("clientName", clientNameBackup);
            }

            // Clear sync timestamps and rebuild hash tables.
            // 深度清理：同步时间记录 + 哈希表。
            await resetSettingSyncTime(ctx.plugin);
            await rebuildAllHashes(ctx.plugin);

            // Save settings and reload services.
            // 保存设置。
            await ctx.plugin.saveAndReloadServices();

            showSyncNotice($("setting.debug.reset_all_success"));

            // Refresh settings page to show changes.
            // 重新渲染设置页面以展示变化。
            ctx.refresh();
          })();
        },
        $("ui.button.confirm"),
        $("ui.button.cancel"),
        false,
      ).open();
    };
  }

  if (Platform.isDesktopApp) {
    const consoleTipRow = cardEl.createDiv("fns-debug-console-tip");

    const infoEl = consoleTipRow.createDiv("fns-debug-console-tip-text");
    infoEl.setText($("setting.support.console_tip"));

    const keys = consoleTipRow.createDiv("custom-shortcuts fns-debug-console-shortcuts");
    if (Platform.isMacOS === true) {
      keys.createEl("kbd", { text: $("setting.support.console_mac") });
    } else {
      keys.createEl("kbd", { text: $("setting.support.console_win") });
    }
  }
}

/**
 * Builds the declarative setting definition wrapping the shared debug action buttons.
 * 构建封装共享调试工具按钮组的声明式设置项定义，并将所有按钮文案汇总至搜索描述中。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param tabId Owning tab identifier ("GENERAL" or "DEBUG") / 所属选项卡标识（"GENERAL" 或 "DEBUG"）
 * @param isHomePage Whether rendered on the General tab / 是否渲染在通用选项卡
 * @returns Declarative setting definition for the debug tool bar / 调试工具栏的声明式设置项
 */
export function getDebugToolsSettingDef(
  ctx: SettingTabRenderContext,
  tabId: TabId,
  isHomePage: boolean,
): SettingDefinitionRender {
  const toolLabels = isHomePage
    ? [
        $("setting.support.debug_copy"),
        $("setting.support.copy_diagnostics"),
        $("setting.support.issue"),
        $("setting.support.feature"),
        $("setting.support.telegram"),
        $("ui.log.view_log"),
      ]
    : [
        $("setting.support.debug_copy"),
        $("setting.support.copy_diagnostics"),
        $("ui.menu.clear_cache"),
        $("ui.menu.rebuild_hash"),
        $("setting.debug.version_install_title") || "指定版本安装",
        $("setting.debug.reset_all"),
      ];

  return createSettingDef(ctx, tabId, {
    id: isHomePage ? "general-debug-tools" : "debug-tools",
    name: isHomePage ? $("setting.support.debug_copy") : $("ui.menu.clear_cache"),
    searchDesc: toolLabels.filter(Boolean).join(" / "),
    customBlock: true,
    configure: (setting) => {
      renderDebugTools(ctx, setting.settingEl, isHomePage);
    },
  });
}

/**
 * Builds declarative setting definitions for the Debug tab.
 * 构建“调试”选项卡的声明式设置项定义。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @returns Declarative setting definitions for the Debug tab / 调试选项卡的声明式设置项数组
 */
export function getDebugSettingDefinitions(ctx: SettingTabRenderContext): SettingDefinitionRender[] {
  return [
    createSettingDef(ctx, "DEBUG", {
        id: "debug-sync-log-file",
        name: $("ui.log.file_setting"),
        rawDesc: $("ui.log.file_desc"),

        configure: (setting) => {
          const logs = SyncLogManager.getInstance()
          setting.setDesc($("ui.log.file_desc"))
            .addButton(button => button.setButtonText($("ui.log.file_open")).onClick(() => {
              const viewer = new DebugLogModal(ctx.plugin.app, {
                path: logs.filePath(ctx.plugin),
                read: () => logs.readLogFile(ctx.plugin),
              })
              viewer.open()
              if (viewer.containerEl.win !== button.buttonEl.win) viewer.containerEl.win.focus()
            }))
            .addToggle(toggle => toggle.setValue(ctx.plugin.settings.syncLogFileEnabled).onChange(async value => {
              ctx.plugin.settings.syncLogFileEnabled = value
              if (!value) await logs.flushLogFile()
              await ctx.plugin.saveSettings()
            }))
        },
      }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-log-enabled",
      name: $("setting.support.log"),
      rawDesc: $("setting.support.log_desc"),
      configure: (setting) => {
        setting.addDropdown((dropdown) =>
          dropdown
            .addOption("off", $("setting.support.log_off"))
            .addOption("console", $("setting.support.log_console"))
            .addOption("internal", $("setting.support.log_internal"))
            .setValue(ctx.plugin.settings.logEnabled || "off")
            .onChange(async (value: "off" | "console" | "internal") => {
              ctx.plugin.settings.logEnabled = value;
              await ctx.plugin.saveAndReloadServices();
              // Re-render to update button visibility.
              // 更新查看日志按钮显示状态。
              ctx.refreshState();
            }),
        );
      },
    }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-log-view",
      name: $("setting.support.log_view"),
      visible: () => ctx.plugin.settings.logEnabled === "internal",
      configure: (setting) => {
        setting.addButton((btn) =>
          btn.setButtonText($("setting.support.log_view")).onClick(() => {
            new DebugLogModal(ctx.app).open();
          }),
        );
      },
    }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-network-library",
      name: $("setting.debug.network_library"),
      rawDesc: $("setting.debug.network_library_desc"),
      configure: (setting) => {
        setting.addDropdown((dropdown) =>
          dropdown
            .addOption("fetch", "Fetch")
            .addOption("requestUrl", "Request URL")
            .setValue(ctx.plugin.settings.networkLibrary)
            .onChange(async (value: "fetch" | "requestUrl") => {
              ctx.plugin.settings.networkLibrary = value;
              await ctx.plugin.saveAndReloadServices();
            }),
        );
      },
    }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-remote-urls",
      name: $("setting.support.debug_url"),
      rawDesc: $("setting.support.debug_url_desc"),
      configure: (setting) => {
        setting.addTextArea((text) =>
          text
            .setPlaceholder("http://192.168.1.100:8080\nhttp://debug.example.com")
            .setValue(ctx.plugin.settings.debugRemoteUrls)
            .onChange(async (value) => {
              ctx.plugin.settings.debugRemoteUrls = value;
              await ctx.plugin.saveAndReloadServices();
            }),
        );
      },
    }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-protobuf",
      name: $("setting.debug.protobuf"),
      rawDesc: $("setting.debug.protobuf_desc"),
      configure: (setting) => {
        setting.setClass("fns-setting-item-checkbox").addToggle((toggle) =>
          toggle.setValue(ctx.plugin.settings.protobufEnabled !== false).onChange(async (value) => {
            ctx.plugin.settings.protobufEnabled = value;
            await ctx.plugin.saveAndReloadServices();
            // Send updated ClientInfo immediately to sync protocol change to the server.
            // 立即发送更新后的 ClientInfo 以便向服务端同步协议变更。
            ctx.plugin.websocket?.sendClientInfo();
          }),
        );
      },
    }),
    createSettingDef(ctx, "DEBUG", {
      id: "debug-clear-remote",
      name: $("setting.sync.clear_remote"),
      rawDesc: $("setting.sync.clear_remote_desc"),
      useMarkdownDesc: false,
      configure: (setting) => {
        setting
          .setDesc($("setting.sync.clear_remote_desc"))
          .setClass("fns-setting-item-vertical")
          .addButton((btn) => {
            const destBtn = btn as unknown as { setDestructive(): void };
            if (typeof destBtn.setDestructive === "function") {
              destBtn.setDestructive();
            } else {
              const legacyBtn = btn as unknown as { setWarning(): void };
              legacyBtn.setWarning();
            }
            btn.setButtonText($("setting.sync.clear_remote")).onClick(async () => {
              new ConfirmModal(ctx.app, $("setting.sync.clear_remote"), $("setting.sync.clear_remote_confirm"), () => {
                if (ctx.plugin.settings.configSyncEnabled) {
                  ctx.plugin.isWaitClearSync = true;
                }
                void ctx.plugin.websocket.SendMessage("SettingClear", {
                  vault: ctx.plugin.settings.vault,
                });

                btn.setDisabled(true);
                btn.setIcon("check");
                window.setTimeout(() => {
                  btn.setDisabled(false);
                  btn.setIcon("");
                  btn.setButtonText($("setting.sync.clear_remote"));
                }, 5000);
              }).open();
            });
          });
      },
    }),
    getDebugToolsSettingDef(ctx, "DEBUG", false),
  ];
}

/**
 * Renders the Debug settings tab for legacy Obsidian (< 1.13.0) fallback.
 * 渲染“调试”设置选项卡（用于旧版 Obsidian < 1.13.0 回退）。
 * @param ctx Shared settings tab render context / 共享的设置选项卡渲染上下文
 * @param set Container element to render controls into / 用于渲染控件的容器元素
 */
export function renderDebugSettings(ctx: SettingTabRenderContext, set: HTMLElement): void {
  renderDefinitionsLegacy(getDebugSettingDefinitions(ctx), ctx, set);
}
