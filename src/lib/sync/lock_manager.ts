import { dump } from "../utils/helpers";

export interface LockOptions {
    maxRetries?: number;
    retryInterval?: number;
}

export class LockManager {
    private queues: Map<string, Promise<void>> = new Map();

    constructor() {
        dump("LockManager: Using per-key FIFO Promise mutex chain");
    }

    /**
     * 带锁执行任务：同一 key 的并发任务按到达顺序串行化执行，不忙轮询、不静默丢弃
     * Execute task under per-key FIFO Promise mutex chain without busy-polling or silent drops.
     * @param key 标识（如文件路径）
     * @param task 任务函数
     * @param _options 保留签名兼容性的配置参数
     */
    public async withLock<T>(
        key: string,
        task: () => Promise<T> | T,
        _options: LockOptions = {}
    ): Promise<T | null> {
        const prev = this.queues.get(key) ?? Promise.resolve();
        let releaseLock!: () => void;
        const current = new Promise<void>((resolve) => {
            releaseLock = resolve;
        });
        const tail = prev.then(() => current);
        this.queues.set(key, tail);

        await prev;
        try {
            return await task();
        } finally {
            releaseLock();
            if (this.queues.get(key) === tail) {
                this.queues.delete(key);
            }
        }
    }
}
