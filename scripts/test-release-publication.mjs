import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { deliveryId, createCommitBody } from "../src/services/submissionDeliveryModel.ts";
import { assertSubmissionRoute, databaseRoute } from "../src/services/submissionRoute.ts";
import { markReturned, createReturnedDraft, makeResubmission } from "../src/services/returnedSubmissionModel.ts";
import { publishedChecksum } from "../src/services/productionDataModel.ts";
const docs=new Map(), uid="release-owner", admin={uid:"admin",role:"admin",active:true,displayName:"DBA",email:"dba@example.test"};
globalThis.__releaseTest={docs};
const modules={
 "firebase/firestore":`
const {docs}=globalThis.__releaseTest;
export const doc=(base,...parts)=>[typeof base==="string"?base:"",...parts].filter(Boolean).join("/");
export const collection=doc;
export const getDoc=async path=>({exists:()=>docs.has(path),data:()=>structuredClone(docs.get(path))});
export const getDocFromServer=getDoc;
export const getDocsFromServer=async()=>{throw new Error("Not expected")};
export const query=()=>null;export const where=()=>null;export const serverTimestamp=()=>null;
function apply(path,data,merge){const next=merge?{...docs.get(path)}:{};for(const [key,value] of Object.entries(data)){
 const parts=key.split(".");let node=next;while(parts.length>1){const k=parts.shift();node[k]={...node[k]};node=node[k];}node[parts[0]]=structuredClone(value);}docs.set(path,next);}
export const setDoc=async(path,data,opts)=>apply(path,data,opts?.merge);
export const writeBatch=()=>{const writes=[];return{set:(...args)=>writes.push(args),commit:async()=>{for(const [p,d] of writes)apply(p,d,false);}}};
export const runTransaction=async(_db,fn)=>{const writes=[];await fn({get:getDoc,set:(p,d,o)=>writes.push([p,d,o?.merge]),update:(p,d)=>writes.push([p,d,true])});for(const args of writes)apply(...args)};
`,
 "../firebase":"export const db={};export const auth={currentUser:null};",
 "./surveyDurability":"export async function commitSubmissionAttempt(){} export async function flushHelperArchives(){return true;}",
 "./submissionDeliveryStore":`
let list=[];
export async function cacheVerifiedRevision(){} export async function listLocalDeliveries(){return list;}
export async function mirrorDelivery(){return true;} export async function putDelivery(r){list=[r];return r;}
export async function readHistory(){} export async function restoreHelperDeliveries(){return true;} export async function writeHistory(){}
`,
};
registerHooks({resolve(specifier,context,next){
 if(Object.hasOwn(modules,specifier))return {url:"data:text/javascript,"+encodeURIComponent(modules[specifier]),shortCircuit:true};
 if(specifier.startsWith(".")&&!/\.(?:ts|mjs|js)$/.test(specifier))return next(specifier+".ts",context);
 return next(specifier,context);
}});
Object.defineProperty(globalThis,"navigator",{value:{onLine:false},configurable:true});
const {submitRelease}=await import("../src/services/submissionService.ts");
const {buildMergePacket}=await import("../src/services/mergePacketService.ts");
const {publishSelectedSubmissions}=await import("../src/services/publishedDeltaService.ts");
const {approveSubmission}=await import("../src/services/submissionQueueService.ts");
function release(){
 const date="2026-12-30T00:00:00Z";
 return {id:"release-local",ownerUid:uid,collectionId:"COL-FIXTURE",recordKind:"release",specimenFormType:"release_batch",currentStep:"submit",createdAt:date,updatedAt:date,version:1,
 location:{SiteID:"S-1",SiteName:"Fixture Site",Waterbody:"Fixture River",DownstreamLat:37,DownstreamLong:-78,County:"Fixture"},
 survey:{"Release Date":"2026-12-30","Release Crew":"A; B","Release Method":"Hand placement","Affiliated Projects":"Research"},
 specimens:[{ReleaseBatchID:"B-1","Scientific Name":"Elliptio complanata",BOVA:"060025","Release Count":"15","Release Type":"Tagged","Hatchery Name":"Fixture Hatchery","Batch Number":"Batch 1","Release Mussel Condition":"Live","Broodstock Count":"0","Host Count":"2","Host Comments":"Preserve details"}]};
}
let record;
test("release submission has distinct identity, freezes offline, and targets only releaseSubmissions",async()=>{
 const s=release();
 assert.notEqual(await deliveryId(uid,s.collectionId),await deliveryId(uid,s.collectionId,"release"));
 const result=await submitRelease({session:s,submitter:{uid,email:"owner@example.test",displayName:"Owner"}});
 assert.equal(result.ok,true);assert.equal(result.delivery,"pending");
 record=result.submission;
 assert.equal(record.metadata.recordKind,"release");
 assert.equal(record.metadata.submissionId,await deliveryId(uid,s.collectionId,"release"));
 assert.match(createCommitBody("demo",record,"release").writes[0].update.name,/\/releaseSubmissions\//);
 assert.throws(()=>createCommitBody("demo",record),/Release Database/);
 assert.throws(()=>assertSubmissionRoute({...record,metadata:{...record.metadata,recordKind:"survey"}},"release"));
 assert.equal(databaseRoute("survey").index,"deltaIndex");
});
test("release correction retains route and cannot be changed to survey",()=>{
 const returned=markReturned(record,"Correct count",admin,1);
 const draft=createReturnedDraft(returned,uid);
 assert.equal(draft.recordKind,"release");assert.equal(draft.specimenFormType,"release_batch");
 draft.specimens[0]["Release Count"]="20";
 const next=makeResubmission(returned,draft,[]);
 assert.equal(next.metadata.recordKind,"release");assert.equal(next.metadata.revision,2);
 assert.throws(()=>makeResubmission(returned,{...draft,recordKind:"survey",specimenFormType:"quads"},[]));
});
test("DBA approval and publication are isolated, checksummed, and preserve batch fields",async()=>{
 const id=record.metadata.submissionId;
 const path="releaseSubmissions/"+id;
 docs.set(path,structuredClone(record));
 await approveSubmission(id,admin,1,"release");
 const approved=docs.get(path);
 assert.equal(approved.processing.businessStatus,"Approved");
 const selection=[{documentId:id,submission:approved}];
 assert.throws(()=>buildMergePacket({records:selection,generatedBy:admin}),/Release Database/);
 const packet=buildMergePacket({records:selection,generatedBy:admin,kind:"release"});
 const row=packet.rowsToAppend[0];
 assert.equal(row["Release Count"],15);assert.equal(row["Broodstock Count"],0);assert.equal(row["Host Comments"],"Preserve details");
 assert.equal(row.ReleaseLatitude,37);assert.equal(row.ReleaseDate,"2026-12-30");
 assert.equal(row["Release Event"],"NAIADD_"+id);
 const published=await publishSelectedSubmissions(selection,admin,"release");
 assert.equal(docs.get(path).processing.businessStatus,"Merged");
 const index=docs.get("releaseDeltaIndex/current");assert.deepEqual(index.activeDeltaIds,[published.deltaId]);
 const delta=docs.get("publishedReleaseDeltas/"+published.deltaId);
 const chunk=docs.get("publishedReleaseDeltas/"+published.deltaId+"/rowChunks/000001");
 assert.equal(delta.status,"Published");assert.equal(await publishedChecksum(delta,chunk.rows),delta.checksum);
 assert.ok([...docs.keys()].every(key=>!key.startsWith("submissions/")&&!key.startsWith("publishedDeltas/")&&!key.startsWith("deltaIndex/")));
});
