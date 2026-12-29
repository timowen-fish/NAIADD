import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({resolve(specifier,context,next){
  if(specifier==="./snapshotService" && context.parentURL?.endsWith("/distributionService.ts")){
    return {url:"data:text/javascript,export async function readProductionRows(){return []}",shortCircuit:true};
  }
  return next(specifier,context);
}});
const {loadBrianReleaseRecords,loadDistributionRecords}=await import("../src/services/distributionService.ts");
const prefix="/data/distributions/";
const manifest=prefix+"observations/manifest.json", species=prefix+"lookups/species-reference.json";
const release=prefix+"observations/release/part.json", history=prefix+"observations/history/part.json";
const calls=[];
const row={BOVA:"123",ScientificName:"Test mussel",Latitude:37.5,Longitude:-78.5};
let failRelease=true;
globalThis.fetch=async url=>{
  calls.push(url);
  if(url===manifest)return Response.json({version:3,datasets:[
    {dataset:"VAFWIS",sourceFile:"VAFWIS.rds",files:["history/part.json"]},
    {dataset:"BrianReleaseDatabase",sourceFile:"Release.accdb",files:["release/part.json"]},
  ]});
  if(url===species)return Response.json([{BOVA:"123",ScientificName:"Test mussel"}]);
  if(url===release)return failRelease?new Response("",{status:503}):Response.json([{...row,CollectionID:"release"}]);
  if(url===history)return Response.json([{...row,CollectionID:"history"}]);
  throw new Error("Unexpected fetch: "+url);
};
test("dashboard loads only release data; interrupted fetch retries; all views share its cache",async()=>{
  await assert.rejects(loadBrianReleaseRecords(),/503/);
  failRelease=false;
  const [a,b]=await Promise.all([loadBrianReleaseRecords(),loadBrianReleaseRecords()]);
  assert.equal(a.length,1); assert.deepEqual(a,b);
  assert.equal(a[0].datasetGroup,"Brian Release Database");
  assert.ok(!calls.includes(history));assert.equal(calls.filter(x=>x===manifest).length,1);
  assert.equal(calls.filter(x=>x===release).length,2);assert.equal(calls.filter(x=>x===species).length,1);
  const all=await loadDistributionRecords();
  assert.equal(all.length,2);assert.equal(calls.filter(x=>x===release).length,2);
  assert.equal(calls.filter(x=>x===history).length,1);
  assert.ok(calls.every(x=>!x.includes("?")));
});
