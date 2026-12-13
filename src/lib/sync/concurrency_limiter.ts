import type FastSync from "../../main";
import { dump } from "../utils/helpers";

export type FifoGroup = "note" | "file" | "default";

interface QueuedSlotTask {
    key: string;
    isFifo: boolean;
    fifoGroup: FifoGroup;
    priority: number;
    resolve: (acquired: boolean) => void;
}

/**
 * 并发管理器
 * 用于精确控制基于 ACK 的上行同步任务并发
 */
export class ConcurrencyLimiter {
    private plugin: FastSync;
    private queue: QueuedSlotTask[] = [];
    private activeKeys: Set<string> = new Set();

    // 针对 FIFO 类型的 ACK（如重命名消息），按分组记录其对应的 Key 顺序
    private fifoQueues: Record<FifoGroup, string[]> = {
        note: [],
        file: [],
        default: [],
    };

    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    private getMaxConcurrent(): number {
        return Math.max(1, Number(this.plugin.settings.maxConcurrentUploads) || 1);
    }

    private drainDisabledState(): void {
        if (this.activeKeys.size === 0 && this.queue.length === 0) {
            return;
        }
        dump(`Concurrency: Control disabled, draining ${this.activeKeys.size} active and ${this.queue.length} queued tasks.`);
        this.activeKeys.clear();
        this.fifoQueues.note = [];
        this.fifoQueues.file = [];
        this.fifoQueues.default = [];
        const pending = this.queue;
        this.queue = [];
        for (const item of pending) {
            item.resolve(true);
        }
    }

    /**
     * 等待并获取一个并发槽位
     * @param key 任务标识（通常是文件路径，或者是生成的随机 ID）
     * @param isFifo 是否是 FIFO 类型的 ACK (ACK 中不带 path)
     * @param priority 优先级（数字越大优先级越高，用于实现先上传后下载等逻辑）
     * @param fifoGroup FIFO 分组，避免笔记与附件重命名 ACK 互相误消费
     * @returns true 表示成功获取槽位，false 表示等待期间被 clear() 取消
     */
    public async waitForSlot(
        key: string,
        isFifo: boolean = false,
        priority: number = 0,
        fifoGroup: FifoGroup = "default"
    ): Promise<boolean> {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return true;
        }

        // 重入保护：同一 key 已持有活跃槽位时直接复用，防止 fileModify -> receiveFileUpload 环形死锁
        // Re-entry guard: reuse existing slot if key is already active (prevents circular deadlock)
        if (this.activeKeys.has(key)) {
            if (isFifo && !this.fifoQueues[fifoGroup].includes(key)) {
                this.fifoQueues[fifoGroup].push(key);
            }
            dump(`Concurrency: Reusing active slot for ${key}. Active: ${this.activeKeys.size}`);
            return true;
        }

        const maxConcurrent = this.getMaxConcurrent();
        if (this.activeKeys.size < maxConcurrent) {
            this.activeKeys.add(key);
            if (isFifo) this.fifoQueues[fifoGroup].push(key);
            dump(`Concurrency: Slot acquired immediately for ${key} (Priority: ${priority}). Active: ${this.activeKeys.size}`);
            return true;
        }

        return new Promise<boolean>((resolve) => {
            dump(`Concurrency: Queueing task ${key} (Priority: ${priority}). Current active: ${this.activeKeys.size}`);
            this.queue.push({
                key,
                isFifo,
                fifoGroup,
                priority,
                resolve,
            });
            // 按照优先级倒序排序（优先级数值越大的越靠前）
            this.queue.sort((a, b) => b.priority - a.priority);
        });
    }

    /**
     * 释放指定任务的并发槽位（未传 key 时按 fifoGroup 释放最早的 FIFO 槽位）
     * @param key 任务标识
     * @param fifoGroup FIFO 分组
     */
    public releaseSlot(key?: string, fifoGroup: FifoGroup = "default"): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return;
        }

        if (!key) {
            this.releaseFifoSlot(fifoGroup);
            return;
        }

        if (this.activeKeys.has(key)) {
            this.activeKeys.delete(key);
            const groups: FifoGroup[] = fifoGroup === "default"
                ? ["default", "note", "file"]
                : [fifoGroup, "default", fifoGroup === "note" ? "file" : "note"];
            for (const group of groups) {
                const fifoIndex = this.fifoQueues[group].indexOf(key);
                if (fifoIndex !== -1) {
                    this.fifoQueues[group].splice(fifoIndex, 1);
                    break;
                }
            }

            dump(`Concurrency: Slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * 针对没有带 path 的 ACK，释放指定分组中最早的一个 FIFO 槽位
     */
    public releaseFifoSlot(fifoGroup: FifoGroup = "default"): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            this.drainDisabledState();
            return;
        }

        let key = this.fifoQueues[fifoGroup].shift();
        if (!key && fifoGroup !== "default") {
            key = this.fifoQueues.default.shift();
        }
        if (key) {
            this.activeKeys.delete(key);
            dump(`Concurrency: FIFO slot released for ${key} (group: ${fifoGroup}). Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * 处理等待队列
     */
    private processQueue(): void {
        const maxConcurrent = this.getMaxConcurrent();
        const activeCount = this.activeKeys.size;
        const queueCount = this.queue.length;
        if (queueCount > 0) {
            dump(`Concurrency: Processing queue. Active: ${activeCount}, Queued: ${queueCount}`);
        }
        while (this.activeKeys.size < maxConcurrent && this.queue.length > 0) {
            const next = this.queue.shift();
            if (!next) break;
            this.activeKeys.add(next.key);
            if (next.isFifo && !this.fifoQueues[next.fifoGroup].includes(next.key)) {
                this.fifoQueues[next.fifoGroup].push(next.key);
            }
            dump(`Concurrency: Slot acquired from queue for ${next.key}. Active: ${this.activeKeys.size}`);
            next.resolve(true);
        }
    }

    /**
     * 清空所有并发状态（通常用于断网、取消或重连）
     * 取消所有排队中的等待者（resolve(false)），绝不将已取消的 key 重新加入 activeKeys 或 fifoQueues
     */
    public clear(): void {
        dump(`Concurrency: Clearing all ${this.activeKeys.size} active tasks and ${this.queue.length} queued tasks.`);
        this.activeKeys.clear();
        this.fifoQueues.note = [];
        this.fifoQueues.file = [];
        this.fifoQueues.default = [];
        const pending = this.queue;
        this.queue = [];
        for (const item of pending) {
            item.resolve(false);
        }
    }
}
