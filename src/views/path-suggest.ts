import { App, AbstractInputSuggest, TFolder, setIcon } from "obsidian";
import { dumpError } from "../lib/utils/helpers";


export interface PathSuggestOptions {
  onlyFolders?: boolean;
  onlyHidden?: boolean;
  excludeConfigDir?: boolean;
}

/**
 * Input suggester for vault paths, including hidden files and folders.
 * 仓库路径输入补全器，支持隐藏文件和文件夹。
 */
export class PathSuggest extends AbstractInputSuggest<string> {
  private onSelectCb: (value: string) => void;
  private inputEl: HTMLInputElement | HTMLTextAreaElement;
  // @ts-ignore
  public suggestEl: HTMLElement;
  private options: PathSuggestOptions;

  /**
   * Create a path suggester bound to an input element.
   * 创建绑定到输入元素的路径补全器。
   * @param app Obsidian app instance / Obsidian 应用实例
   * @param inputEl Target input or textarea element / 目标输入框或文本域元素
   * @param onSelectCb Callback invoked when a path is selected / 选择路径时调用的回调
   * @param options Suggestion filter options / 补全过滤选项
   */
  constructor(app: App, inputEl: HTMLInputElement | HTMLTextAreaElement, onSelectCb: (value: string) => void, options: PathSuggestOptions = {}) {
    super(app, inputEl as HTMLInputElement);
    this.inputEl = inputEl;
    this.onSelectCb = onSelectCb;
    this.options = options;
  }

  /**
   * Collect matching path suggestions for the current input.
   * 收集与当前输入匹配的路径建议。
   * @param query Query text provided by Obsidian / Obsidian 提供的查询文本
   * @returns Sorted list of matching paths / 排序后的匹配路径列表
   */
  async getSuggestions(query: string): Promise<string[]> {
    // Inject close button (mainly for mobile devices without an Esc key)
    // 注入关闭按钮 (主要针对移动端没有 Esc 键的情况)
    if (this.suggestEl && !this.suggestEl.querySelector(".fns-suggest-close")) {
      const closeBtn = this.suggestEl.createDiv("fns-suggest-close");
      setIcon(closeBtn, "x");
      closeBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      };
    }

    // Force the full input value as the query to fix inaccurate query extraction in textarea mode
    // 强制使用完整的输入值作为查询条件，解决 textarea 模式下 query 提取不准的问题
    const actualQuery = this.inputEl.value;
    const lowerQuery = actualQuery.toLowerCase();
    const suggestions: Set<string> = new Set();

    // 1. Get regular loaded files
    // 1. 获取常规已加载文件
    const loadedFiles = this.app.vault.getAllLoadedFiles();
    const configDir = this.app.vault.configDir;

    for (const file of loadedFiles) {
      if (file.path === "/" || file.path === "") continue;

      // Filtering logic
      // 过滤逻辑
      if (this.options.onlyFolders && !(file instanceof TFolder)) continue;

      let displayPath = file.path;
      const folderName = file.name;
      const normalizedPath = displayPath.replace(/\/$/, "");
      const normalizedConfigDir = configDir.replace(/\/$/, "");

      if (this.options.onlyHidden && !folderName.startsWith(".")) continue;
      if (this.options.excludeConfigDir && (normalizedPath === normalizedConfigDir || normalizedPath.startsWith(normalizedConfigDir + "/"))) continue;

      if (file instanceof TFolder && !displayPath.endsWith("/")) {
        displayPath += "/";
      }

      if (displayPath.toLowerCase().startsWith(lowerQuery)) {
        suggestions.add(displayPath);
      }
    }

    // 2. Scan hidden files (starting with .)
    // 2. 扫描隐藏文件 (以 . 开头的)
    try {
      await this.scanDirectory("", lowerQuery, suggestions);
    } catch (e) {
      dumpError("FNS: PathSuggest scan error", e);
    }

    return Array.from(suggestions)
      .sort((a, b) => {
        const aStart = a.toLowerCase().startsWith(lowerQuery);
        const bStart = b.toLowerCase().startsWith(lowerQuery);
        if (aStart && !bStart) return -1;
        if (!aStart && bStart) return 1;
        return a.length - b.length;
      })
      .slice(0, 50);
  }

  /**
   * Recursively scan a directory via the adapter and add matching paths.
   * 通过适配器递归扫描目录并添加匹配路径。
   * @param path Directory path to scan / 要扫描的目录路径
   * @param query Lower-cased query text / 小写的查询文本
   * @param suggestions Set collecting matched paths / 收集匹配路径的集合
   * @param depth Current recursion depth / 当前递归深度
   */
  private async scanDirectory(path: string, query: string, suggestions: Set<string>, depth: number = 0) {
    if (depth > 5) return;

    const result = await this.app.vault.adapter.list(path);
    const configDir = this.app.vault.configDir;

    // Process files
    // 处理文件
    if (!this.options.onlyFolders) {
      for (const filePath of result.files) {
        const fileName = filePath.split("/").pop() || "";
        if (this.options.onlyHidden && !fileName.startsWith(".")) continue;
        if (this.options.excludeConfigDir && filePath === configDir) continue;

        if (filePath.toLowerCase().startsWith(query)) {
          suggestions.add(filePath);
        }
        if (suggestions.size >= 100) return;
      }
    }

    // Process and recurse into directories
    // 处理并递归目录
    for (const dirPath of result.folders) {
      const folderName = dirPath.split("/").pop() || "";

      let displayPath = dirPath;
      if (!displayPath.endsWith("/")) {
        displayPath += "/";
      }

      let shouldAdd = true;
      const normalizedDirPath = dirPath.replace(/\/$/, "");
      const normalizedConfigDir = configDir.replace(/\/$/, "");

      if (this.options.onlyHidden && !folderName.startsWith(".")) shouldAdd = false;
      if (this.options.excludeConfigDir && (normalizedDirPath === normalizedConfigDir || normalizedDirPath.startsWith(normalizedConfigDir + "/"))) shouldAdd = false;

      if (shouldAdd && displayPath.toLowerCase().startsWith(query)) {
        suggestions.add(displayPath);
      }
      if (suggestions.size >= 100) return;

      if (folderName.startsWith(".") || dirPath.toLowerCase().includes(query) || depth < 2) {
          await this.scanDirectory(dirPath, query, suggestions, depth + 1);
      }
    }
  }

  /**
   * Render a single suggestion item with an icon.
   * 渲染带图标的单个建议项。
   * @param value Suggested path / 建议的路径
   * @param el Container element of the item / 建议项容器元素
   */
  renderSuggestion(value: string, el: HTMLElement): void {
    el.addClass("fns-suggest-item");
    const isFolder = value.endsWith("/");
    const icon = isFolder ? "folder" : "file-text";

    const iconEl = el.createDiv("fns-suggest-icon");
    setIcon(iconEl, icon);

    el.createSpan({ text: value, cls: "fns-suggest-text" });
  }

  /**
   * Apply the selected path to the input and close the menu.
   * 将选中的路径写入输入框并关闭菜单。
   * @param value Selected path / 选中的路径
   */
  selectSuggestion(value: string): void {
    this.inputEl.value = value;
    this.onSelectCb(value);
    this.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    this.inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    this.inputEl.focus();
    window.setTimeout(() => {
      this.close();
    }, 50);
  }

  /**
   * Handle keyboard navigation and Esc-to-close.
   * 处理键盘导航和 Esc 关闭。
   * @param event Keyboard event / 键盘事件
   */
  public onKeyDown(event: KeyboardEvent) {
    // Allow Esc key to close the menu
    // 允许 Esc 键关闭菜单
    if (event.key === "Escape") {
      this.close();
      return;
    }

    (Object.getPrototypeOf(PathSuggest.prototype) as { onKeyDown: (e: KeyboardEvent) => void }).onKeyDown.call(this, event);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      window.setTimeout(() => {
        const activeItem = activeDocument.querySelector(".suggestion-item.mod-active");
        if (activeItem) {
          const val = activeItem.textContent;
          if (val) {
            this.inputEl.value = val;
            this.onSelectCb(val);
          }
        }
      }, 50);
    }
  }
}
