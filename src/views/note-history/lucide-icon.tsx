import { setIcon } from "obsidian";
import * as React from "react";


interface LucideIconProps {
    icon: string;
    size?: number;
    className?: string;
    style?: React.CSSProperties;
}

/**
 * Render an Obsidian Lucide icon inside a span.
 * 在 span 中渲染 Obsidian Lucide 图标。
 * @param props Icon name, size, class name and style / 图标名称、尺寸、类名与样式
 * @returns Icon span element / 图标 span 元素
 */
export const LucideIcon: React.FC<LucideIconProps> = ({ icon, size = 16, className = "", style = {} }) => {
    const ref = React.useRef<HTMLSpanElement>(null);

    React.useEffect(() => {
        if (ref.current) {
            ref.current.empty();
            setIcon(ref.current, icon);

            // Adjust size if specified
            // 若指定了尺寸则调整大小
            if (size) {
                const svg = ref.current.querySelector("svg");
                if (svg) {
                    svg.setAttribute("width", size.toString());
                    svg.setAttribute("height", size.toString());
                }
            }
        }
    }, [icon, size]);

    return (
        <span
            ref={ref}
            className={`lucide-icon ${className}`}
            style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                ...style
            }}
        />
    );
};
