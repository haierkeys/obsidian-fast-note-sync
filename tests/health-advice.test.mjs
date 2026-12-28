import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";
const { HealthAdvice } = loadTsModule("src/lib/api/health_advice.ts");
const advice = new HealthAdvice();
const check = (base, data, expected) => assert.deepEqual([...advice.read(base, data)], expected);
const risk = { integrity: { status:"risk", events:[{id:"1",type:"unclean_shutdown"}] },
  resourceHints:{cpuLimited:true} };
check("a", {}, []);
check("a", { resourceHints:{cpuLimited:"false"} }, []);
check("a", risk, ["shutdown", "resources"]);
check("a", risk, []);
check("b", risk, ["shutdown", "resources"]);
check("b", {integrity:{status:"risk",events:[{id:"2",message:"untrusted"}]}}, ["integrity"]);
check("b", {integrity:{status:"unknown",available:false}}, []);
check("c", {integrity:{status:"risk",events:[{id:"",type:"unclean_shutdown"}]}}, ["shutdown"]);
check("c", {integrity:{status:"risk",events:[{id:"",type:"unclean_shutdown"}]}}, []);
check("c", {integrity:{status:"healthy",events:[]}}, []);
check("c", {integrity:{status:"risk",events:[{id:"",type:"unclean_shutdown"}]}}, ["shutdown"]);
