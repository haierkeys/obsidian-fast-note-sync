import { dump, sleep } from "../utils/helpers";


/**
 * Simple in-memory keyed lock manager with retry support.
 * 简单的内存按键锁管理器，支持失败重试。
 */
export class LockManager {
    private fallbackLocks: Set<string> | null = null;

    /**
     * Initialize the in-memory lock set.
     * 初始化内存锁集合。
     */
    constructor() {
        this.fallbackLocks = new Set();
        dump("LockManager: Using Fallback mode (Set)");
    }


    /**
     * Attempt to acquire a lock and retry on contention according to the retry policy.
     * 尝试获取锁，如果失败则按策略重试。
     * @param key Lock identifier (e.g. a file path) / 锁的标识（如文件路径）
     * @param retryCount Current retry attempt / 当前重试次数
     * @param maxRetries Maximum number of retries / 最大重试次数
     * @param retryInterval Delay between retries in milliseconds / 重试间隔（毫秒）
     * @returns True if the lock was acquired / 成功获取锁返回 true
     */
    private async tryAcquire(key: string, retryCount: number = 0, maxRetries: number = 10, retryInterval: number = 50): Promise<boolean> {
        let acquired = false;

        if (this.fallbackLocks && !this.fallbackLocks.has(key)) {
            this.fallbackLocks.add(key);
            acquired = true;
        }

        if (acquired) {
            return true;
        }

        if (retryCount < maxRetries) {
            await sleep(retryInterval);
            return this.tryAcquire(key, retryCount + 1, maxRetries, retryInterval);
        }

        dump(`LockManager: Failed to acquire lock for [${key}] after ${maxRetries} retries.`);
        return false;
    }

    /**
     * Release the lock for the given key.
     * 释放指定键对应的锁。
     * @param key Lock identifier / 锁的标识
     */
    private release(key: string) {
        if (this.fallbackLocks) {
            this.fallbackLocks.delete(key);
        }
    }

    /**
     * Execute a task while holding the lock for the given key.
     * 带锁执行任务。
     * @param key Lock identifier / 锁的标识
     * @param task Task function to execute under the lock / 在锁保护下执行的任务函数
     * @param options Retry configuration / 重试配置
     * @returns Task result, or null if the lock could not be acquired / 任务返回值，未能获取锁则返回 null
     */
    public async withLock<T>(
        key: string,
        task: () => Promise<T> | T,
        options: { maxRetries?: number; retryInterval?: number } = {}
    ): Promise<T | null> {
        const acquired = await this.tryAcquire(key, 0, options.maxRetries, options.retryInterval);
        if (!acquired) return null;

        try {
            return await task();
        } finally {
            this.release(key);
        }
    }
}
