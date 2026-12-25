import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";

const noop = () => undefined;

const { formatAuthorizationError } = loadTsModule("src/lib/sync/websocket_manager.ts", {
  mocks: {
    obsidian: { moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }), Platform: {}, normalizePath: (p) => p },
    "./operator_file": {
      handleFileChunkDownload: noop,
      BINARY_PREFIX_FILE_SYNC: "fs",
      clearUploadQueue: noop,
      receiveFileUploadSessionNotFound: noop,
    },
    "../utils/helpers": {
      dump: noop,
      addRandomParam: (value) => value,
      showSyncNotice: noop,
      getPluginDir: () => "",
      hashContent: (value) => String(value),
      safeStringify: (value) => {
        if (value === null) return "null";
        if (value === undefined) return "undefined";
        if (typeof value === "object" || typeof value === "function") {
          try {
            return JSON.stringify(value);
          } catch {
            return "[Unserializable]";
          }
        }
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "symbol" || typeof value === "bigint") {
          return String(value);
        }
        return "";
      },
    },
    "../../pb/protobuf_mapper": {
      enSendDTOToProtobuf: noop,
      deReceivePacket: noop,
    },
    "./operator": {
      receiveOperators: {},
      startupSync: noop,
      startupFullSync: noop,
      settleAllBatchSendSessionsOnClose: noop,
    },
    "./empty_note_probe": {
      clearEmptyNoteProbes: noop,
      releaseEmptyNoteProbe: noop,
      isEmptyNoteProbePending: () => false,
    },
    "./conflict_manager": { safeWriteConflictBackups: noop, markConflictPath: noop },
    "./sync_runtime": { getSyncRuntime: () => ({ onDisconnect: noop }) },
    "./operator_note": { cleanupNoteUploadGuards: noop },
    "./operator_config": { cleanupConfigUploadSnapshots: noop },
    "./sync_log_manager": { SyncLogManager: { getInstance: () => ({ logReceivedMessage: noop, logSentMessage: noop }) } },
    "./websocket_action": {},
    "./websocket_client": { WebSocketClient: class {} },
    "../utils/types": { CLIENT_TYPE: "obsidian" },
    "../../i18n/lang": { $: (key) => key },
  },
});

assert.equal(typeof formatAuthorizationError, "function");

const missingMessage = formatAuthorizationError({ code: 308 });
assert.match(missingMessage, /Code=308/);
assert.match(missingMessage, /Session expired or token has been revoked/);
assert.match(missingMessage, /Please re-import the API configuration/);
assert.doesNotMatch(missingMessage, /undefined/);

const rotated = formatAuthorizationError({ code: 308, details: ["Token has been rotated"] });
assert.match(rotated, /Details=Token has been rotated/);
assert.match(rotated, /Please re-import the API configuration/);

const scopeRestricted = formatAuthorizationError({ code: 315, message: undefined, details: "Permission denied: Handshake" });
assert.match(scopeRestricted, /Authorization token scope is restricted/);
assert.match(scopeRestricted, /Details=Permission denied: Handshake/);
