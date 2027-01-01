import test from "node:test";
import {readFile} from "node:fs/promises";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({resolve(specifier,context,next){
  if(specifier==="./snapshotService" && context.parentURL?.endsWith("/distributionService.ts")){
    return {url:"data:text/javascript,export async function readProductionRows(){return []} export async function readReleaseSnapshotDataset(){return globalThis.fixtureReleaseSnapshot ? {rows:globalThis.fixtureReleaseSnapshot,baseVersion:'fixture-hosted',hosted:!globalThis.fixtureMigration,checkedAt:'2026-12-31T00:00:00Z',publishedRowCount:0} : null}",shortCircuit:true};
  }
  return next(specifier,context);
}});
const {loadBrianReleaseRecords,loadSynchronizedReleaseRecords,loadDistributionRecords,loadReleaseDashboardRows,loadReleaseDashboardData}=await import("../src/services/distributionService.ts");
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

test("dashboard, query and distribution consume authoritative release snapshot instead of the embedded release file",async()=>{
  const published={...row,TableID:"new-release",FlatRowID:"new-release","Release Event":"new-event","Release Count":50,ReleaseDate:"2026-12-31"};
  const unmapped={...published,TableID:"unmapped",FlatRowID:"unmapped",Latitude:null,Longitude:null};
  globalThis.fixtureReleaseSnapshot=[published,unmapped];
  const count=calls.filter(x=>x===release).length;
  assert.deepEqual((await loadBrianReleaseRecords()).map(r=>r.id),["new-release"]);
  assert.deepEqual((await loadSynchronizedReleaseRecords()).map(r=>r.id),["new-release"]);
  assert.ok((await loadDistributionRecords()).some(r=>r.id==="new-release"));
  assert.ok(!(await loadDistributionRecords()).some(r=>r.id==="release"));
  const dashboard=await loadReleaseDashboardRows();
  assert.equal(dashboard.synchronized,true);assert.equal(dashboard.rows.length,2);
  assert.equal(calls.filter(x=>x===release).length,count);
  delete globalThis.fixtureReleaseSnapshot;
});

test("historical snapshot totals include unmapped releases; map points alone reproduce the previous dashboard",async()=>{
  const historical=JSON.parse(await readFile(new URL("../public/data/distributions/observations/release-output/part-0001.json",import.meta.url),"utf8"));
  globalThis.fixtureReleaseSnapshot=historical;
  try {
    const view=await loadReleaseDashboardData();
    const {summary,topSpecies,rowCount,mappedRowCount,unmappedRowCount,unmappedMussels}=view.analytics;
    assert.equal(view.synchronized,true);
    assert.equal(view.hosted,true);
    assert.equal(view.baseVersion,"fixture-hosted");
    assert.equal(rowCount,1795);
    assert.equal(mappedRowCount,1599);
    assert.equal(unmappedRowCount,196);
    assert.equal(unmappedMussels,703610);
    assert.deepEqual(summary,{releasesCompleted:1795,releaseLocations:384,speciesPropagated:52,musselsPropagated:1990601,highestPropagatedSpecies:"Utterbackiana implicata"});
    assert.deepEqual(topSpecies[0],{label:"Utterbackiana implicata",value:458803});
    assert.deepEqual(topSpecies[2],{label:"Lampsilis pectorosa",value:186032});
    const mappedTotals = new Map();
    for (const record of view.records) {
      const name=record.raw.ScientificName, count=record.raw["Release Count"];
      mappedTotals.set(name,(mappedTotals.get(name)??0)+count);
    }
    assert.equal([...mappedTotals.values()].reduce((a,b)=>a+b,0),1286991);
    assert.equal([...mappedTotals].sort((a,b)=>b[1]-a[1])[0][0],"Lampsilis pectorosa");
    assert.equal(historical.filter(row=>row.ReleaseLatitude===0 && row.ReleaseLongitude===0).length,193);
    assert.equal(new Set(historical.map(row=>row.FlatRowID)).size,1795);
    assert.equal(new Set(historical.map(row=>row["Release Event"])).size,1795);
  } finally { delete globalThis.fixtureReleaseSnapshot; }
});

test("release queries reject absent and migration-only snapshots, even with a cached static baseline",async()=>{
  const count=calls.length;
  await assert.rejects(loadSynchronizedReleaseRecords(),/not been synchronized/);
  globalThis.fixtureReleaseSnapshot=[row];
  globalThis.fixtureMigration=true;
  try {await assert.rejects(loadSynchronizedReleaseRecords(),/not been synchronized/);}
  finally {delete globalThis.fixtureMigration;delete globalThis.fixtureReleaseSnapshot;}
  assert.equal(calls.length,count);
});
test("release query reads current published batches using stable flat row identities",async()=>{
  const raw={...row,CollectionID:"same-event","Release Date":"2026-12-31","Affiliated Projects":"Project A; Project B"};
  const count=calls.filter(x=>x===release).length;
  globalThis.fixtureReleaseSnapshot=[{...raw,FlatRowID:"old"}];
  try{
    assert.deepEqual((await loadSynchronizedReleaseRecords()).map(r=>r.id),["old"]);
    globalThis.fixtureReleaseSnapshot=[...globalThis.fixtureReleaseSnapshot,{...raw,FlatRowID:"published"}];
    const next=await loadSynchronizedReleaseRecords();
    assert.deepEqual(next.map(r=>r.id),["old","published"]);
    assert.equal(next[1].project,"Project A; Project B");
    assert.ok(next[1].surveyDate.includes("2026"));
    assert.equal(calls.filter(x=>x===release).length,count);
  }finally{delete globalThis.fixtureReleaseSnapshot;}
});
