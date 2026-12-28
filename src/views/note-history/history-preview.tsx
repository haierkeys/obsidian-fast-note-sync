import * as React from "react";
import { Component, MarkdownRenderer } from "obsidian";

import type FastSync from "../../main";

interface HistoryPreviewProps {
    plugin: FastSync;
    content: string;
    path: string;
    markdown: boolean;
}

/**
 * 历史版本内容预览：Markdown 渲染，配置等非 Markdown 文件显示等宽原文。
 * Version content preview: rendered Markdown, or monospace text for non-Markdown files.
 */
export const HistoryPreview: React.FC<HistoryPreviewProps> = ({ plugin, content, path, markdown }) => {
    const ref = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        const container = ref.current;
        if (!markdown || !container) return;
        container.empty();
        const component = new Component();
        component.load();
        const preview = container.createDiv();
        void MarkdownRenderer.render(plugin.app, content, preview, path, component)
            .catch(() => preview.setText(content));
        return () => component.unload();
    }, [plugin, content, path, markdown]);

    if (!markdown) {
        return <pre className="history-preview-code">{content}</pre>;
    }
    return <div ref={ref} className="history-preview-markdown markdown-rendered" />;
};
