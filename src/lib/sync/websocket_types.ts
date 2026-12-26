/**
 * Structured WebSocket message envelope & type guard.
 * WebSocket 结构化消息信封定义与类型守卫。
 */
export interface StructuredMessageData {
  receipt?: string;
  code: number;
  status?: boolean;
  message?: string;
  details?: string;
  data?: Record<string, unknown> | null;
  vault?: string;
  // Current sync context.
  // 当前同步上下文。
  context?: string;
  // WSResponse envelope pageIndex, wire value is 1-based: 0/undefined=non-paginated message,
  // n>0=download page n-1 (design §4.3; this supersedes design §2.4's original assumption per
  // user clarification). JSON mode carries it naturally as a top-level key; pb mode passes it
  // through via protobuf_mapper.ts's deReceivePacket. The 1-based->0-based conversion happens in
  // exactly one place: WebSocketMessageFilter.
  // WSResponse 信封 pageIndex，线上值 1-based：0/undefined=非分页消息，n>0=下载第 n-1 页（设计稿 §4.3，
  // 用户澄清覆盖设计稿 §2.4 的旧假设）。JSON 模式下该字段随服务端顶层 JSON 天然携带；pb 模式由
  // protobuf_mapper.ts 的 deReceivePacket 透传。1-based->0-based 转换统一在 WebSocketMessageFilter 做。
  pageIndex?: number;
}

/**
 * Checks whether an unknown payload conforms to StructuredMessageData.
 * 判断未知载荷是否符合 StructuredMessageData 结构。
 * @param obj Unknown value to validate / 待校验的未知对象
 * @returns True if obj is a StructuredMessageData envelope / 若符合 StructuredMessageData 信封结构则返回 true
 */
export function isStructuredMessageData(obj: unknown): obj is StructuredMessageData {
  if (typeof obj !== "object" || obj === null) {
    return false;
  }
  const record = obj as Record<string, unknown>;
  return typeof record.code === "number";
}
