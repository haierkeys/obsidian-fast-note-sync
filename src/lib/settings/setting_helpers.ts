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
 * 预览 toast 位置，文案固定为 "Toast"
 * Preview toast position with fixed text "Toast"
 */
export function showTestToast(top: number): void {
  const existing = activeDocument.querySelector(".fns-preview-toast")
  if (existing) existing.remove()
  const toast = activeDocument.body.createDiv()
  // 复用 .fns-mobile-toast 的样式，仅覆盖 top / Reuse .fns-mobile-toast styles, override top only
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
 */
export function renderDescWithBreaks(app: App, component: Component, el: HTMLElement, desc: string): void {
  const descEl = el.querySelector(".setting-item-description") as HTMLElement
  if (descEl) {
    descEl.empty()
    descEl.addClass("fns-setting-desc-markdown")
    // 动态替换配置目录占位符 / Dynamically replace config directory placeholder
    const finalDesc = desc.replace(/\$\{configDir\}/g, app.vault.configDir);
    void MarkdownRenderer.render(app, finalDesc, descEl, "", component)
  }
}

/**
 * Adds a rule list setting entry (inline expandable editor on mobile, modal on desktop).
 * 添加规则列表设置项（移动端内联展开编辑器，桌面端弹出模态框）。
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
 */
export function buildDebugInfo(app: App, plugin: FastSync): string {
  // 单个 URL 的脱敏：保留协议与端口，host 仅保留首尾字符
  // Mask a single URL: keep protocol and port, replace host middle with ***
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

  // 多行 URL 字段逐行脱敏，保留非 URL 行原样
  // Mask multi-line URL fields line-by-line, leaving non-URL lines untouched
  const maskMultiline = (val: string) => {
    if (!val.includes("\n")) return maskValue(val)
    return val
      .split("\n")
      .map((line) => (line.includes("://") ? maskValue(line) : line))
      .join("\n")
  }

  // 兜底敏感扫描：在显式脱敏之外，递归扫描整个 debug 对象
  // - 键名命中 SECRET_KEY_RE 的字符串字段：整体替换为 ***HIDDEN***
  // - 键名命中 URL_KEY_RE 且值含 "://" 的字符串字段：用 maskValue 脱敏
  // 目的：当 PluginSettings 新增字段、或老版本残留字段出现时，即使忘记在显式列表里添加脱敏，也能自动覆盖。
  // Defense-in-depth: recursive sanitize as a safety net beyond explicit masking.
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

  // debug信息，显式脱敏作为主防线
  // debugInfo, Explicit masking is the primary line
  const debugInfo = {
    settings: {
      ...plugin.settings,
      api: maskValue(plugin.settings.api),
      apiToken: plugin.settings.apiToken ? "***HIDDEN***" : "",
      // 库名与诊断日志口径一致，不随 Debug 信息带出 / Vault name is hidden, same as the diagnostic log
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
  // sanitize 兜底敏感扫描作为次防线，避免遗漏任何敏感信息
  // sanitize as a secondary line to catch any missed sensitive info
  return JSON.stringify(sanitize(debugInfo), null, 4)
}
