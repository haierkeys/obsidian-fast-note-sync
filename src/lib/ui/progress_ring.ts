// Shared progress ring with clipped sweep sheen and center pulse dot.
// 共用进度圆环、裁切高光扇区和中心脉冲圆点。
export function createProgressRing(parent: HTMLElement): HTMLElement {
    const ring = parent.createDiv("fast-note-sync-progress-bar fns-progress-ring-host");
    const attr = { "aria-hidden": "true" };
    ring.createSpan({ cls: "fns-progress-ring", attr });
    ring.createSpan({ cls: "fns-progress-ring-sheen-clip", attr }).createSpan("fns-progress-ring-sheen");
    ring.createSpan({ cls: "fns-progress-ring-dot", attr });
    return ring;
}
