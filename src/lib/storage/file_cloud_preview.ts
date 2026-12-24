import { MarkdownPostProcessorContext, parseLinktext, loadPdfJs, MarkdownView, requestUrl, setIcon, Platform } from "obsidian";
import { ViewPlugin, ViewUpdate, EditorView } from "@codemirror/view";

import { hashContent, showSyncNotice, dumpError } from "../utils/helpers";
import { CLIENT_TYPE } from "../utils/types";
import type FastSync from "../../main";


/**
 * Simple event bus mimicking pdfjsViewer.EventBus.
 * 模拟 pdfjsViewer.EventBus 的简易事件总线。
 */
class SimpleEventBus {
  private listeners: Record<string, ((data?: unknown) => void)[]> = {};

  /**
   * Register an event listener.
   * 注册事件监听器。
   * @param eventName Event name / 事件名称
   * @param listener Callback invoked when the event fires / 事件触发时调用的回调
   */
  on(eventName: string, listener: (data?: unknown) => void) {
    if (!this.listeners[eventName]) {
      this.listeners[eventName] = [];
    }
    this.listeners[eventName].push(listener);
  }

  /**
   * Unregister an event listener.
   * 注销事件监听器。
   * @param eventName Event name / 事件名称
   * @param listener Callback to remove / 要移除的回调
   */
  off(eventName: string, listener: (data?: unknown) => void) {
    if (!this.listeners[eventName]) return;
    this.listeners[eventName].forEach((l, i) => {
      if (l === listener) {
        this.listeners[eventName].splice(i, 1);
      }
    });
  }

  /**
   * Dispatch an event to all registered listeners.
   * 向所有已注册的监听器派发事件。
   * @param eventName Event name / 事件名称
   * @param data Optional event payload / 可选的事件载荷
   */
  dispatch(eventName: string, data?: unknown) {
    if (!this.listeners[eventName]) return;
    this.listeners[eventName].forEach(listener => listener(data));
  }

  /**
   * Internal alias for compatibility if needed.
   * 内部兼容方法别名。
   * @param eventName Event name / 事件名称
   * @param listener Callback invoked when the event fires / 事件触发时调用的回调
   */
  _on(eventName: string, listener: (data?: unknown) => void) {
    this.on(eventName, listener);
  }
}

/**
 * Minimal PDF.js page proxy interface used by the mobile PDF previewer.
 * 移动端 PDF 预览器使用的精简 PDF.js 页面代理接口。
 */
interface PDFPageProxy {
  getViewport(options: { scale: number }): { width: number, height: number };
  render(options: { canvasContext: CanvasRenderingContext2D | null, viewport: unknown }): { promise: Promise<void> };
}

/**
 * Minimal PDF.js document proxy interface used by the mobile PDF previewer.
 * 移动端 PDF 预览器使用的精简 PDF.js 文档代理接口。
 */
interface PDFDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<PDFPageProxy>;
}

/**
 * Embed preview handler.
 * Handles previews for attachments that do not exist locally but are available in the cloud.
 * 嵌入元素预览处理器。
 * 处理本地不存在但云端存在的附件预览。
 */
export class FileCloudPreview {
  public static IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".svg", ".webp", ".wximage"];
  public static VIDEO_EXTS = [".mp4", ".webm", ".ogg", ".mov", ".avi"];
  public static AUDIO_EXTS = [".mp3", ".wav", ".ogg", ".m4a", ".flac"];
  public static PDF_EXTS = [".pdf"];

  private plugin: FastSync;

  /**
   * Create a FileCloudPreview instance and register preview processors.
   * 创建 FileCloudPreview 实例并注册预览处理器。
   * @param plugin Plugin instance / 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin;
    this.registerMarkdownPostProcessor();
    this.registerLivePreviewProcessor();
  }

  /**
   * Check whether the file extension is a restricted preview type (image, video, audio, PDF).
   * 检查是否为受限预览类型（图片、视频、音频、PDF）。
   * @param ext File extension including the leading dot / 包含前导点的文件扩展名
   * @returns True if restricted / 属于受限类型返回 true
   */
  public static isRestrictedType(ext: string): boolean {
    const e = ext.toLowerCase();
    return (
      this.IMAGE_EXTS.includes(e) ||
      this.VIDEO_EXTS.includes(e) ||
      this.AUDIO_EXTS.includes(e) ||
      this.PDF_EXTS.includes(e)
    );
  }

  /**
   * Register the Markdown post-processor for Reading mode.
   * 注册 Markdown 后处理器（阅读模式）。
   */
  private registerMarkdownPostProcessor() {
    if (!this.plugin.settings.cloudPreviewEnabled) return;
    this.plugin.registerMarkdownPostProcessor(
      async (element: HTMLElement, context: MarkdownPostProcessorContext) => {
        const embeds = element.querySelectorAll(".internal-embed");
        for (const embed of Array.from(embeds)) {
          await this.processEmbed(embed as HTMLElement, context);
        }
      },
      // Low priority so it runs after other processors.
      // 低优先级，确保在其他处理器之后运行。
      0,
    );
  }

  /**
   * Register the Live Preview processor for Editing mode.
   * 注册 Live Preview 处理器（编辑模式）。
   */
  private registerLivePreviewProcessor() {
    if (!this.plugin.settings.cloudPreviewEnabled) return;
    const handleUpdate = (view: EditorView) => this.handleLivePreviewUpdate(view);
    this.plugin.registerEditorExtension([
      ViewPlugin.fromClass(class {
        /**
         * Run initial embed processing when the editor view mounts.
         * 编辑器视图挂载时尝试执行一次初始嵌入处理。
         * @param view CodeMirror editor view / CodeMirror 编辑器视图
         */
        constructor(view: EditorView) {
          // Also run once on initial load to handle single-line notes or first open without update events.
          // 初始加载时也尝试处理一次，解决单行笔记或初次打开不触发 update 的问题。
          handleUpdate(view);
        }
        /**
         * Re-check empty attachment embeds when the document, viewport, or geometry changes.
         * 当文档、视口或几何尺寸变化时重新检查空附件嵌入元素。
         * @param update View update descriptor / 视图更新描述对象
         */
        update(update: ViewUpdate) {
          // Attempt an update whenever the document, viewport, or layout geometry changes.
          // 只要文档变化、视口变化或插件状态变化，都尝试更新。
          if (update.docChanged || update.viewportChanged || update.geometryChanged) {
            handleUpdate(update.view);
          }
        }
      })
    ]);
  }

  /**
   * Handle Live Preview updates and process missing attachment embeds.
   * 处理实时预览更新。
   * @param view CodeMirror editor view / CodeMirror 编辑器视图
   */
  private handleLivePreviewUpdate(view: EditorView) {
    if (!this.plugin.settings.cloudPreviewEnabled) return;
    // Defer with setTimeout to avoid conflicts during rapid update bursts.
    // 使用 requestAnimationFrame 或 setTimeout 避免频繁触发时的冲突。
    window.setTimeout(() => {
      const embeds = view.dom.querySelectorAll(".mod-empty-attachment");
      if (embeds.length === 0) return;

      const activeView = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
      const sourcePath = activeView?.file?.path || "";

      for (const embed of Array.from(embeds)) {
        void this.processEmbed(embed as HTMLElement, {
          sourcePath,
          frontmatter: {}
        } as MarkdownPostProcessorContext);
      }
    }, 50);
  }

  /**
   * Process a single embed element and replace it with a cloud preview if missing locally.
   * 处理单个嵌入元素。
   * @param embed Embed container element / 嵌入容器元素
   * @param context Markdown post-processor context / Markdown 后处理器上下文
   */
  private async processEmbed(
    embed: HTMLElement,
    context: MarkdownPostProcessorContext,
  ) {


    const src = embed.getAttribute("src");
    if (!src || embed.dataset.cloudProcessed === "true") return;

    const { path: filePath, subpath } = parseLinktext(src);

    // Check whether the file exists locally.
    // 检查文件是否在本地存在。
    const file = this.plugin.app.metadataCache.getFirstLinkpathDest(
      filePath,
      context.sourcePath,
    );
    if (file) return;

    // Try resolving the cloud URL.
    // 尝试获取云端 URL。
    const cloudUrl = await this.getCloudUrl(filePath, context.sourcePath, subpath);
    if (!cloudUrl) return;

    // Mark as processed to prevent infinite loops.
    // 标记已处理，防止循环。
    embed.dataset.cloudProcessed = "true";

    const ext = this.getFileExtension(filePath);
    const previewElement = await this.createPreviewElement(filePath, cloudUrl, ext, subpath);

    if (previewElement) {
      embed.empty();

      // Apply dynamic CSS classes.
      // 增加动态类名处理。
      const classNames = this.getEmbedClass(ext);
      if (classNames) {
        // Remove potentially conflicting old classes first.
        // 先移除可能冲突的旧类名。
        embed.removeClass("file-embed", "mod-empty-attachment");
        // Support multiple space-separated class names.
        // 支持多个类名，以空格分隔。
        classNames.split(" ").forEach(cls => {
          if (cls) embed.addClass(cls);
        });
      }

      // Fix double scrollbar: prevent the embed container itself from scrolling and remove bottom gap.
      // 修复双滚动条问题：确保 embed 容器本身不滚动，并消除底部空白。
      embed.addClass("fns-overflow-hidden", "fns-v-align-middle");

      embed.appendChild(previewElement);

    }
  }

  /**
   * Get the CSS class list for an embed container based on file extension.
   * 根据扩展名获取嵌入容器的类名。
   * @param ext File extension including the leading dot / 包含前导点的文件扩展名
   * @returns Space-separated CSS class names / 以空格分隔的 CSS 类名
   */
  private getEmbedClass(ext: string): string {
    if (FileCloudPreview.IMAGE_EXTS.includes(ext)) return "media-embed image-embed file-cloud-preview";
    if (FileCloudPreview.VIDEO_EXTS.includes(ext)) return "media-embed video-embed file-cloud-preview";
    if (FileCloudPreview.AUDIO_EXTS.includes(ext)) return "media-embed audio-embed file-cloud-preview";
    if (FileCloudPreview.PDF_EXTS.includes(ext)) return "pdf-embed file-cloud-preview";
    return "file-embed mod-generic file-cloud-preview";
  }

  /**
   * Create the appropriate preview element for the file type.
   * 根据文件类型创建预览元素。
   * @param filePath Target file path / 目标文件路径
   * @param cloudUrl Resolved cloud URL / 解析后的云端 URL
   * @param ext File extension including the leading dot / 包含前导点的文件扩展名
   * @param subpath Optional link subpath (e.g. time or height) / 可选的链接子路径（如时间或高度）
   * @returns Created preview element or null / 创建的预览元素或 null
   */
  private async createPreviewElement(
    filePath: string,
    cloudUrl: string,
    ext: string,
    subpath?: string,
  ): Promise<HTMLElement | null> {


    if (FileCloudPreview.IMAGE_EXTS.includes(ext)) {
      return this.createImagePreview(cloudUrl, filePath);
    }


    if (FileCloudPreview.VIDEO_EXTS.includes(ext)) {
      return this.createVideoPreview(cloudUrl, subpath);
    }

    if (FileCloudPreview.AUDIO_EXTS.includes(ext)) {
      return this.createAudioPreview(cloudUrl, subpath);
    }

    if (FileCloudPreview.PDF_EXTS.includes(ext)) {
      return this.createPdfPreview(filePath, cloudUrl, subpath);
    }

    return this.createGenericPreview(filePath, cloudUrl);
  }

  /**
   * Create an image preview element.
   * 创建图片预览元素。
   * @param cloudUrl Cloud image URL / 云端图片 URL
   * @param filePath File path used as alt text / 用作 alt 文本的文件路径
   * @returns Image element / 图片元素
   */
  private createImagePreview(cloudUrl: string, filePath: string): HTMLElement {
    const img = createEl("img");
    img.src = cloudUrl;
    img.alt = filePath;
    return img;
  }

  /**
   * Create a video preview element.
   * 创建视频预览元素。
   * @param cloudUrl Cloud video URL / 云端视频 URL
   * @param subpath Optional timestamp subpath (e.g. #t=30) / 可选的时间戳子路径（如 #t=30）
   * @returns Video element / 视频元素
   */
  private createVideoPreview(cloudUrl: string, subpath?: string): HTMLElement {
    const video = createEl("video");
    video.src = cloudUrl;
    video.controls = true;
    video.preload = "metadata";

    const time = this.parseTimeSubpath(subpath);
    if (time !== null) video.currentTime = time;

    return video;
  }

  /**
   * Create an audio preview element.
   * 创建音频预览元素。
   * @param cloudUrl Cloud audio URL / 云端音频 URL
   * @param subpath Optional timestamp subpath (e.g. #t=30) / 可选的时间戳子路径（如 #t=30）
   * @returns Audio element / 音频元素
   */
  private createAudioPreview(cloudUrl: string, subpath?: string): HTMLElement {
    const audio = createEl("audio");
    audio.src = cloudUrl;
    audio.controls = true;
    // Disabled nodownload attribute tweak.
    // 已禁用的 nodownload 属性调整。
    // @ts-ignore
    // Disabled: audio.concontrolstrolsList.add("nodownload");
    // 已禁用：audio.concontrolstrolsList.add("nodownload");

    const time = this.parseTimeSubpath(subpath);
    if (time !== null) audio.currentTime = time;
    return audio;
  }

  /**
   * Create a PDF preview element using native iframe on desktop or PDF.js on mobile.
   * 创建 PDF 预览元素：桌面端使用原生 iframe，移动端使用 PDF.js。
   * @param filePath Target PDF path / 目标 PDF 路径
   * @param cloudUrl Cloud PDF URL / 云端 PDF URL
   * @param subpath Optional query subpath (e.g. height) / 可选的查询子路径（如高度）
   * @returns PDF preview container element / PDF 预览容器元素
   */
  private async createPdfPreview(filePath: string, cloudUrl: string, subpath?: string): Promise<HTMLElement> {
    // Parse height from subpath if available (default to 800px for desktop-like feel, or rely on CSS).
    // 若子路径包含 height 参数则解析（默认 800px 以贴近桌面端体验，或由 CSS 控制）。
    const params = new URLSearchParams(subpath || "");
    const height = params.get("height") || "800";

    // Use Electron's native PDF viewer on the desktop app.
    // 桌面端使用 Electron 原生 PDF 预览器。
    if (Platform.isDesktopApp) {
      const iframe = createEl("iframe");
      iframe.src = cloudUrl;
      iframe.addClass("fns-iframe-full");
      return iframe;
    }

    // --- 1. DOM Structure (Matching Obsidian's Internal Structure) ---
    // --- 1. DOM 结构（与 Obsidian 内部结构对齐） ---
    // The root wrapper we return.
    // 返回的根容器元素。
    const loadingContainer = createDiv();
    loadingContainer.addClass("pdf-preview-wrapper", "fns-pdf-preview-wrapper");
    // Use setCssProps for dynamic height (PDF viewer container).
    // 使用 setCssProps 设置 PDF 预览容器动态高度。
    loadingContainer.setCssProps({ height: `${height}px` });

    // Create PDF main container.
    // 创建 PDF 主容器。
    const pdfContainer = loadingContainer.createDiv("pdf-container fns-pdf-container");

    // Check theme (simulated).
    // 检查主题（模拟）。
    const isThemed = (this.plugin.app as unknown as { loadLocalStorage(key: string): unknown }).loadLocalStorage("pdfjs-is-themed");
    if (isThemed) {
      pdfContainer.addClass("mod-themed");
    }

    // Create content container.
    // 创建内容容器。
    const contentEl = pdfContainer.createDiv("pdf-content-container fns-pdf-content-container");

    // Create sidebar container.
    // 创建侧边栏容器。
    const sidebarContainer = contentEl.createDiv("pdf-sidebar-container fns-pdf-sidebar-container fns-hidden");
    // Default view.
    // 默认视图。
    sidebarContainer.setAttribute("data-view", "thumbnail");

    const sidebarContentWrapper = sidebarContainer.createDiv("pdf-sidebar-content-wrapper fns-pdf-sidebar-content-wrapper");
    const sidebarContent = sidebarContentWrapper.createDiv("pdf-sidebar-content");

    const thumbnailViewEl = sidebarContent.createDiv("pdf-thumbnail-view");
    // hidden class usually means display: none.
    // hidden 类通常对应 display: none。
    sidebarContent.createDiv("pdf-outline-view hidden");

    // Create viewer container.
    // 创建预览器容器。
    const viewerContainer = contentEl.createDiv("pdf-viewer-container fns-pdf-viewer-container");

    // Viewer element (where canvases go).
    // 预览器元素（画布挂载点）。
    const viewerEl = viewerContainer.createDiv("pdfViewer fns-pdf-viewer");

    // Event bus.
    // 事件总线。
    const eventBus = new SimpleEventBus();

    // --- 2. Toolbar Implementation (Inline for now) ---
    // --- 2. 工具栏实现（暂以内联方式编写） ---
    // Toolbar is attached to loadingContainer (root) in Obsidian's code; prepend to place at top.
    // 工具栏在 Obsidian 中挂载于根容器 loadingContainer，使用 prepend 置于顶部。
    const toolbar = loadingContainer.createDiv({ cls: "pdf-toolbar fns-pdf-toolbar", prepend: true });

    // Toolbar left.
    // 工具栏左侧。
    const toolbarLeft = toolbar.createDiv({ cls: "pdf-toolbar-left fns-pdf-toolbar-left" });

    const sidebarToggle = toolbarLeft.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Toggle Sidebar" } });
    setIcon(sidebarToggle, "layout-list");
    sidebarToggle.onclick = () => {
      const isHidden = sidebarContainer.hasClass("fns-hidden");
      sidebarContainer.toggleClass("fns-hidden", !isHidden);
      // Optional visual feedback.
      // 可选的视觉反馈。
      sidebarToggle.toggleClass("is-active", !isHidden);
      eventBus.dispatch("sidebarviewchanged", { view: "thumbnail" });
    };

    // Spacer.
    // 占位间隔。
    toolbarLeft.createDiv({ cls: "pdf-toolbar-spacer fns-flex-1" });

    // Zoom controls.
    // 缩放控制。
    const zoomOutBtn = toolbarLeft.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Zoom Out" } });
    setIcon(zoomOutBtn, "zoom-out");
    zoomOutBtn.onclick = () => eventBus.dispatch("zoomout");

    const zoomInBtn = toolbarLeft.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Zoom In" } });
    setIcon(zoomInBtn, "zoom-in");
    zoomInBtn.onclick = () => eventBus.dispatch("zoomin");

    // Page input.
    // 页码输入框。
    const pageInput = toolbarLeft.createEl("input", { type: "number", cls: "pdf-page-input fns-pdf-page-input" });
    pageInput.value = "1";
    pageInput.min = "1";

    const pageCountEl = toolbarLeft.createSpan({ cls: "pdf-page-numbers fns-muted-text" });
    pageCountEl.setText(" / --");

    pageInput.onchange = () => {
      const page = parseInt(pageInput.value);
      if (page > 0) eventBus.dispatch("pagechange", { pageNumber: page });
    };

    // Toolbar right.
    // 工具栏右侧。
    const toolbarRight = toolbar.createDiv({ cls: "pdf-toolbar-right" });
    const moreOptions = toolbarRight.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Open in Browser" } });
    setIcon(moreOptions, "external-link");
    moreOptions.onclick = () => window.open(cloudUrl, "_blank");


    // --- 3. Viewer Logic (PDF.js) ---
    // --- 3. 预览器逻辑（PDF.js） ---
    // State.
    // 状态变量。
    let pdfDoc: PDFDocumentProxy | null = null;
    let currentScale = 1.0;
    let isRendering = false;

    // Loading indicator.
    // 加载指示器。
    const loadingText = viewerContainer.createDiv({ cls: "pdf-loading fns-pdf-loading" });
    loadingText.setText("Loading PDF...");

    const renderPages = async () => {
      if (!pdfDoc || isRendering) return;
      isRendering = true;
      // Clear existing pages.
      // 清空现有页面。
      viewerEl.empty();

      try {
        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
          const page = await pdfDoc.getPage(pageNum);
          const viewport = page.getViewport({ scale: currentScale });

          const pageContainer = viewerEl.createDiv({ cls: "pdf-page-wrapper fns-pdf-page-wrapper" });
          pageContainer.setAttribute("data-page-number", pageNum.toString());
          // Use setCssProps for dynamic page dimensions.
          // 使用 setCssProps 设置 PDF 页面动态尺寸。
          pageContainer.setCssProps({ width: `${viewport.width}px`, height: `${viewport.height}px` });

          const canvas = pageContainer.createEl("canvas");
          const context = canvas.getContext("2d");
          canvas.height = viewport.height;
          canvas.width = viewport.width;
          // Use setCssProps instead of direct style assignment for theme compatibility.
          // 使用 setCssProps 替代直接内联样式赋值，以提升主题兼容性。
          canvas.setCssProps({ width: "100%", height: "100%" });

          const renderContext = {
            canvasContext: context,
            viewport: viewport,
          };
          await page.render(renderContext).promise;
        }
      } catch (e) {
        dumpError("PDF Render Error", e);
        const errorMsg = e instanceof Error ? e.message : String(e);
        showSyncNotice(`Error rendering PDF: ${errorMsg}`);
      } finally {
        isRendering = false;
      }
    };

    // Event listeners for viewer logic.
    // 预览器逻辑事件监听。
    eventBus.on("zoomin", () => {
      if (currentScale < 5.0) {
        currentScale += 0.25;
        void renderPages();
      }
    });

    eventBus.on("zoomout", () => {
      if (currentScale > 0.5) {
        currentScale -= 0.25;
        void renderPages();
      }
    });

    eventBus.on("pagechange", (data: { pageNumber: number }) => {
      const pageNum = data.pageNumber;
      if (pageNum >= 1 && pageNum <= (pdfDoc?.numPages || 1)) {
        const targetPage = viewerEl.querySelector(`.pdf-page-wrapper[data-page-number="${pageNum}"]`);
        if (targetPage) targetPage.scrollIntoView({ behavior: "smooth" });
      }
    });

    // Update page number on scroll.
    // 滚动时更新页码。
    viewerContainer.onscroll = () => {
      if (!pdfDoc) return;
      const wrappers = viewerEl.querySelectorAll(".pdf-page-wrapper");
      const containerTop = viewerContainer.scrollTop;
      const containerHeight = viewerContainer.clientHeight;

      let currentPage = 1;
      // Find the page that is most visible.
      // 查找当前最可见的页面。
      for (let i = 0; i < wrappers.length; i++) {
        const el = wrappers[i] as HTMLElement;
        // Simple check: if element top is within the upper half of the viewport.
        // 简易判断：若元素顶部位于视口上半部分。
        if (el.offsetTop <= containerTop + containerHeight / 2) {
          currentPage = i + 1;
        } else {
          break;
        }
      }
      pageInput.value = currentPage.toString();
    };


    // --- 4. Initialization ---
    // --- 4. 初始化 ---
    void (async () => {
      try {
        const pdfjs = (await loadPdfJs()) as { getDocument(data: ArrayBuffer): { promise: Promise<PDFDocumentProxy> } };
        const response = await requestUrl({
          url: cloudUrl,
          headers: {
            "x-client": "obsidian",
            "x-client-name": encodeURIComponent(this.plugin.getClientName()),
            "x-client-version": this.plugin.manifest.version || ""
          }
        });
        const data = response.arrayBuffer;

        const loadingTask = pdfjs.getDocument(data);
        pdfDoc = await loadingTask.promise;

        loadingText.remove();
        pageCountEl.setText(` / ${pdfDoc.numPages}`);
        pageInput.max = pdfDoc.numPages.toString();

        const firstPage = await pdfDoc.getPage(1);
        const viewport = firstPage.getViewport({ scale: 1 });

        // Leave 40px horizontal padding.
        // 预留 40px 水平内边距。
        const containerWidth = viewerContainer.clientWidth - 40;
        currentScale = containerWidth / viewport.width;

        await renderPages();

        // Render thumbnails lazily when the sidebar is opened.
        // 侧边栏打开时按需渲染缩略图。
        eventBus.on("sidebarviewchanged", () => {
          void (async () => {
            if (!sidebarContainer.hasClass("fns-hidden") && thumbnailViewEl.children.length === 0) {
              // Render thumbnails.
              // 渲染缩略图。
              for (let i = 1; i <= pdfDoc!.numPages; i++) {
                const page = await pdfDoc!.getPage(i);
                const thumbViewport = page.getViewport({ scale: 0.2 });

                const thumbContainer = thumbnailViewEl.createDiv("pdf-thumbnail fns-pdf-thumbnail");
                thumbContainer.onclick = () => eventBus.dispatch("pagechange", { pageNumber: i });

                const canvas = thumbContainer.createEl("canvas");
                canvas.height = thumbViewport.height;
                canvas.width = thumbViewport.width;

                await page.render({ canvasContext: canvas.getContext("2d"), viewport: thumbViewport }).promise;
              }
            }
          })();
        });

      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        dumpError("PDF Load Error", errorMsg);
        loadingText.setText(`Failed to load PDF: ${errorMsg}`);
      }
    })();

    return loadingContainer;
  }

  /**
   * Create a generic clickable file preview element.
   * 创建通用可点击文件预览元素。
   * @param filePath Target file path / 目标文件路径
   * @param cloudUrl Cloud file URL / 云端文件 URL
   * @returns Generic preview container element / 通用预览容器元素
   */
  private createGenericPreview(filePath: string, cloudUrl: string): HTMLElement {
    const container = createDiv();
    container.addClass("file-embed-title");

    const fileName = filePath.split("/").pop() || filePath;
    const iconEl = container.createSpan({ cls: "file-embed-icon" });
    setIcon(iconEl, "file");
    container.appendText(` ${fileName}`);

    container.onclick = () => window.open(cloudUrl, "_blank");
    return container;
  }

  /**
   * Parse a timestamp subpath (e.g. #t=30).
   * 解析时间戳子路径（如 #t=30）。
   * @param subpath Optional link subpath / 可选的链接子路径
   * @returns Parsed time in seconds, or null if absent/invalid / 解析得到的秒数，无效或缺失时返回 null
   */
  private parseTimeSubpath(subpath?: string): number | null {
    if (subpath?.startsWith("#t=")) {
      const time = parseFloat(subpath.substring(3));
      return isNaN(time) ? null : time;
    }
    return null;
  }

  /**
   * Resolve the cloud preview URL for a missing local attachment.
   * 为本地缺失的附件解析云端预览 URL。
   * @param filePath Link path as written in Markdown / Markdown 中书写的链接路径
   * @param sourcePath Path of the note containing the embed / 包含该嵌入的笔记路径
   * @param subpath Optional link subpath / 可选的链接子路径
   * @returns Resolved cloud URL or null if preview is unavailable / 解析后的云端 URL，不可用时返回 null
   */
  private async getCloudUrl(filePath: string, sourcePath: string, subpath: string): Promise<string | null> {
    const { api, vault, apiToken, cloudPreviewEnabled, cloudPreviewTypeRestricted, cloudPreviewRemoteUrl } = this.plugin.settings;
    if (!cloudPreviewEnabled || !api || !apiToken) return null;

    // Use the link path as written in the markdown. processEmbed() has already
    // verified that getFirstLinkpathDest(filePath, sourcePath) returns null
    // (i.e. the file is not present locally — typically because
    // cloudPreviewAutoDeleteLocal removed it after upload), so the only
    // authoritative location of the file is the path the user wrote in the
    // link. getAvailablePathForAttachment() must NOT be used here: it returns
    // the *destination path for a NEW attachment* based on the user's
    // attachment-folder configuration, not the actual storage path of an
    // existing file. For embeds like ![[attachment/yuque/X.mp3]] it would
    // typically discard the directory and return just "X.mp3" (or worse,
    // produce a path under the note's folder), causing the resulting cloud
    // URL to 404 on the server.
    // 直接使用 Markdown 中书写的链接路径。processEmbed() 已验证 getFirstLinkpathDest()
    // 返回 null（文件不在本地，通常因上传后被 cloudPreviewAutoDeleteLocal 删除），
    // 因此唯一可信的文件位置就是用户写入的路径。这里绝不能调用 getAvailablePathForAttachment()，
    // 它返回的是新附件的目标路径而非既有文件的实际存储路径，会导致目录丢失并 404。
    let vaultPath = filePath;
    // Explicit relative paths resolve against the current note's directory even when the local attachment is missing.
    // 显式相对路径以当前笔记目录为基准；本地附件缺失时也必须解析。
    if (filePath.startsWith("./") || filePath.startsWith("../")) {
      const parts = sourcePath.split("/").slice(0, -1);
      for (const part of filePath.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
          if (parts.length === 0) return null;
          parts.pop();
        } else {
          parts.push(part);
        }
      }
      vaultPath = parts.join("/");
    }
    interface VaultWithConfig {
      // Define getConfig method to avoid 'any'.
      // 定义 getConfig 方法以避免使用 any。
      getConfig?(key: string): unknown;
    }
    const rawConfig = ((this.plugin.app.vault as unknown) as VaultWithConfig).getConfig?.("attachmentFolderPath");
    const attachmentFolderPath = typeof rawConfig === "string" ? rawConfig : "";
    if (this.plugin.settings.cloudPreviewDynamicAttachment && !filePath.includes("/")) {
      if (attachmentFolderPath) {
        const prefix = attachmentFolderPath.endsWith("/") ? attachmentFolderPath : attachmentFolderPath + "/";
        const suffix = vaultPath.startsWith("/") ? vaultPath.substring(1) : vaultPath;
        vaultPath = prefix + suffix;
      }
    }
    const ext = this.getFileExtension(vaultPath);
    if (!ext) return null;

    let type = "other";
    if (FileCloudPreview.IMAGE_EXTS.includes(ext)) type = "image";
    else if (FileCloudPreview.VIDEO_EXTS.includes(ext)) type = "video";
    else if (FileCloudPreview.AUDIO_EXTS.includes(ext)) type = "audio";
    else if (FileCloudPreview.PDF_EXTS.includes(ext)) type = "pdf";

    // If type restriction is enabled, verify the extension is allowed (image, video, audio, PDF).
    // 如果开启了类型限制，检查扩展名是否在允许列表中（图片、视频、音频、PDF）。
    if (cloudPreviewTypeRestricted) {
      if (type === "other") return null;
    }

    let matchedUrl: string | null = null;

    if (cloudPreviewRemoteUrl) {
      const lines = cloudPreviewRemoteUrl.split("\n");
      for (const line of lines) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;

        const separatorIndex = trimmedLine.indexOf("#");
        if (separatorIndex === -1) continue;

        const rulePart = trimmedLine.substring(0, separatorIndex);
        const urlPart = trimmedLine.substring(separatorIndex + 1).trim();

        if (!rulePart || !urlPart) continue;

        let prefix = "";
        let extsPart = rulePart;

        if (rulePart.includes("@")) {
          const parts = rulePart.split("@");
          prefix = parts[0].trim().toLowerCase();
          extsPart = parts[1].trim();
        }

        const exts = extsPart.split("$").map(e => e.trim().toLowerCase());

        // Strip the extension from the end of filePath for prefix matching.
        // 获取不带后缀的路径进行前缀匹配（从 filePath 尾部去除 ext 的长度）。
        const pathWithoutExt = filePath.toLowerCase().substring(0, filePath.length - ext.length);

        const matchesExt = exts.includes(ext);
        const matchesPrefix = !prefix || pathWithoutExt.startsWith(prefix);

        if (matchesExt && matchesPrefix) {
          matchedUrl = urlPart;
          break;
        }
      }
    }
    if (matchedUrl) {
      return matchedUrl
        .replace(/{path}/g, filePath)
        .replace(/{vaultPath}/g, vaultPath)
        .replace(/{subpath}/g, subpath)
        .replace(/{vault}/g, vault)
        .replace(/{type}/g, type)
        .replace(/{notePath}/g, sourcePath)
        .replace(/{attachmentFolderPath}/g, attachmentFolderPath);
    }

    const params = new URLSearchParams({
      vault,
      path: vaultPath,
      token: apiToken,
      pathHash: hashContent(vaultPath),
      client: CLIENT_TYPE
    });

    return `${api}/api/file?${params.toString()}`;
  }

  /**
   * Get the lowercase file extension including the leading dot.
   * 获取文件扩展名（包含点）。
   * @param filePath File path / 文件路径
   * @returns Lowercase extension including dot, or empty string / 小写扩展名（含点），无扩展名时返回空字符串
   */
  private getFileExtension(filePath: string): string {
    const lastDot = filePath.lastIndexOf(".");
    return lastDot === -1 ? "" : filePath.substring(lastDot).toLowerCase();
  }
}
