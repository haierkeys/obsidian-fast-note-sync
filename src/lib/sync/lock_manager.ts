/** Reserve all affected paths before waiting, so a queued move cannot be overtaken.
 * 在等待前同时占住涉及的路径，避免后来的写入抢在移动前面。 */
export class LockManager {
    private readonly queues = new Map<string, Promise<void>>();

    /** FIFO replaces polling. Keep the previous options for existing callers.
     * 改用先进先出队列，兼容原有调用的重试参数。 */
    public async withLock<T>(
        key: string | readonly string[],
        task: () => Promise<T> | T,
        _options?: { maxRetries?: number; retryInterval?: number }
    ): Promise<T> {
        const keys = typeof key === "string" ? [key] : key;
        const previous = Promise.all(keys.map(path => this.queues.get(path) ?? Promise.resolve()));
        let release!: () => void;
        const tail = new Promise<void>(resolve => { release = resolve; });
        for (const path of keys) this.queues.set(path, tail);
        try {
            await previous;
            return await task();
        } finally {
            release();
            for (const path of keys) {
                if (this.queues.get(path) === tail) this.queues.delete(path);
            }
        }
    }
}
