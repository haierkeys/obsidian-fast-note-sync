import type FastSync from "../../main";
import { dump } from "../utils/helpers";

/**
 * Concurrency limiter for ACK-based outbound sync tasks.
 * 并发管理器，用于精确控制基于 ACK 的上行同步任务并发。
 * @example
 * ```ts
 * const limiter = new ConcurrencyLimiter(plugin);
 * const acquired = await limiter.waitForSlot("notes/example.md");
 * if (acquired) {
 *   limiter.releaseSlot("notes/example.md");
 * }
 * ```
 */
export class ConcurrencyLimiter {
    private generation = 0;

    // A cleared slot may be acquired again under the same path after reconnect.
    // 重连后同一路径可能已取得新的槽位。
    public get slotGeneration(): number {
        return this.generation;
    }

    private plugin: FastSync;
    private queue: { key: string; priority: number; resolve: () => void; cancel: () => void }[] = [];
    private activeKeys: Set<string> = new Set();
    
    // Tracks key order for FIFO ACKs (such as rename messages).
    // 针对 FIFO 类型的 ACK（如重命名消息），记录其对应的 Key 顺序。
    private fifoKeys: string[] = [];

    /**
     * Create a concurrency limiter bound to the plugin instance.
     * 创建绑定到插件实例的并发管理器。
     * @param plugin Plugin instance providing concurrency settings / 提供并发设置的插件实例
     * @example
     * ```ts
     * const limiter = new ConcurrencyLimiter(plugin);
     * ```
     */
    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    /**
     * Wait for and acquire a concurrency slot for a task.
     * 等待并获取一个并发槽位。
     * @param key Task identifier (usually a file path or generated ID) / 任务标识（通常是文件路径或生成的随机 ID）
     * @param isFifo Whether the ACK is FIFO-ordered without a path / 是否是 FIFO 类型的 ACK（ACK 中不带 path）
     * @param priority Scheduling priority (higher runs first) / 优先级（数字越大优先级越高，用于实现先上传后下载等逻辑）
     * @returns True if a slot was acquired, false if cancelled via clear() / 成功获取槽位返回 true，被 clear() 取消则返回 false
     * @example
     * ```ts
     * if (await limiter.waitForSlot("notes/todo.md", false, 10)) {
     *   // Start upload / 开始上传
     * }
     * ```
     */
    public async waitForSlot(key: string, isFifo: boolean = false, priority: number = 0): Promise<boolean> {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return true;
        }

        // FileUploadCheck hands its existing slot to FileUpload.
        // FileUploadCheck 将其现有槽位转交给 FileUpload。
        if (this.activeKeys.has(key)) return true;

        if (this.activeKeys.size < this.plugin.settings.maxConcurrentUploads) {
            this.activeKeys.add(key);
            if (isFifo) this.fifoKeys.push(key);
            dump(`Concurrency: Slot acquired immediately for ${key} (Priority: ${priority}). Active: ${this.activeKeys.size}`);
            return true;
        }

        return new Promise((resolve) => {
            dump(`Concurrency: Queueing task ${key} (Priority: ${priority}). Current active: ${this.activeKeys.size}`);
            this.queue.push({
                key,
                priority,
                resolve: () => {
                    this.activeKeys.add(key);
                    if (isFifo) this.fifoKeys.push(key);
                    dump(`Concurrency: Slot acquired from queue for ${key}. Active: ${this.activeKeys.size}`);
                    resolve(true);
                },
                cancel: () => resolve(false)
            });
            // Sort by priority descending (higher numeric value comes first).
            // 按照优先级倒序排序（优先级数值越大的越靠前）。
            this.queue.sort((a, b) => b.priority - a.priority);
        });
    }

    /**
     * Release the concurrency slot held by the specified task.
     * 释放指定任务的并发槽位。
     * @param key Task identifier / 任务标识
     * @example
     * ```ts
     * limiter.releaseSlot("notes/todo.md");
     * ```
     */
    public releaseSlot(key: string): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return;
        }

        if (this.activeKeys.has(key)) {
            this.activeKeys.delete(key);
            // Also remove the key from the FIFO queue if present.
            // 同时从 FIFO 队列中移除该 key（如果存在）。
            const fifoIndex = this.fifoKeys.indexOf(key);
            if (fifoIndex !== -1) {
                this.fifoKeys.splice(fifoIndex, 1);
            }
            
            dump(`Concurrency: Slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        } else {
            // Optional debug log when releasing an inactive key.
            // 释放非活跃 key 时的可选调试日志。
            // dump(`Concurrency: Skip release, key not active: ${key}`);
        }
    }

    /**
     * Release the earliest FIFO slot for an ACK that carries no path.
     * 针对没有带 path 的 ACK，释放最早的一个 FIFO 槽位。
     * @example
     * ```ts
     * limiter.releaseFifoSlot();
     * ```
     */
    public releaseFifoSlot(): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return;
        }

        const key = this.fifoKeys.shift();
        if (key) {
            this.activeKeys.delete(key);
            dump(`Concurrency: FIFO slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * Resume queued tasks while active slots remain below the limit.
     * 处理等待队列，在活跃槽位未达上限时唤醒排队任务。
     */
    private processQueue(): void {
        const activeCount = this.activeKeys.size;
        const queueCount = this.queue.length;
        if (queueCount > 0) {
            dump(`Concurrency: Processing queue. Active: ${activeCount}, Queued: ${queueCount}`);
        }
        while (this.activeKeys.size < this.plugin.settings.maxConcurrentUploads && this.queue.length > 0) {
            const next = this.queue.shift();
            if (next) {
                dump(`Concurrency: Resuming task ${next.key} from queue.`);
                next.resolve();
            }
        }
    }

    /**
     * Clear all active slots and cancel queued waiters (typically on disconnect or reconnect).
     * 清空所有并发状态并取消排队任务（通常用于断网或重连）。
     * @example
     * ```ts
     * limiter.clear();
     * ```
     */
    public clear(): void {
        this.generation++;
        dump(`Concurrency: Clearing all ${this.activeKeys.size} active tasks and ${this.queue.length} queued tasks.`);
        // Settle cancelled waiters without granting slots or starting binary reads.
        // 直接结算已取消的等待者，避免分配槽位或启动二进制读取。
        const pending = this.queue;
        this.queue = [];
        for (const item of pending) {
            item.cancel();
        }
        this.activeKeys.clear();
        this.fifoKeys = [];
    }

}
