import assert from "node:assert/strict";
import { logRows, logFilterCounts, isFailedLog, summaryStatusTone, groupAutomatic, pinRealtimeGroup, REALTIME_ONLINE_GROUP_ID, countSyncedFiles } from "../src/lib/ui/log_rows.ts";

assert.deepEqual(logFilterCounts({}), { category: 0, behavior: 0, type: 0, total: 0 });
assert.deepEqual(logFilterCounts({ category: "file", behavior: "upload", onlyFailed: true }),
    { category: 1, behavior: 1, type: 0, total: 3 });
assert.deepEqual(logFilterCounts({ category: "all", behavior: "upload", type: "info" }),
    { category: 0, behavior: 1, type: 1, total: 2 });
assert.deepEqual(logFilterCounts({ category: "note", behavior: "all", type: "all", onlyAbnormal: true }),
    { category: 1, behavior: 0, type: 0, total: 2 });

const start = { id:"1", timestamp:1, vault:"A", path:"doc.json", clientName:"Debian Linux",
    type:"send", action:"FileUpload", status:"success", progress:100 };
const ack = { id:"2", timestamp:2, vault:"A", path:"doc.json", type:"receive", action:"FileUploadAck", status:"success" };
const raw = [ack, start];
assert.deepEqual(logRows(raw, false), [{...ack, id:"1", timestamp:1, clientName:"Debian Linux"}]);
assert.equal(logRows(raw,true), raw);
assert.equal(logRows([{...ack,vault:"B"},start],false).length,2);
assert.equal(logRows([{...ack,path:"other.json"},start],false).length,2);
assert.equal(logRows([{...ack,status:"error"},start],false)[0].status,"error");
assert.equal(logRows([ack,{...start,status:"error"}],false).length,2);
assert.deepEqual(logRows([{...ack,id:"4"},{...start,id:"3"},ack,start],false).map(r=>r.id),["3","1"]);
assert.equal(logRows([{...ack,action:"NoteModifyAck"},{...start,action:"NoteModify"}],false).length,1);
assert.equal(logRows([{...ack,action:"NoteModifyAck"},{...start,action:"NoteModify",type:"receive"}],false).length,2);
assert.equal(logRows([{...start,status:"pending",progress:45}],false)[0].progress,45);
assert.equal(isFailedLog({ id: "c1", timestamp: 1, type: "receive", action: "ConfigModifyConflict", category: "config", status: "cancelled" }), true);
assert.equal(isFailedLog({ id: "c2", timestamp: 1, type: "receive", action: "ConfigModifyConflict", category: "config", status: "warning" }), true);
assert.equal(isFailedLog({ id: "c3", timestamp: 1, type: "receive", action: "ConfigModifyConflict", category: "config", status: "success" }), false);
assert.equal(summaryStatusTone({ id: "s1", timestamp: 1, type: "info", action: "SyncSummary", category: "summary", status: "error" }, { failed: 2 }), "failed");
assert.equal(summaryStatusTone({ id: "s2", timestamp: 1, type: "info", action: "SyncSummary", category: "summary", status: "cancelled" }, {}), "warning");
assert.equal(summaryStatusTone({ id: "s3", timestamp: 1, type: "info", action: "SyncSummary", category: "summary", status: "success" }, {}), "info");
console.log("Log row checks passed");

const auto = {...start,automatic:true};
const error = {...auto,id:"err",status:"error"};
const manual = {...start,id:"manual",automatic:false};
const rows = groupAutomatic([auto,error,{...auto,id:"b"},manual,{...auto,id:"c"}]);
assert.deepEqual(rows.map(r=>r.entries?.length??r.id),[2,"err","manual",1]);
// Successful config sync downloads & mtime updates remain visible in normal mode;
// SettingSyncNeedUpload prompts stay hidden because SettingModify/Ack follows them.
const configDownload = { id:"cfg1", timestamp:3, vault:"A", path:".obsidian/app.json", type:"receive", action:"SettingSyncModify", category:"config", status:"success" };
const configMtime = { ...configDownload, id:"cfg2", action:"SettingSyncMtime" };
const configPrompt = { ...configDownload, id:"cfg3", action:"SettingSyncNeedUpload" };
assert.equal(logRows([configDownload], false).length, 1);
assert.equal(logRows([configDownload], false)[0].action, "SettingSyncModify");
assert.equal(logRows([configMtime], false).length, 1);
assert.equal(logRows([configPrompt], false).length, 0);
assert.equal(logRows([configPrompt], true).length, 1);
assert.equal(logRows([{ ...configPrompt, status:"error" }], false).length, 1);
assert.equal(logRows([{ ...error, action:"SettingSyncModify" }], false).length, 1);

// pinRealtimeGroup merges online status into top automatic group, or prepends a pinned empty block
assert.deepEqual(pinRealtimeGroup(rows, false), rows);
const pinnedAuto = pinRealtimeGroup(rows, true);
assert.equal(pinnedAuto.length, rows.length);
assert.equal(pinnedAuto[0].realtimeOnline, true);
assert.equal(pinnedAuto[0].entries?.length, 2);
assert.equal(pinnedAuto[1].realtimeOnline, undefined);

const pinnedWhenManualTop = pinRealtimeGroup([manual], true);
assert.equal(pinnedWhenManualTop.length, 2);
assert.equal(pinnedWhenManualTop[0].id, REALTIME_ONLINE_GROUP_ID);
assert.equal(pinnedWhenManualTop[0].realtimeOnline, true);
assert.deepEqual(pinnedWhenManualTop[0].entries, []);
assert.equal(pinnedWhenManualTop[1].id, "manual");

const pinnedWhenEmpty = pinRealtimeGroup([], true);
assert.equal(pinnedWhenEmpty.length, 1);
assert.equal(pinnedWhenEmpty[0].id, REALTIME_ONLINE_GROUP_ID);
assert.equal(pinnedWhenEmpty[0].realtimeOnline, true);
assert.deepEqual(pinnedWhenEmpty[0].entries, []);

// File-count helpers: count distinct synced files rather than protocol/chunk/summary blocks
const mixedLogs = [
  { id: "p1", timestamp: 10, vault: "A", type: "info", action: "VaultScanning_incremental", category: "other", status: "success" },
  { id: "p2", timestamp: 11, vault: "A", type: "send", action: "FolderSync_incremental", category: "folder", status: "success" },
  { id: "p3", timestamp: 12, vault: "A", type: "receive", action: "NoteSyncEnd_incremental", category: "note", status: "success" },
  { id: "p4", timestamp: 13, vault: "A", type: "info", action: "SyncSummary", category: "summary", status: "success", message: "{\"note\":{\"upload\":5,\"modify\":2}}" },
  { id: "f1a", timestamp: 14, vault: "A", path: "notes/a.md", type: "send", action: "NoteModify", category: "note", status: "success" },
  { id: "f1b", timestamp: 15, vault: "A", path: "notes/a.md", type: "receive", action: "NoteModifyAck", category: "note", status: "success" },
  { id: "f2", timestamp: 16, vault: "A", path: "assets/pic.png", type: "receive", action: "FileDownload", category: "attachment", status: "success" },
  { id: "f2dup", timestamp: 17, vault: "A", path: "assets/pic.png", type: "receive", action: "FileDownload", category: "attachment", status: "success" },
  { id: "f3", timestamp: 18, vault: "A", path: ".obsidian/app.json", type: "receive", action: "ConfigAppliedLive", category: "config", status: "success" },
  { id: "f4", timestamp: 19, vault: "B", path: "other/b.md", type: "send", action: "NoteModify", category: "note", status: "success" },
];
assert.equal(countSyncedFiles(mixedLogs), 4);
