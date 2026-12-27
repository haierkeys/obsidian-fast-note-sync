import { requestUrl } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import { nativeFetch, showSyncNotice } from "../utils/helpers";

type Network = FastSync["settings"]["networkLibrary"];
type Probe = { result: "healthy" | "unhealthy" | "invalid" | "network" | "timeout" | "address"; status?: number };

async function requestHealth(url: string, network: Network, signal: AbortSignal): Promise<Probe> {
  let status: number;
  let body: unknown;
  if (network === "requestUrl") {
    const response = await requestUrl({ url, method: "GET", throw: false });
    status = response.status;
    try { body = response.json; } catch { return { result: "invalid", status }; }
  } else {
    const response = await nativeFetch(url, { method: "GET", signal, credentials: "omit", redirect: "error", cache: "no-store" });
    status = response.status;
    try { body = await response.json(); } catch { return { result: "invalid", status }; }
  }
  const envelope = body as { code?: number; data?: { status?: string; database?: string } } | null;
  if (envelope?.data?.status === "unhealthy" || envelope?.data?.database === "error") return { result: "unhealthy", status };
  if (status !== 200 || typeof envelope?.code !== "number" || !(envelope.code > 0 && envelope.code < 300)
    || envelope.data?.status !== "healthy" || envelope.data?.database !== "connected") return { result: "invalid", status };
  return { result: "healthy", status };
}

// Deliberately independent of runtime redirect discovery. The test sends no plugin
// credentials and never changes the endpoint or starts a sync.
export async function probeConnection(address: string, network: Network): Promise<Probe> {
  let url: URL;
  try {
    url = new URL(address);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return { result: "address" };
    }
    url.pathname = url.pathname.replace(/\/+$/, "") + "/api/health";
  } catch { return { result: "address" }; }
  const controller = new AbortController();
  let timer: number | undefined;
  try {
    const timeout = new Promise<Probe>(resolve => {
      timer = window.setTimeout(() => {
        resolve({ result: "timeout" });
        controller.abort();
      }, 8000);
    });
    return await Promise.race([timeout, requestHealth(url.href, network, controller.signal)]);
  } catch { return { result: "network" }; }
  finally { window.clearTimeout(timer); }
}

const pending = new WeakSet<FastSync>();
export async function testConnection(plugin: FastSync) {
  if (pending.has(plugin)) return;
  pending.add(plugin);
  const { api, networkLibrary } = plugin.settings;
  try {
    const { result, status } = await probeConnection(api, networkLibrary);
    if (api !== plugin.settings.api || networkLibrary !== plugin.settings.networkLibrary) return;
    const suffix = status === undefined ? "" : " (HTTP " + status + ")";
    showSyncNotice($(`ui.probe.${result}`) + suffix, 6500);
  } finally { pending.delete(plugin); }
}
