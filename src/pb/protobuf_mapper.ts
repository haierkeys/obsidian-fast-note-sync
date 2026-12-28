import * as WSAction from "../lib/sync/websocket_action";
import { proto } from "./v1/sync";


/*
 * This module provides mapping and translation between raw JSON DTOs and Protobuf messages.
 * 本模块提供原始 JSON DTO 与 Protobuf 消息之间的映射与互转。
 */

/**
 * Encodes payload into a specific Protobuf binary message depending on the action.
 * 根据动作类型将载荷编码为特定的 Protobuf 二进制消息。
 * @param action Outgoing WebSocket action type / 出站 WebSocket 动作类型
 * @param payload DTO payload object or string to encode / 待编码的 DTO 载荷对象或字符串
 * @returns Encoded Protobuf binary bytes (or UTF-8 JSON bytes on fallback) / 编码后的 Protobuf 二进制字节（降级时为 UTF-8 JSON 字节）
 */
function enSendDataPayload(action: WSAction.WSSendAction, payload: unknown): Uint8Array {
    if (payload === null || payload === undefined) {
        return new Uint8Array(0);
    }
    const properties = payload as Record<string, unknown>;
    switch (action) {
        case WSAction.ClientReceiveInfo: {
            const msg = proto.v1.ClientInfoMessage.create(properties);
            return proto.v1.ClientInfoMessage.encode(msg).finish();
        }
        case WSAction.NoteReceiveSync: {
            const msg = proto.v1.NoteSyncRequest.create(properties);
            return proto.v1.NoteSyncRequest.encode(msg).finish();
        }
        case "NoteCommit":
        case "FileCommit":
        case "SettingCommit":
        case "FolderCommit":
        case WSAction.NoteReceiveModify: {
            const msg = proto.v1.NoteModifyOrCreateRequest.create(properties);
            return proto.v1.NoteModifyOrCreateRequest.encode(msg).finish();
        }
        case "NoteCommitDelete":
        case "NoteCommitRename":
        case "FileCommitDelete":
        case "FileCommitRename":
        case "FolderCommitDelete":
        case "FolderCommitRename":
        case "SettingCommitDelete":
            return proto.v1.StructureCommitRequest.encode(proto.v1.StructureCommitRequest.create(properties)).finish();
        case WSAction.NoteReceiveCheck: {
            const msg = proto.v1.NoteUpdateCheckRequest.create(properties);
            return proto.v1.NoteUpdateCheckRequest.encode(msg).finish();
        }
        case WSAction.NoteReceiveDelete: {
            const msg = proto.v1.NoteDeleteRequest.create(properties);
            return proto.v1.NoteDeleteRequest.encode(msg).finish();
        }
        case WSAction.NoteReceiveRename: {
            const msg = proto.v1.NoteRenameRequest.create(properties);
            return proto.v1.NoteRenameRequest.encode(msg).finish();
        }
        case WSAction.NoteReceiveRePush: {
            const msg = proto.v1.NoteGetRequest.create(properties);
            return proto.v1.NoteGetRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveSync: {
            const msg = proto.v1.FileSyncRequest.create(properties);
            return proto.v1.FileSyncRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveUploadCheck: {
            const msg = proto.v1.FileUploadCheckRequest.create(properties);
            return proto.v1.FileUploadCheckRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveDelete: {
            const msg = proto.v1.FileDeleteRequest.create(properties);
            return proto.v1.FileDeleteRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveRename: {
            const msg = proto.v1.FileRenameRequest.create(properties);
            return proto.v1.FileRenameRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveChunkDownload: {
            const msg = proto.v1.FileChunkDownloadRequest.create(properties);
            return proto.v1.FileChunkDownloadRequest.encode(msg).finish();
        }
        case WSAction.FileReceiveRePush: {
            const msg = proto.v1.FileGetRequest.create(properties);
            return proto.v1.FileGetRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveSync: {
            const msg = proto.v1.SettingSyncRequest.create(properties);
            return proto.v1.SettingSyncRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveModify: {
            const msg = proto.v1.SettingModifyOrCreateRequest.create(properties);
            return proto.v1.SettingModifyOrCreateRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveCheck: {
            const msg = proto.v1.SettingUpdateCheckRequest.create(properties);
            return proto.v1.SettingUpdateCheckRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveDelete: {
            const msg = proto.v1.SettingDeleteRequest.create(properties);
            return proto.v1.SettingDeleteRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveClear: {
            const msg = proto.v1.SettingClearRequest.create(properties);
            return proto.v1.SettingClearRequest.encode(msg).finish();
        }
        case WSAction.SettingReceiveRePush: {
            const msg = proto.v1.SettingGetRequest.create(properties);
            return proto.v1.SettingGetRequest.encode(msg).finish();
        }
        case WSAction.FolderReceiveSync: {
            const msg = proto.v1.FolderSyncRequest.create(properties);
            return proto.v1.FolderSyncRequest.encode(msg).finish();
        }
        case WSAction.FolderReceiveModify: {
            const msg = proto.v1.FolderCreateRequest.create(properties);
            return proto.v1.FolderCreateRequest.encode(msg).finish();
        }
        case WSAction.FolderReceiveDelete: {
            const msg = proto.v1.FolderDeleteRequest.create(properties);
            return proto.v1.FolderDeleteRequest.encode(msg).finish();
        }
        case WSAction.FolderReceiveRename: {
            const msg = proto.v1.FolderRenameRequest.create(properties);
            return proto.v1.FolderRenameRequest.encode(msg).finish();
        }
        case WSAction.FolderSyncPageAck: {
            const msg = proto.v1.FolderSyncPageAckRequest.create(properties);
            return proto.v1.FolderSyncPageAckRequest.encode(msg).finish();
        }
        case WSAction.NoteSyncPageAck: {
            const msg = proto.v1.NoteSyncPageAckRequest.create(properties);
            return proto.v1.NoteSyncPageAckRequest.encode(msg).finish();
        }
        case WSAction.FileSyncPageAck: {
            const msg = proto.v1.FileSyncPageAckRequest.create(properties);
            return proto.v1.FileSyncPageAckRequest.encode(msg).finish();
        }
        case WSAction.SettingSyncPageAck: {
            const msg = proto.v1.SettingSyncPageAckRequest.create(properties);
            return proto.v1.SettingSyncPageAckRequest.encode(msg).finish();
        }
        default: {
            // Fallback to JSON encoding if not supported explicitly in proto definitions
            // 对于 proto 定义中未明确支持的消息，降级使用 JSON 编码
            const jsonStr = typeof payload === "string" ? payload : JSON.stringify(payload);
            return new TextEncoder().encode(jsonStr);
        }
    }
}

/**
 * Decodes a specific Protobuf binary message depending on the action.
 * 根据动作类型解码特定的 Protobuf 二进制消息。
 * @param action Incoming WebSocket action type / 入站 WebSocket 动作类型
 * @param data Raw binary payload bytes / 原始二进制载荷字节
 * @returns Decoded DTO object, or null when empty or unparseable / 解码后的 DTO 对象，为空或解析失败时返回 null
 */
function deReceiveProtobufToDTO(action: WSAction.WSReceiveAction, data: Uint8Array): unknown {
    if (!data || data.length === 0) {
        // In Protobuf3, an all-zero *SyncEndMessage encodes to 0 bytes; return default zero counts instead of null.
        // Protobuf3 中全 0 字段的 *SyncEndMessage 会编码为 0 字节；此处返回默认全 0 计数对象而非 null。
        if (
            action === WSAction.NoteSyncEnd ||
            action === WSAction.FileSyncEnd ||
            action === WSAction.SettingSyncEnd ||
            action === WSAction.FolderSyncEnd
        ) {
            return {
                lastTime: 0,
                needUploadCount: 0,
                needModifyCount: 0,
                needSyncMtimeCount: 0,
                needDeleteCount: 0,
            };
        }
        return null;
    }
    const tryJsonDecode = (): unknown => {
        try {
            const jsonStr = new TextDecoder().decode(data);
            return JSON.parse(jsonStr) as unknown;
        } catch {
            return null;
        }
    };
    switch (action) {
        case WSAction.ClientInfo: {
            try {
                return proto.v1.CheckVersionInfo.toObject(
                    proto.v1.CheckVersionInfo.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncModify: {
            try {
                return proto.v1.NoteSyncModifyMessage.toObject(
                    proto.v1.NoteSyncModifyMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncDelete: {
            try {
                return proto.v1.NoteSyncDeleteMessage.toObject(
                    proto.v1.NoteSyncDeleteMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncRename: {
            try {
                return proto.v1.NoteSyncRenameMessage.toObject(
                    proto.v1.NoteSyncRenameMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncMtime: {
            try {
                return proto.v1.NoteSyncMtimeMessage.toObject(
                    proto.v1.NoteSyncMtimeMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncEnd: {
            try {
                return proto.v1.NoteSyncEndMessage.toObject(
                    proto.v1.NoteSyncEndMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncNeedPush: {
            try {
                return proto.v1.NoteSyncNeedPushMessage.toObject(
                    proto.v1.NoteSyncNeedPushMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "NoteCommitAck":
        case WSAction.NoteModifyAck: {
            try {
                return proto.v1.NoteModifyAckMessage.toObject(
                    proto.v1.NoteModifyAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "NoteCommitRenameAck":
        case WSAction.NoteRenameAck: {
            try {
                return proto.v1.NoteRenameAckMessage.toObject(
                    proto.v1.NoteRenameAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "NoteCommitDeleteAck":
        case WSAction.NoteDeleteAck: {
            try {
                return proto.v1.NoteDeleteAckMessage.toObject(
                    proto.v1.NoteDeleteAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncUpdate: {
            try {
                return proto.v1.FileSyncModifyMessage.toObject(
                    proto.v1.FileSyncModifyMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncDelete: {
            try {
                return proto.v1.FileSyncDeleteMessage.toObject(
                    proto.v1.FileSyncDeleteMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncRename: {
            try {
                return proto.v1.FileSyncRenameMessage.toObject(
                    proto.v1.FileSyncRenameMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncMtime: {
            try {
                return proto.v1.FileSyncMtimeMessage.toObject(
                    proto.v1.FileSyncMtimeMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncEnd: {
            try {
                return proto.v1.FileSyncEndMessage.toObject(
                    proto.v1.FileSyncEndMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileUpload: {
            try {
                const pbObj = proto.v1.FileSyncUploadMessage.toObject(
                    proto.v1.FileSyncUploadMessage.decode(data),
                    { defaults: true, longs: Number }
                ) as proto.v1.FileSyncUploadMessage.$Properties;
                return {
                    path: pbObj.path,
                    pathHash: pbObj.pathHash,
                    sessionId: pbObj.sessionId,
                    chunkSize: pbObj.chunkSize
                };
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncChunkDownload: {
            try {
                const pbObj = proto.v1.FileSyncDownloadMessage.toObject(
                    proto.v1.FileSyncDownloadMessage.decode(data),
                    { defaults: true, longs: Number }
                ) as proto.v1.FileSyncDownloadMessage.$Properties;
                return {
                    path: pbObj.path,
                    contentHash: pbObj.contentHash,
                    ctime: pbObj.ctime,
                    mtime: pbObj.mtime,
                    sessionId: pbObj.sessionId,
                    chunkSize: pbObj.chunkSize,
                    totalChunks: pbObj.totalChunks,
                    size: pbObj.size
                };
            } catch {
                return tryJsonDecode();
            }
        }
        case "FileCommitRenameAck":
        case WSAction.FileRenameAck: {
            try {
                return proto.v1.FileRenameAckMessage.toObject(
                    proto.v1.FileRenameAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "FileCommitAck":
        case WSAction.FileUploadAck: {
            try {
                return proto.v1.FileUploadAckMessage.toObject(
                    proto.v1.FileUploadAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "FileCommitDeleteAck":
        case WSAction.FileDeleteAck: {
            try {
                return proto.v1.FileDeleteAckMessage.toObject(
                    proto.v1.FileDeleteAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncModify: {
            try {
                return proto.v1.SettingSyncModifyMessage.toObject(
                    proto.v1.SettingSyncModifyMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncDelete: {
            try {
                return proto.v1.SettingSyncDeleteMessage.toObject(
                    proto.v1.SettingSyncDeleteMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncMtime: {
            try {
                return proto.v1.SettingSyncMtimeMessage.toObject(
                    proto.v1.SettingSyncMtimeMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncEnd: {
            try {
                return proto.v1.SettingSyncEndMessage.toObject(
                    proto.v1.SettingSyncEndMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncNeedUpload: {
            try {
                return proto.v1.SettingSyncNeedUploadMessage.toObject(
                    proto.v1.SettingSyncNeedUploadMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "SettingCommitAck":
        case WSAction.SettingModifyAck: {
            try {
                return proto.v1.SettingModifyAckMessage.toObject(
                    proto.v1.SettingModifyAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "SettingCommitDeleteAck":
        case WSAction.SettingDeleteAck: {
            try {
                return proto.v1.SettingDeleteAckMessage.toObject(
                    proto.v1.SettingDeleteAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncClear: {
            return null;
        }
        case WSAction.FolderSyncModify: {
            try {
                return proto.v1.FolderSyncModifyMessage.toObject(
                    proto.v1.FolderSyncModifyMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FolderSyncDelete: {
            try {
                return proto.v1.FolderSyncDeleteMessage.toObject(
                    proto.v1.FolderSyncDeleteMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FolderSyncRename: {
            try {
                return proto.v1.FolderSyncRenameMessage.toObject(
                    proto.v1.FolderSyncRenameMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FolderSyncEnd: {
            try {
                return proto.v1.FolderSyncEndMessage.toObject(
                    proto.v1.FolderSyncEndMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "FolderCommitAck":
        case WSAction.FolderModifyAck: {
            try {
                return proto.v1.FolderModifyAckMessage.toObject(
                    proto.v1.FolderModifyAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "FolderCommitDeleteAck":
        case WSAction.FolderDeleteAck: {
            try {
                return proto.v1.FolderDeleteAckMessage.toObject(
                    proto.v1.FolderDeleteAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case "FolderCommitRenameAck":
        case WSAction.FolderRenameAck: {
            try {
                return proto.v1.FolderRenameAckMessage.toObject(
                    proto.v1.FolderRenameAckMessage.decode(data),
                    { defaults: true, longs: Number }
                );
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.NoteSyncPage: {
            try {
                const pbObj = proto.v1.NoteSyncPageMessage.decode(data);
                return proto.v1.NoteSyncPageMessage.toObject(pbObj, { defaults: true, longs: Number });
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FileSyncPage: {
            try {
                const pbObj = proto.v1.FileSyncPageMessage.decode(data);
                return proto.v1.FileSyncPageMessage.toObject(pbObj, { defaults: true, longs: Number });
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.SettingSyncPage: {
            try {
                const pbObj = proto.v1.SettingSyncPageMessage.decode(data);
                return proto.v1.SettingSyncPageMessage.toObject(pbObj, { defaults: true, longs: Number });
            } catch {
                return tryJsonDecode();
            }
        }
        case WSAction.FolderSyncPage: {
            try {
                const pbObj = proto.v1.FolderSyncPageMessage.decode(data);
                return proto.v1.FolderSyncPageMessage.toObject(pbObj, { defaults: true, longs: Number });
            } catch {
                return tryJsonDecode();
            }
        }
        default:
            // Fallback to JSON decoding if not supported explicitly in proto definitions
            // 对于 proto 定义中未明确支持的消息，降级使用 JSON 解码
            return tryJsonDecode();
    }
}

/**
 * Encodes a DTO and action into a complete WSMessage Protobuf packet for sending.
 * 将 DTO 与动作编码为完整的 WSMessage Protobuf 报文以供发送。
 * @param action Outgoing WebSocket action type / 出站 WebSocket 动作类型
 * @param payload DTO payload to embed in the packet / 要封装进报文的 DTO 载荷
 * @returns Serialized WSMessage Protobuf bytes / 序列化后的 WSMessage Protobuf 字节
 * @example
 * ```ts
 * const bytes = enSendDTOToProtobuf("NoteReceiveSync", { vault: "MyVault" });
 * ```
 */
export function enSendDTOToProtobuf(action: WSAction.WSSendAction, payload: unknown): Uint8Array {
    const innerBytes = enSendDataPayload(action, payload);
    const wsMsg = proto.v1.WSMessage.create({
        type: action,
        data: innerBytes
    });
    return proto.v1.WSMessage.encode(wsMsg).finish();
}

export interface DeserializedWSResponse {
    action: WSAction.WSReceiveAction;
    code: number;
    status: boolean;
    message: string;
    data: unknown;
    details: string;
    vault: string;
    context: string;
    // WSResponse envelope pageIndex, wire value is 1-based: 0/undefined=non-paginated message,
    // n>0=download page n-1. Passed through raw here; the 1-based->0-based conversion is done in
    // one place, websocket_manager.ts (see its comment).
    // WSResponse 信封 pageIndex，线上值为 1-based：0/undefined=非分页消息，n>0=下载第 n-1 页。
    // 原始值在此透传，1-based→0-based 的转换统一在 websocket_manager.ts 做（见其注释）。
    pageIndex: number;
}

/**
 * Unpacks the outer WSMessage packet and decodes the inner response payload.
 * 解包最外层 WSMessage 报文并解码内层响应数据。
 * @param data Raw binary WSMessage packet received from the server / 从服务端收到的原始 WSMessage 二进制报文
 * @returns Deserialized response envelope with decoded DTO payload / 包含已解码 DTO 载荷的反序列化响应信封
 * @example
 * ```ts
 * const response = deReceivePacket(new Uint8Array(event.data));
 * ```
 */
export function deReceivePacket(data: Uint8Array): DeserializedWSResponse {
    const wsMsg = proto.v1.WSMessage.decode(data);
    const action: WSAction.WSReceiveAction = wsMsg.type || "";

    const wsResp = proto.v1.WSResponse.decode(wsMsg.data);

    // Failure frames carry structured JSON, even when the successful ACK uses a binary DTO.
    const dtoData = deReceiveProtobufToDTO(wsResp.status ? action : "", wsResp.data);

    return {
        action: action,
        code: wsResp.code || 0,
        status: wsResp.status || false,
        message: wsResp.message || "",
        data: dtoData,
        details: wsResp.details || "",
        vault: wsResp.vault || "",
        context: wsResp.context || "",
        pageIndex: wsResp.pageIndex || 0
    };
}
