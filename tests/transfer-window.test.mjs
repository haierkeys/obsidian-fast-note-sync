import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
const mod = {};
const src = readFileSync("src/lib/sync/download_window.ts","utf8");
new Function("exports",ts.transpile(src,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}))(mod);
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test("credit window grows on clean writes, shrinks on storage pressure, stops on cancellation",async()=>{
  const sent=[];
  let pressure=false;
  const w=new mod.DownloadWindow(200,1,false,async()=>undefined,i=>{sent.push(i);return true;},assert.fail,()=>pressure);
  await w.pump();
  assert.deepEqual(sent,[0,1]);
  w.resolve(1,new ArrayBuffer(1));w.committed(1,1);await tick();
  w.resolve(0,new ArrayBuffer(1));w.committed(0,1);await tick();
  assert.equal(sent.length,4);
  for (const i of [2,3,4]) { w.resolve(i,new ArrayBuffer(1)); w.committed(i,1); await tick(); }
  assert.equal(sent.length,8);
  pressure=true;
  for(const i of [5,6]){w.resolve(i,new ArrayBuffer(1));w.committed(i,180);await tick();}
  assert.equal(sent.length,8);
  assert.throws(()=>w.resolve(7,new ArrayBuffer(0)));
  w.stop();await w.pump();
  assert.equal(sent.length,8);
});

