import { App, Component, MarkdownRenderer, Platform, Setting } from "obsidian";
import type { Root } from "react-dom/client";
import type { SyncRule } from "../utils/helpers";
import { RuleEditorModal } from "../../views/rule-editor-modal";
import type { PathSuggestOptions } from "../../views/path-suggest";
import { RuleEditor } from "../../views/rule-editor";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

/**
 * Shared render context passed from SettingTab to each tab renderer.
 * 由 SettingTab 传递给各选项卡渲染模块的共享上下文。
 */
export interface SettingTabRenderContext {
  app: App;
  plugin: FastSync;
  roots: Root[];
  component: Component;
  refresh: () => void;
  resetLastViewMode: () => void;
  setDescWithBreaks: (el: HTMLElement, desc: string) => void;
  addRuleSetting: (
    set: HTMLElement,
    name: string,
    desc: string,
    getRules: () => SyncRule[],
    onSave: (rules: SyncRule[]) => void | Promise<void>,
    showCaseSensitive?: boolean,
    addButtonText?: string,
    inputPlaceholder?: string,
    editButtonText?: string,
    usePathSuggest?: boolean,
    pathSuggestOptions?: PathSuggestOptions
  ) => void;
}

/**
 * Previews toast position with fixed text "Toast".
 * 预览 toast 位置，文案固定为 "Toast"。
 * @param top Top offset in pixels for the preview toast / 预览 toast 距顶部的偏移量（像素）
 * @example
 * ```ts
 * showTestToast(110);
 * ```
 */
export function showTestToast(top: number): void {
  const existing = activeDocument.querySelector(".fns-preview-toast")
  if (existing) existing.remove()
  const toast = activeDocument.body.createDiv()
  // Reuse .fns-mobile-toast styles, overriding top only
  // 复用 .fns-mobile-toast 的样式，仅覆盖 top
  toast.className = "fns-mobile-toast fns-preview-toast"
  toast.style.setProperty("--fns-toast-top-preview", `${top}px`)
  toast.textContent = "Toast"
  window.setTimeout(() => {
    if (toast.parentElement) {
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", () => toast.remove(), { once: true })
    }
  }, 2500)
}

/**
 * Renders Markdown setting description with dynamic `${configDir}` replacement.
 * 使用 Markdown 渲染设置项描述，并动态替换 `${configDir}` 占位符。
 * @param app Obsidian app instance / Obsidian 应用实例
 * @param component Parent Obsidian component managing the markdown lifecycle / 管理 Markdown 渲染生命周期的父组件
 * @param el Setting item root element containing `.setting-item-description` / 包含 `.setting-item-description` 的设置项元素
 * @param desc Markdown description template / Markdown 描述文本模板
 * @example
 * ```ts
 * renderDescWithBreaks(app, component, settingEl, "Config path: `${configDir}/plugins`");
 * ```
 */
export function renderDescWithBreaks(app: App, component: Component, el: HTMLElement, desc: string): void {
  const descEl = el.querySelector(".setting-item-description") as HTMLElement
  if (descEl) {
    descEl.empty()
    descEl.addClass("fns-setting-desc-markdown")
    // Dynamically replace config directory placeholder
    // 动态替换配置目录占位符
    const finalDesc = desc.replace(/\$\{configDir\}/g, app.vault.configDir);
    void MarkdownRenderer.render(app, finalDesc, descEl, "", component)
  }
}

/**
 * Adds a rule list setting entry (inline expandable editor on mobile, modal on desktop).
 * 添加规则列表设置项（移动端内联展开编辑器，桌面端弹出模态框）。
 * @param app Obsidian app instance / Obsidian 应用实例
 * @param component Parent Obsidian component / 父级 Obsidian 组件
 * @param set Container element for the setting entry / 设置项容器元素
 * @param name Setting display name / 设置项显示名称
 * @param desc Markdown setting description / Markdown 设置项描述
 * @param getRules Getter returning current sync rules / 获取当前同步规则列表的函数
 * @param onSave Callback persisting updated sync rules / 保存更新后同步规则列表的回调
 * @param showCaseSensitive Whether to display the case-sensitivity toggle / 是否显示区分大小写开关
 * @param addButtonText Optional custom text for the add button / 可选的新增按钮文案
 * @param inputPlaceholder Optional placeholder for the rule input field / 可选的规则输入框占位符
 * @param editButtonText Optional custom text for the edit button / 可选的编辑按钮文案
 * @param usePathSuggest Whether to enable vault path auto-completion / 是否启用库内路径自动补全
 * @param pathSuggestOptions Optional filtering options for path suggestions / 可选的路径补全过滤配置
 * @example
 * ```ts
 * renderRuleSetting(
 *   app,
 *   component,
 *   containerEl,
 *   "Exclude folders",
 *   "Skip matching folders during sync.",
 *   () => rules,
 *   async (next) => saveRules(next),
 * );
 * ```
 */
export function renderRuleSetting(
  app: App,
  component: Component,
  set: HTMLElement,
  name: string,
  desc: string,
  getRules: () => SyncRule[],
  onSave: (rules: SyncRule[]) => void | Promise<void>,
  showCaseSensitive: boolean = true,
  addButtonText?: string,
  inputPlaceholder?: string,
  editButtonText?: string,
  usePathSuggest: boolean = false,
  pathSuggestOptions: PathSuggestOptions = {}
): void {
  const setting = new Setting(set).setName(name).setClass("fns-setting-item-vertical")
  renderDescWithBreaks(app, component, set.lastElementChild as HTMLElement, desc)

  const inlineContainer = setting.settingEl.createDiv("fns-rule-editor-inline")
  inlineContainer.hide()

  const defaultEditBtnText = editButtonText || $("ui.button.edit_rule")

  setting.addButton((btn) => {
    btn.setButtonText(defaultEditBtnText).onClick(() => {
      if (Platform.isMobile) {
        if (inlineContainer.isShown()) {
          inlineContainer.hide()
          btn.setButtonText(defaultEditBtnText)
          inlineContainer.empty()
        } else {
          inlineContainer.show()
          btn.setButtonText($("ui.button.collapse") || "收起")
          const editor = new RuleEditor(inlineContainer, app, name, "", getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions)
          editor.load()
          editor.render()
        }
      } else {
        new RuleEditorModal(app, name, desc, getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions).open()
      }
    })
  })
}

/**
 * Builds sanitized diagnostic JSON for clipboard copy / GitHub issue reports.
 * 构建已脱敏的调试信息 JSON，用于剪贴板复制与 GitHub Issue 反馈。
 * @param app Obsidian app instance / Obsidian 应用实例
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns Pretty-printed, sanitized diagnostic JSON string / 格式化且脱敏后的诊断 JSON 字符串
 * @example
 * ```ts
 * const diagnosticJson = buildDebugInfo(app, plugin);
 * await navigator.clipboard.writeText(diagnosticJson);
 * ```
 */
export function buildDebugInfo(app: App, plugin: FastSync): string {
  // Mask a single URL: keep protocol and port, replace host middle with ***
  // 单个 URL 的脱敏：保留协议与端口，host 仅保留首尾字符
  const maskValue = (val: string) => {
    if (!val) return ""
    const parts = val.split("://")
    const protocol = parts.length > 1 ? parts[0] + "://" : ""
    const address = parts.length > 1 ? parts[1] : parts[0]

    const lastColonIndex = address.lastIndexOf(":")
    let port = ""
    let host = address
    if (lastColonIndex !== -1 && !address.includes("/", lastColonIndex)) {
      host = address.slice(0, lastColonIndex)
      port = address.slice(lastColonIndex)
    }

    let maskedHost = host
    if (host.length > 4) {
      maskedHost = host[0] + "***" + host.slice(-1)
    } else if (host.length > 0) {
      maskedHost = host[0] + "***"
    }

    return protocol + maskedHost + port
  }

  // Mask multi-line URL fields line-by-line, leaving non-URL lines untouched
  // 多行 URL 字段逐行脱敏，保留非 URL 行原样
  const maskMultiline = (val: string) => {
    if (!val.includes("\n")) return maskValue(val)
    return val
      .split("\n")
      .map((line) => (line.includes("://") ? maskValue(line) : line))
      .join("\n")
  }

  // Defense-in-depth: recursively sanitize the debug object beyond explicit masking.
  // - String fields whose keys match SECRET_KEY_RE are replaced with ***HIDDEN***.
  // - String fields whose keys match URL_KEY_RE and contain "://" are masked with maskMultiline.
  // Ensures newly added or legacy PluginSettings fields are automatically scrubbed.
  // 兜底敏感扫描：在显式脱敏之外，递归扫描整个 debug 对象
  // - 键名命中 SECRET_KEY_RE 的字符串字段：整体替换为 ***HIDDEN***
  // - 键名命中 URL_KEY_RE 且值含 "://" 的字符串字段：用 maskMultiline 脱敏
  // 目的：当 PluginSettings 新增字段、或老版本残留字段出现时，即使忘记在显式列表里添加脱敏，也能自动覆盖。
  const SECRET_KEY_RE = /token|secret|password|passphrase|credential|apikey/i
  const URL_KEY_RE = /api|url|endpoint|gateway|host|origin/i
  const sanitize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sanitize)
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (typeof v === "string" && v.length > 0) {
          if (SECRET_KEY_RE.test(k)) {
            out[k] = "***HIDDEN***"
          } else if (URL_KEY_RE.test(k) && v.includes("://")) {
            out[k] = maskMultiline(v)
          } else {
            out[k] = v
          }
        } else {
          out[k] = sanitize(v)
        }
      }
      return out
    }
    return node
  }

  const safeProcess = (typeof process !== "undefined" ? process : undefined) as unknown as {
    platform?: string;
    arch?: string;
    versions?: {
      node?: string;
      electron?: string;
      chrome?: string;
      v8?: string;
    };
  } | undefined;

  // Primary defense line: explicit masking of sensitive debug fields
  // 调试信息：显式脱敏作为主防线
  const debugInfo = {
    settings: {
      ...plugin.settings,
      api: maskValue(plugin.settings.api),
      apiToken: plugin.settings.apiToken ? "***HIDDEN***" : "",
      // Vault name is hidden, consistent with diagnostic logs
      // 库名与诊断日志口径一致，不随 Debug 信息带出
      vault: plugin.settings.vault ? "[vault]" : "",
    },
    runtimeInfo: {
      runApi: maskValue(plugin.runApi),
      runWsApi: maskValue(plugin.runWsApi),
      isInitSync: plugin.localStorageManager.getMetadata("isInitSync"),
      lastNoteSyncTime: plugin.localStorageManager.getMetadata("lastNoteSyncTime"),
      lastFileSyncTime: plugin.localStorageManager.getMetadata("lastFileSyncTime"),
      lastConfigSyncTime: plugin.localStorageManager.getMetadata("lastConfigSyncTime"),
      clientName: plugin.localStorageManager.getMetadata("clientName"),

      serverConnectionStatus: plugin.websocket.isConnected() ? "connected" : "disconnected",
      ...(plugin.websocket.isConnected()
        ? {
          serverVersion: plugin.localStorageManager.getMetadata("serverVersion"),
        }
        : {
          serverLastConnectVersion: plugin.localStorageManager.getMetadata("serverVersion"),
        }),

      serverVersionIsNew: plugin.versionManager.isServerNew(),
      pluginVersionIsNew: plugin.versionManager.isPluginNew(),
    },
    systemInfo: {
      isDesktop: Platform.isDesktopApp,
      isMobile: Platform.isMobile,
      isTablet: Platform.isTablet,
      platform: safeProcess?.platform ?? "unknown",
      arch: safeProcess?.arch ?? "unknown",
      userAgent: "Obsidian/" + ((app as unknown as { version: string }).version || "unknown"),
      versions: safeProcess?.versions
        ? {
            node: safeProcess.versions.node,
            electron: safeProcess.versions.electron,
            chrome: safeProcess.versions.chrome,
            v8: safeProcess.versions.v8,
          }
        : {},
      capacitor: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor
        ? {
          platform: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor.getPlatform(),
          isNative: (window as unknown as { Capacitor: { getPlatform(): string; isNative: boolean } }).Capacitor.isNative,
        }
        : "not found",
      obsidianVersion: (app as unknown as { version: string }).version || "unknown",
    },
    pluginVersion: plugin.manifest.version,
  }
  // Secondary defense line: run sanitize scan to avoid leaking any missed sensitive info
  // sanitize 兜底敏感扫描作为次防线，避免遗漏任何敏感信息
  return JSON.stringify(sanitize(debugInfo), null, 4)
}
