import { App, AbstractInputSuggest, TFolder, setIcon } from "obsidian";
import { dumpError } from "../lib/utils/helpers";


export interface PathSuggestOptions {
  onlyFolders?: boolean;
  onlyHidden?: boolean;
  excludeConfigDir?: boolean;
}

export class PathSuggest extends AbstractInputSuggest<string> {
  private onSelectCb: (value: string) => void;
  private inputEl: HTMLInputElement | HTMLTextAreaElement;
  private options: PathSuggestOptions;
  private cachedScannedPaths: string[] | null = null;
  private cacheTimestamp = 0;
  private readonly cacheTtlMs = 5000;

  constructor(app: App, inputEl: HTMLInputElement | HTMLTextAreaElement, onSelectCb: (value: string) => void, options: PathSuggestOptions = {}) {
    super(app, inputEl as HTMLInputElement);
    this.inputEl = inputEl;
    this.onSelectCb = onSelectCb;
    this.options = options;
  }

  private getSuggestEl(): HTMLElement | undefined {
    return (this as unknown as { suggestEl?: HTMLElement }).suggestEl;
  }

  private isExcludedConfigPath(rawPath: string, normalizedConfigDir: string): boolean {
    if (!this.options.excludeConfigDir) return false;
    const normalizedPath = rawPath.replace(/\/$/, "");
    return normalizedPath === normalizedConfigDir || normalizedPath.startsWith(normalizedConfigDir + "/");
  }

  async getSuggestions(_query: string): Promise<string[]> {
    // 注入关闭按钮 (主要针对移动端没有 Esc 键的情况)
    const suggestEl = this.getSuggestEl();
    if (suggestEl && !suggestEl.querySelector(".fns-suggest-close")) {
      const closeBtn = suggestEl.createDiv("fns-suggest-close");
      setIcon(closeBtn, "x");
      closeBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      };
    }

    // 强制使用完整的输入值作为查询条件，解决 textarea 模式下 query 提取不准的问题
    const actualQuery = this.inputEl.value;
    const lowerQuery = actualQuery.toLowerCase();
    const suggestions: Set<string> = new Set();

    // 1. 获取常规已加载文件
    const loadedFiles = this.app.vault.getAllLoadedFiles();
    const normalizedConfigDir = this.app.vault.configDir.replace(/\/$/, "");

    for (const file of loadedFiles) {
      if (file.path === "/" || file.path === "") continue;

      // 过滤逻辑
      if (this.options.onlyFolders && !(file instanceof TFolder)) continue;

      let displayPath = file.path;
      const folderName = file.name;

      if (this.options.onlyHidden && !folderName.startsWith(".")) continue;
      if (this.isExcludedConfigPath(displayPath, normalizedConfigDir)) continue;

      if (file instanceof TFolder && !displayPath.endsWith("/")) {
        displayPath += "/";
      }

      if (displayPath.toLowerCase().startsWith(lowerQuery)) {
        suggestions.add(displayPath);
      }
    }

    // 2. 扫描隐藏文件及目录 (使用 5s 内存缓存，避免每次按键递归扫盘)
    try {
      const scannedPaths = await this.getScannedPaths(normalizedConfigDir);
      for (const candidate of scannedPaths) {
        if (candidate.toLowerCase().startsWith(lowerQuery)) {
          suggestions.add(candidate);
          if (suggestions.size >= 100) break;
        }
      }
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

  private async getScannedPaths(normalizedConfigDir: string): Promise<string[]> {
    const now = Date.now();
    if (this.cachedScannedPaths !== null && now - this.cacheTimestamp < this.cacheTtlMs) {
      return this.cachedScannedPaths;
    }

    const collected: Set<string> = new Set();
    await this.scanDirectory("", normalizedConfigDir, collected, 0);
    this.cachedScannedPaths = Array.from(collected);
    this.cacheTimestamp = Date.now();
    return this.cachedScannedPaths;
  }

  private async scanDirectory(path: string, normalizedConfigDir: string, collected: Set<string>, depth: number = 0) {
    if (depth > 5 || collected.size >= 500) return;

    const result = await this.app.vault.adapter.list(path);

    // 处理文件
    if (!this.options.onlyFolders) {
      for (const filePath of result.files) {
        const fileName = filePath.split("/").pop() || "";
        if (this.options.onlyHidden && !fileName.startsWith(".")) continue;
        if (this.isExcludedConfigPath(filePath, normalizedConfigDir)) continue;

        collected.add(filePath);
        if (collected.size >= 500) return;
      }
    }

    // 处理并递归目录
    for (const dirPath of result.folders) {
      if (this.isExcludedConfigPath(dirPath, normalizedConfigDir)) continue;

      const folderName = dirPath.split("/").pop() || "";
      let displayPath = dirPath;
      if (!displayPath.endsWith("/")) {
        displayPath += "/";
      }

      if (!this.options.onlyHidden || folderName.startsWith(".")) {
        collected.add(displayPath);
      }
      if (collected.size >= 500) return;

      if (folderName.startsWith(".") || depth < 2) {
        await this.scanDirectory(dirPath, normalizedConfigDir, collected, depth + 1);
      }
    }
  }

  renderSuggestion(value: string, el: HTMLElement): void {
    el.addClass("fns-suggest-item");
    const isFolder = value.endsWith("/");
    const icon = isFolder ? "folder" : "file-text";

    const iconEl = el.createDiv("fns-suggest-icon");
    setIcon(iconEl, icon);

    el.createSpan({ text: value, cls: "fns-suggest-text" });
  }

  selectSuggestion(value: string): void {
    this.inputEl.value = value;
    this.onSelectCb(value);
    this.close();
  }

  public onKeyDown(event: KeyboardEvent) {
    // 允许 Esc 键关闭菜单
    if (event.key === "Escape") {
      this.close();
      return;
    }

    const parentProto = Object.getPrototypeOf(PathSuggest.prototype) as { onKeyDown?: (e: KeyboardEvent) => void } | null;
    if (parentProto && typeof parentProto.onKeyDown === "function") {
      parentProto.onKeyDown.call(this, event);
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      window.setTimeout(() => {
        const container = this.getSuggestEl() ?? activeDocument;
        const activeItem = container.querySelector(".suggestion-item.is-selected");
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
