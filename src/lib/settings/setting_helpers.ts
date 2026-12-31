import { App, Component, MarkdownRenderer, Platform, Setting, type SettingDefinitionRender, type SettingGroup } from "obsidian";
import type { Root } from "react-dom/client";
import { enableToastSwipe, type SyncRule } from "../utils/helpers";
import { RuleEditorModal } from "../../views/rule-editor-modal";
import type { PathSuggestOptions } from "../../views/path-suggest";
import { RuleEditor } from "../../views/rule-editor";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import type { TabId } from "./setting_schema";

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
  /**
   * Re-evaluates conditional visibility/disabled states without full tab rebuild when supported.
   * 在支持声明式 API 的版本中原地刷新条件显隐与禁用状态，旧版回退到 refresh()。
   */
  refreshState: () => void;
  resetLastViewMode: () => void;
  setDescWithBreaks: (el: HTMLElement, desc: string) => void;
  /**
   * Registers a row cleanup callback for legacy imperative rendering.
   * 为旧版命令式渲染注册行级资源清理回调。
   */
  registerCleanup?: (cleanup: () => void) => void;
  /**
   * Binds a rendered setting row to its declarative tab group for tab visibility and search jump auto-switching.
   * 将已渲染的设置行绑定到所属声明式选项卡分组，用于标签显隐同步与全局搜索跳转自动切 Tab。
   */
  bindDeclarativeRow?: (tabId: TabId, setting: Setting, group?: SettingGroup) => (() => void) | void;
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
 * Options for building a declarative SettingDefinitionRender item shared by both Obsidian 1.13+ and legacy display().
 * 用于构建同时兼容 Obsidian 1.13+ 声明式 API 与旧版 display() 的设置项配置。
 */
export interface RenderedSettingDefOptions {
  /**
   * Stable unique identifier among sibling settings.
   * 同级设置项中的稳定唯一标识。
   */
  id: string;
  /**
   * Localized display name used for rendering and global search indexing.
   * 用于渲染和全局搜索索引的本地化名称。
   */
  name: string;
  /**
   * Raw Markdown/HTML description rendered into `.setting-item-description` and sanitized for search.
   * 原始 Markdown/HTML 描述文本，渲染时使用 MarkdownRenderer，索引时自动清洗为纯文本。
   */
  rawDesc?: string;
  /**
   * Explicit plain-text description for search indexing (overrides sanitized `rawDesc`).
   * 显式指定的纯文本搜索描述（设置后优先于 `rawDesc` 的清洗结果）。
   */
  searchDesc?: string;
  /**
   * Whether to render `rawDesc` via MarkdownRenderer (defaults to true when `rawDesc` is provided).
   * 是否使用 MarkdownRenderer 渲染 `rawDesc`（提供 `rawDesc` 时默认为 true）。
   */
  useMarkdownDesc?: boolean;
  /**
   * Controls row visibility and search visibility.
   * 控制设置项的渲染显隐与搜索可见性。
   */
  visible?: boolean | (() => boolean);
  /**
   * Controls whether the item is indexed by global settings search (defaults to true).
   * 控制该项是否被全局设置搜索索引（默认为 true）。
   */
  searchable?: boolean | (() => boolean);
  /**
   * When true, styles the row as a full-width custom container and hides default info/control slots.
   * 为 true 时将整行作为自定义全宽容器渲染，并隐藏默认的 info/control 占位区域。
   */
  customBlock?: boolean;
  /**
   * Imperatively attaches controls or custom UI onto the provided Setting instance.
   * Optionally returns a cleanup callback executed when the row is torn down.
   * 在传入的 Setting 实例上挂载控件或自定义界面；可返回行销毁时执行的清理回调。
   */
  configure: (setting: Setting, rowCtx: SettingTabRenderContext, group?: SettingGroup) => void | (() => void);
}

/**
 * Converts a Markdown/HTML setting description into clean plain text for Obsidian global settings search indexing.
 * 将包含 Markdown/HTML 的设置描述清洗为纯文本，供 Obsidian 全局设置搜索索引。
 * @param rawDesc Raw localized description string / 原始本地化描述字符串
 * @param configDir Active Obsidian vault config directory (e.g. ".obsidian") / 当前库配置目录（如 ".obsidian"）
 * @returns Clean single-line plain text suitable for search indexing / 适用于搜索索引的干净纯文本
 */
export function toPlainSearchDesc(rawDesc: string, configDir: string = ""): string {
  if (!rawDesc) return "";
  const resolved = configDir ? rawDesc.replace(/\$\{configDir\}/g, configDir) : rawDesc;
  return resolved
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    // Remove Markdown table divider rows such as `| --- | --- |`.
    // 移除 Markdown 表格分隔行（如 `| --- | --- |`）。
    .replace(/^\s*\|[\s:|-]+\|\s*$/gm, " ")
    .replace(/\|/g, " ")
    // Strip common inline Markdown syntax while preserving inner text.
    // 剥离常见行内 Markdown 标记同时保留正文。
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const customBlockDefs = new WeakSet<SettingDefinitionRender>();

/**
 * Checks whether a declarative setting definition renders as a full-width custom block.
 * 检查指定声明式设置项是否为自定义全宽容器块（不套外层卡片样式）。
 */
export function isCustomBlockDef(def: SettingDefinitionRender): boolean {
  return customBlockDefs.has(def);
}

/**
 * Creates a SettingDefinitionRender item with row-scoped Component lifecycle and search-jump tab binding.
 * 创建具备行级 Component 生命周期管理与搜索跳转自动切 Tab 绑定的声明式设置项。
 * @param ctx Shared settings tab render context / 共享的设置面板渲染上下文
 * @param tabId Owning tab identifier / 所属选项卡标识
 * @param options Declarative setting item options / 声明式设置项配置
 * @returns Obsidian SettingDefinitionRender object / Obsidian 声明式渲染设置项对象
 */
export function createSettingDef(
  ctx: SettingTabRenderContext,
  tabId: TabId,
  options: RenderedSettingDefOptions,
): SettingDefinitionRender {
  const configDir = ctx.app?.vault?.configDir || "";
  const resolvedSearchDesc =
    options.searchDesc !== undefined
      ? options.searchDesc
      : options.rawDesc !== undefined
        ? toPlainSearchDesc(options.rawDesc, configDir)
        : undefined;

  const def: SettingDefinitionRender = {
    id: options.id,
    name: options.name,
    ...(resolvedSearchDesc !== undefined ? { desc: resolvedSearchDesc } : {}),
    ...(options.visible !== undefined ? { visible: options.visible } : {}),
    ...(options.searchable !== undefined ? { searchable: options.searchable } : {}),
    render: (setting: Setting, group: SettingGroup) => {
      const cleanups: Array<() => void> = [];

      // Bind row to its declarative tab group (visibility sync & search-jump scrollIntoView hook).
      // 将当前行绑定到所属声明式选项卡分组（同步显隐与搜索跳转自动切 Tab 钩子）。
      const unbindRow = ctx.bindDeclarativeRow?.(tabId, setting, group);
      if (typeof unbindRow === "function") {
        cleanups.push(unbindRow);
      }

      // Create an isolated Component per row so MarkdownRenderer and child editors clean up reliably
      // even when Obsidian 1.13+ skips legacy display().
      // 为每行创建独立的 Component，确保在 Obsidian 1.13+ 跳过旧版 display() 时也能正确加载与卸载。
      const rowComponent = new Component();
      rowComponent.load();
      cleanups.push(() => rowComponent.unload());

      const rowCtx: SettingTabRenderContext = {
        ...ctx,
        component: rowComponent,
        setDescWithBreaks: (el, desc) => renderDescWithBreaks(ctx.app, rowComponent, el, desc),
      };

      if (options.customBlock) {
        setting.settingEl.addClass("fns-setting-custom-block");
        setting.infoEl.addClass("fns-hidden");
        setting.controlEl.addClass("fns-hidden");
      } else if (options.rawDesc !== undefined && options.useMarkdownDesc !== false) {
        renderDescWithBreaks(ctx.app, rowComponent, setting.settingEl, options.rawDesc);
      }

      const customCleanup = options.configure(setting, rowCtx, group);
      if (typeof customCleanup === "function") {
        cleanups.push(customCleanup);
      }

      return () => {
        for (let i = cleanups.length - 1; i >= 0; i--) {
          try {
            cleanups[i]();
          } catch {
            // Ignore cleanup errors for already-detached elements.
            // 忽略已分离元素的清理异常。
          }
        }
      };
    },
  };

  if (options.customBlock) {
    customBlockDefs.add(def);
  }

  return def;
}

/**
 * Renders declarative SettingDefinitionRender items into an imperative container for Obsidian < 1.13.0 fallback.
 * 将声明式 SettingDefinitionRender 列表渲染到命令式容器中，作为 Obsidian < 1.13.0 的兼容回退。
 * @param defs Declarative setting definitions for a tab / 某选项卡的声明式设置项列表
 * @param ctx Shared settings tab render context / 共享的设置面板渲染上下文
 * @param containerEl Target container element / 目标容器元素
 */
export function renderDefinitionsLegacy(
  defs: SettingDefinitionRender[],
  ctx: SettingTabRenderContext,
  containerEl: HTMLElement,
): void {
  for (const def of defs) {
    const isVisible = typeof def.visible === "function" ? def.visible() : def.visible !== false;
    if (!isVisible) continue;

    const setting = new Setting(containerEl).setName(def.name);
    if (typeof def.desc === "string" && def.desc) {
      setting.setDesc(def.desc);
    }
    const cleanup = def.render(setting, undefined as unknown as SettingGroup);
    if (typeof cleanup === "function") {
      ctx.registerCleanup?.(cleanup);
    }
  }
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
  const timeout = window.setTimeout(() => {
    if (toast.parentElement) {
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", () => toast.remove(), { once: true })
    }
  }, 2500)
  const dismiss = () => {
    window.clearTimeout(timeout)
    toast.remove()
  }
  enableToastSwipe(toast, dismiss)
  toast.addEventListener("click", (event) => {
    event.stopPropagation()
    dismiss()
  })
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
 * Attaches a rule list editor button (inline expandable on mobile, modal on desktop) onto an existing Setting row.
 * 在已有的 Setting 行上挂载规则列表编辑按钮（移动端内联展开，桌面端弹出模态框），并返回清理函数。
 */
export function attachRuleSetting(
  app: App,
  setting: Setting,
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
): () => void {
  setting.setClass("fns-setting-item-vertical")

  const inlineContainer = setting.settingEl.createDiv("fns-rule-editor-inline")
  inlineContainer.hide()

  const defaultEditBtnText = editButtonText || $("ui.button.edit_rule")
  let activeEditor: RuleEditor | null = null

  setting.addButton((btn) => {
    btn.setButtonText(defaultEditBtnText).onClick(() => {
      if (Platform.isMobile) {
        if (inlineContainer.isShown()) {
          inlineContainer.hide()
          btn.setButtonText(defaultEditBtnText)
          activeEditor?.unload()
          activeEditor = null
          inlineContainer.empty()
        } else {
          inlineContainer.show()
          btn.setButtonText($("ui.button.collapse") || "收起")
          activeEditor = new RuleEditor(
            inlineContainer,
            app,
            name,
            "",
            getRules(),
            onSave,
            showCaseSensitive,
            addButtonText,
            inputPlaceholder,
            usePathSuggest,
            pathSuggestOptions
          )
          activeEditor.load()
          activeEditor.render()
        }
      } else {
        new RuleEditorModal(app, name, desc, getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions).open()
      }
    })
  })

  return () => {
    activeEditor?.unload()
    activeEditor = null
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
  const setting = new Setting(set).setName(name)
  renderDescWithBreaks(app, component, setting.settingEl, desc)
  attachRuleSetting(
    app,
    setting,
    name,
    desc,
    getRules,
    onSave,
    showCaseSensitive,
    addButtonText,
    inputPlaceholder,
    editButtonText,
    usePathSuggest,
    pathSuggestOptions
  )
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
