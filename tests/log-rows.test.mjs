import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/lib/ui/log_rows.ts"], bundle: true, write: false, format: "esm" });
const { logRows } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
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
console.log("Log row checks passed");
