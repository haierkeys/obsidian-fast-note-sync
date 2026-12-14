import type { SyncLog } from "../sync/sync_log_manager";

// Manager order is newest first. Acks without session IDs refer to the
// preceding local operation, never to a remote edit or another vault.
export function logRows(logs: SyncLog[], developer: boolean): SyncLog[] {
    if (developer) return logs;
    const rows: SyncLog[] = [];
    const pending = new Map<string, number>();
    for (let i = logs.length - 1; i >= 0; --i) {
        const log = logs[i];
        if (log.path && (log.type === "send" || log.action === "FileUpload" || log.action.endsWith("Ack"))) {
            const action = log.action.replace(/Ack$/, "");
            const key = [log.vault, action, log.path].join("\0");
            if (log.action.endsWith("Ack")) {
                const index = pending.get(key);
                pending.delete(key);
                if (index !== undefined) {
                    const start = rows[index];
                    rows[index] = { ...log, id: start.id, timestamp: start.timestamp,
                        clientName: log.clientName || start.clientName };
                    continue;
                }
            } else if (log.status === "error" || log.status === "cancelled") {
                pending.delete(key);
            } else {
                pending.set(key, rows.length);
            }
        }
        rows.push(log);
    }
    return rows.reverse();
}
