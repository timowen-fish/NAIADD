import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {registerHooks} from "node:module";
import {releaseRowsToSites,collectPrivateSites} from "../src/services/siteIndexModel.ts";
const site=id=>({SiteID:id,SiteName:id,Waterbody:"River",DownstreamLat:37.5,DownstreamLong:-78.5});
const release=id=>({SiteID:id,"Release Site Location":id,"Release River":"Release River",ReleaseLatitude:37.5,ReleaseLongitude:-78.5,"Release County":"County"});
const draft=(id,kind,ownerUid="u")=>({ownerUid,recordKind:kind,specimenFormType:kind==="release"?"release_batch":null,location:site(id)});
const sub=(id,kind,ownerUid="u",status="Queued")=>({metadata:{ownerUid,submissionId:id,recordKind:kind,specimenFormType:kind==="release"?"release_batch":"standard_mussel",status},payload:{location:site(id)},processing:{businessStatus:status}});
const delivery=(id,kind,uid="u")=>({id,uid,submission:sub(id,kind,uid)});
const f={revision:"r1",hosted:true,survey:[site("survey")],release:[release("release")],registered:[site("legacy-registration"),{...site("release-registration"),recordKind:"release"}],drafts:[draft("survey-draft","survey"),draft("release-draft","release"),draft("other","release","foreign")],deliveries:[delivery("survey-pending","survey"),delivery("release-pending","release")],history:[sub("release-history","release")],disk:new Map(),surveyReads:0,releaseReads:0};
globalThis.siteFixture=f;
const stubs=new Map([
 ["../firebase",'export const auth={currentUser:null};'],
 ["./snapshotService",'const f=globalThis.siteFixture;export const getProductionRevision=()=>f.revision;export const productionRevisionFromMetadata=m=>m.revision;export async function readProductionDataset(){f.surveyReads++;return {rows:f.survey,meta:{revision:f.revision},overlay:{registeredSites:f.registered}}}export async function readReleaseSnapshotDataset(){f.releaseReads++;return f.hosted?{hosted:true,rows:f.release,productionRevision:f.revision}:null}export async function syncSnapshotIfNeeded(){}'],
 ["./surveySessionService",'export async function initializeSurveyStorage(){} export const listSurveyDrafts=()=>globalThis.siteFixture.drafts;'],
 ["./submissionDeliveryStore",'export async function listLocalDeliveries(){return globalThis.siteFixture.deliveries} export async function readHistory(){return {records:globalThis.siteFixture.history}} export async function restoreHelperDeliveries(){}'],
 ["./submissionService",'export async function loadSubmissionHistory(){return {records:globalThis.siteFixture.history}}'],
 ["./siteIndexCache",'const f=globalThis.siteFixture;export async function readSiteIndex(key,legacy,valid){const v=f.disk.get(key);return valid(v)?v:undefined}export async function writeSiteIndex(key,v){f.disk.set(key,v)}'],
]);
registerHooks({resolve(specifier,context,next){
  if(context.parentURL?.includes("/siteService.ts")&&stubs.has(specifier))
    return {url:"data:text/javascript,"+encodeURIComponent(stubs.get(specifier)),shortCircuit:true};
  if(specifier.startsWith(".")&&!/\.(?:ts|mjs|js)(?:\?|$)/.test(specifier))return next(specifier+".ts",context);
  return next(specifier,context);
}});
Object.defineProperty(globalThis,"navigator",{value:{onLine:false},configurable:true});
globalThis.localStorage={getItem:()=>null};
const {getSiteIndex}=await import("../src/services/siteService.ts");
test("survey and release have isolated published/local site indexes and caches, including offline",async()=>{
  const [survey,releases]=await Promise.all([getSiteIndex("u",false,"survey"),getSiteIndex("u",false,"release")]);
  assert.deepEqual(survey.sites.map(s=>s.SiteID).sort(),["legacy-registration","survey","survey-draft","survey-pending"]);
  assert.deepEqual(releases.sites.map(s=>s.SiteID).sort(),["release","release-draft","release-history","release-pending"]);
  assert.equal(survey.publishedCount,1);assert.equal(releases.publishedCount,1);
  assert.equal(f.disk.size,2);assert.equal(f.surveyReads,1);assert.equal(f.releaseReads,1);
  await getSiteIndex("u",false,"release");assert.equal(f.releaseReads,1);assert.equal(f.surveyReads,1);
  f.release.push(release("newly-published"));f.revision="r2";
  const updated=await getSiteIndex("u",false,"release");
  assert.ok(updated.sites.some(s=>s.SiteID==="newly-published"));
  assert.equal(updated.publishedCount,2);assert.equal(f.surveyReads,1);
  f.hosted=false;f.revision="r3";
  const retained=await getSiteIndex("u",false,"release");
  assert.ok(retained.warnings.some(w=>w.includes("previous site index")));
  assert.ok(retained.sites.every(s=>!s.SiteID.startsWith("survey")));
  f.disk.clear();
  const fresh=await import("../src/services/siteService.ts?fresh");
  const absent=await fresh.getSiteIndex("u",false,"release");
  assert.equal(absent.publishedCount,0);
  assert.deepEqual(absent.sites.map(s=>s.SiteID).sort(),["release-draft","release-history","release-pending"]);
});
test("published release sites preserve explicit SiteID and stable historical IDs, and reject invalid coordinates",()=>{
  const historic={...release("old"),SiteID:undefined};
  const rows=[historic,{...historic,"Release Count":99},release("published-id"),{...release("published-id"),"Release Count":9},{...release("invalid"),ReleaseLatitude:0}];
  const sites=releaseRowsToSites(rows);
  assert.equal(sites.length,2);
  assert.equal(sites[0].SiteID,releaseRowsToSites([historic])[0].SiteID);
  assert.equal(sites[1].SiteID,"published-id");
  const historical=JSON.parse(readFileSync(new URL("../public/data/distributions/observations/release-output/part-0001.json",import.meta.url),"utf8"));
  const actual=releaseRowsToSites(historical);
  assert.ok(actual.length>0);
  assert.equal(new Set(actual.map(s=>s.SiteID)).size,actual.length);
  assert.ok(actual.every(s=>s.DownstreamLat!==0&&s.DownstreamLong!==0));
  console.log("Selectably named historical release sites:",actual.length);
});
test("pending delivery status and private sites are scoped to database and owner",()=>{
  assert.deepEqual(collectPrivateSites("u",[draft("foreign","release","other"),draft("survey","survey")],[delivery("release","release"),delivery("survey","survey")],[sub("release","release","u","Merged")],"release"),[]);
});
