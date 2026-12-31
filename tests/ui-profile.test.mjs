import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/lib/settings/ui_profile.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
}}).outputText, {exports});
const {UiProfile,encodeUi,decodeUi}=exports;
const defaults = () => ({
  isShowNotice:true,showShareIcon:true,showUpgradeBadge:false,showVersionInfo:false,
  showSyncIndicator:false,desktopStatusIconPosition:"hidden",mobileStatusDotPosition:"menu-bar", mobileToastTop:110,showConcurrencyIndicator:true,
  apiToken:"private", api:"private", syncEnabled:true, floatingAction:"sync",
});
function device() {
  const settings=defaults(), ui=new UiProfile();
  const disk={raw:null,writes:0,exists:async()=>disk.raw!==null,read:async()=>disk.raw,
    write:async(_,raw)=>{disk.raw=raw; disk.writes++}};
  const load=(initial=false)=>ui.load(disk,"profile",settings,initial);
  const save=value=>ui.save(disk,"profile",settings,()=>{},value);
  return {settings,ui,disk,load,save};
}
test("new device does not seed a profile, applies incoming settings, uploads edits and restores local on disable",async()=>{
  const a=device(), b=device();
  a.settings.mobileStatusDotPosition="bottom-left";
  await a.save(true);
  await b.load(true);
  await b.save();
  assert.equal(b.disk.writes,0);
  b.disk.raw=a.disk.raw;
  await b.load();
  assert.equal(b.settings.mobileStatusDotPosition,"bottom-left");
  await b.save();
  assert.equal(b.disk.writes,0);
  b.settings.showVersionInfo=true;
  await b.save();
  assert.equal(b.ui.localSettings.showVersionInfo,false);
  a.disk.raw=b.disk.raw;
  await a.load();
  assert.equal(a.settings.showVersionInfo,true);
  await a.save(false);
  assert.equal(a.settings.showVersionInfo,false);
  b.disk.raw=a.disk.raw;
  await b.load();
  assert.equal(b.settings.mobileStatusDotPosition,"menu-bar");
  assert.equal(b.ui.enabled,false);
});
test("restart loads an existing profile and stale writes cannot replace incoming configuration",async()=>{
  const a=device();
  a.disk.raw=encodeUi({...defaults(),mobileToastTop:50});
  await a.load(true);
  assert.equal(a.settings.mobileToastTop,50);
  a.settings.mobileToastTop=60;
  a.disk.raw=encodeUi({...defaults(),mobileToastTop:70});
  await assert.rejects(a.save());
  await a.load();
  assert.equal(a.settings.mobileToastTop,70);
  a.disk.raw=null;
  await a.load();
  assert.equal(a.settings.mobileToastTop,110);
});
test("clipboard excludes secrets and actions, ignores unexpected keys and rejects invalid data",()=>{
  const text=encodeUi(defaults());
  assert.doesNotMatch(text,/private|apiToken|syncEnabled|floatingAction/);
  const obj=JSON.parse(text);
  Object.assign(obj.profile,{apiToken:"evil",syncEnabled:false,floatingAction:"pushFull"});
  assert.equal(encodeUi(decodeUi(JSON.stringify(obj))),text);
  obj.profile.desktopStatusIconPosition="menu-bar";
  assert.throws(()=>decodeUi(JSON.stringify(obj)));
  assert.throws(()=>decodeUi("{}"));
});
