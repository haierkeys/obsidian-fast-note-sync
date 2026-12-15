import type { ConnectionTestResult } from "../api/http_api_service";
import { $ } from "../../i18n/lang";

/**
 * 按 HTTP 状态码/网络错误生成测试连接的检查方案
 * Build troubleshooting hints from HTTP status code / network error
 */
function buildHint(result: ConnectionTestResult): string {
  if (result.status === undefined) {
    if (result.error === "missing_api") return $("ui.tools.testHintMissing");
    if (result.error === "timeout") return $("ui.tools.testHintTimeout");
    return $("ui.tools.testHintNetwork");
  }
  if (result.status === 400) return $("ui.tools.testHint400");
  if (result.status === 401) return $("ui.tools.testHint401");
  if (result.status === 403) return $("ui.tools.testHint403");
  if (result.status === 404) return $("ui.tools.testHint404");
  if (result.status === 405) return $("ui.tools.testHint405");
  if (result.status === 429) return $("ui.tools.testHint429");
  if (result.status >= 500) return $("ui.tools.testHint5xx");
  return $("ui.tools.testHintOther");
}

/**
 * 将测试连接结果格式化为用户可读的通知文本
 * Format a connection test result into a user-readable notice message
 */
export function formatConnectionTestMessage(result: ConnectionTestResult): string {
  if (result.ok) {
    const health = result.health || {};
    return $("ui.tools.testSuccess", {
      status: result.status ?? 200,
      version: health.version || "—",
      database: health.database || "—"
    });
  }
  const rawError = result.error || "unknown_error";
  const message = rawError === "missing_api" ? $("ui.tools.testMissingApi") :
    rawError === "timeout" ? $("ui.tools.testTimeoutError") :
    result.code !== undefined ? `HTTP ${result.status ?? "—"} / code ${result.code}: ${rawError}` :
    rawError;
  const hint = buildHint(result);
  if (result.status === undefined) {
    return $("ui.tools.testFailureNetwork", { message, hint });
  }
  return $("ui.tools.testFailure", {
    status: result.status,
    message,
    hint
  });
}
