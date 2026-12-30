import { Platform, requestUrl } from "obsidian";
import { nativeFetch } from "./helpers";

export type UpgradeProgressCallback = (
    status: string,
    progress?: { downloaded: number; total: number; cancellable: boolean }
) => void;

type Asset = { status: number; arrayBuffer: ArrayBuffer };
type Report = (downloaded: number, total: number) => void;

const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;

function checkCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Upgrade aborted.");
}

function withIdleTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            fn();
        };
        const onAbort = () => finish(() => reject(new Error("Upgrade aborted.")));
        const timer = window.setTimeout(() => {
            onTimeout?.();
            finish(() => reject(new Error("Upgrade download timed out.")));
        }, timeoutMs);
        if (signal?.aborted) {
            void promise.catch(() => {});
            onAbort();
            return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        void promise.then(
            val => finish(() => resolve(val)),
            err => finish(() => reject(err instanceof Error ? err : new Error(String(err))))
        );
    });
}

function collect(chunks: Uint8Array[], size: number, total: number): Asset {
    if (total > 0 && total !== size) throw new Error("Incomplete upgrade download.");
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return { status: 200, arrayBuffer: bytes.buffer };
}

// GitHub release redirects do not generally permit WebView CORS requests.
// GitHub 发布附件的重定向通常不允许 WebView 跨域请求。
async function githubAsset(https: typeof import("https"), url: string, report: Report, signal?: AbortSignal): Promise<Asset> {
    let target = new URL(url);
    for (let redirects = 0; redirects <= 5; redirects++) {
        checkCancelled(signal);
        if (target.protocol !== "https:" || target.username || target.password || target.port ||
            !["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com",
                "github-releases.githubusercontent.com"].includes(target.hostname)) {
            throw new Error("Unexpected release download redirect.");
        }
        let response: import("http").IncomingMessage;
        try {
            response = await new Promise<import("http").IncomingMessage>((resolve, reject) => {
                const req = https.get(target, { signal }, resolve);
                req.on("error", reject);
                req.setTimeout(30000, () => req.destroy(new Error("Upgrade download timed out.")));
            });
        } catch {
            // Obsidian may have a system proxy unavailable to Node.
            // Obsidian 可使用 Node 未配置的系统代理。
            checkCancelled(signal);
            return rangedAsset(url, report, signal);
        }
        const status = response.statusCode ?? 0;
        if (status !== 200) {
            response.destroy();
            if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
                target = new URL(response.headers.location, target);
                continue;
            }
            return { status, arrayBuffer: new ArrayBuffer(0) };
        }
        const total = Number(response.headers["content-length"]) || 0;
        const chunks: Uint8Array[] = [];
        let received = 0;
        for await (const chunk of response) {
            checkCancelled(signal);
            if (!ArrayBuffer.isView(chunk)) throw new Error("Expected binary upgrade data.");
            chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            received += chunk.byteLength;
            report(received, total);
        }
        return collect(chunks, received, total);
    }
    throw new Error("Too many release download redirects.");
}

// requestUrl has no AbortSignal. Stop waiting now and issue no further ranges.
// requestUrl 不支持 AbortSignal，取消时立即停止等待且不再请求后续分段。
async function rangedAsset(url: string, report: Report, signal?: AbortSignal, timeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS): Promise<Asset> {
    const chunks: Uint8Array[] = [];
    let received = 0;
    let total = 0;
    let etag = "";
    do {
        checkCancelled(signal);
        const headers: Record<string, string> = { Range: `bytes=${received}-${received + 512 * 1024 - 1}` };
        // RFC 7233 §3.2 forbids weak ETags in If-Range; keep equality validation on the response below.
        if (etag && !etag.startsWith("W/")) headers["If-Range"] = etag;
        const response = await withIdleTimeout(
            requestUrl({ url, method: "GET", headers, throw: false }),
            timeoutMs,
            signal
        );
        checkCancelled(signal);
        if (response.status !== 206) return response;
        const header = (name: string) => Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header("content-range") ?? "");
        const bytes = new Uint8Array(response.arrayBuffer);
        const validator = header("etag") ?? "";
        if (!range || Number(range[1]) !== received || !bytes.length ||
            Number(range[2]) + 1 !== received + bytes.length || Number(range[3]) <= Number(range[2]) ||
            (received && (total !== Number(range[3]) || etag !== validator))) {
            throw new Error("Invalid upgrade download range.");
        }
        total = Number(range[3]);
        etag = validator;
        chunks.push(bytes);
        received += bytes.length;
        report(received, total);
    } while (received < total);
    return collect(chunks, received, total);
}

async function webAsset(url: string, report: Report, signal?: AbortSignal, timeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS): Promise<Asset> {
    const stepController = typeof AbortController === "function" ? new AbortController() : undefined;
    const forwardAbort = () => stepController?.abort();
    if (signal?.aborted) throw new Error("Upgrade aborted.");
    signal?.addEventListener("abort", forwardAbort, { once: true });
    let timedOut = false;
    let response: Response;
    try {
        try {
            response = await withIdleTimeout(
                nativeFetch(url, { signal: stepController?.signal ?? signal, credentials: "omit" }),
                timeoutMs,
                signal,
                () => { timedOut = true; stepController?.abort(); }
            );
        } catch (err) {
            checkCancelled(signal);
            if (timedOut) throw err;
            return rangedAsset(url, report, signal, timeoutMs);
        }
        if (response.status !== 200 || !response.body) {
            const arrayBuffer = await withIdleTimeout(
                response.arrayBuffer(),
                timeoutMs,
                signal,
                () => { timedOut = true; stepController?.abort(); }
            );
            return { status: response.status, arrayBuffer };
        }
        const total = response.headers.get("content-encoding") ? 0 : Number(response.headers.get("content-length")) || 0;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        try {
            for (;;) {
                checkCancelled(signal);
                const { value, done } = await withIdleTimeout(
                    reader.read(),
                    timeoutMs,
                    signal,
                    () => { timedOut = true; stepController?.abort(); void reader.cancel().catch(() => {}); }
                );
                if (done) break;
                chunks.push(value);
                received += value.length;
                report(received, total);
            }
        } finally {
            reader.releaseLock();
        }
        return collect(chunks, received, total);
    } finally {
        signal?.removeEventListener("abort", forwardAbort);
    }
}

export async function downloadUpgradeAsset(
    url: string, status: string, onProgress: UpgradeProgressCallback, signal?: AbortSignal, timeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS
): Promise<Asset> {
    checkCancelled(signal);
    const report = (downloaded: number, total: number) => onProgress(status, { downloaded, total, cancellable: true });
    report(0, 0);
    checkCancelled(signal);
    let result: Asset;
    if (Platform && Platform.isDesktopApp && url.startsWith("https://github.com/")) {
        const https = require("https") as typeof import("https");
        result = await githubAsset(https, url, report, signal);
    } else {
        result = await webAsset(url, report, signal, timeoutMs);
    }
    checkCancelled(signal);
    if (result.status === 200 && result.arrayBuffer) report(result.arrayBuffer.byteLength, result.arrayBuffer.byteLength);
    checkCancelled(signal);
    return result;
}
