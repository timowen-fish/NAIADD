// Run actual NAIADD service branches against deterministic in-memory adapters.
// No production Firebase, browser storage or helper is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { markReturned, createReturnedDraft, submissionRevision } from "../src/services/returnedSubmissionModel.ts";
const uid="owner", admin={uid:"reviewer",displayName:"DBA",email:"reviewer@example.test",role:"admin",active:true};
const source=()=>({
  schemaVersion:1,
  metadata:{submissionId:"SUB_OLD_17",collectionId:"COL-17",ownerUid:uid,submittedByUid:uid,
    submittedByDisplayName:"Owner",submittedByEmail:"owner@example.test",specimenFormType:"quads",createdAt:"2027-01-01T00:00:00Z"},
  payload:{location:{Waterbody:"Test",SiteName:"Test site"},survey:{CollectionID:"COL-17"},specimens:[{ScientificName:"Mussel",Quantity:1,Length:40,Condition:"Live"}]},
  processing:{businessStatus:"Queued",processingState:"Pending",validationIssues:[]},history:[],
});
const state={doc:null,profile:{active:true,role:"technician"},writeCount:0,reads:0,archives:[],cache:null,mode:"normal"};
const auth={currentUser:{uid}};
globalThis.__returnTest={state,auth};
Object.defineProperty(globalThis,"navigator",{value:{onLine:true},configurable:true});
globalThis.location={hostname:"naiadd.example.test",search:""};
const mocked={
  "firebase/firestore":`
const {state}=globalThis.__returnTest;
export const doc=(_db,...parts)=>parts.join("/");
export const collection=()=>null;
export const query=()=>null;
export const where=()=>null;
export const serverTimestamp=()=>null;
export async function getDocsFromServer(){throw new Error("Unexpected create-only path");}
function snapshot(data){return {exists:()=>!!data,data:()=>structuredClone(data),metadata:{fromCache:false,hasPendingWrites:false}};}
export async function getDocFromServer(path) {
  state.reads++;
  if(state.mode==="no-readback"&&state.writeCount)throw new Error("Fixture lost readback");
  return snapshot(path.startsWith("users/")?state.profile:state.doc);
}
export async function runTransaction(_db,fn) {
  if(state.mode==="race")state.doc.processing.businessStatus="Approved";
  let update=null;
  await fn({get:async path=>snapshot(path.startsWith("users/")?state.profile:state.doc),
    update:(path,value)=>{if(path!=="submissions/SUB_OLD_17")throw new Error("Wrong document");update=value;}});
  if(update){
    if(state.mode==="denied")throw Object.assign(new Error("rules denied"),{code:"permission-denied"});
    if(state.archives.length<3&&update.processing.businessStatus==="Queued")throw new Error("Not archived before sending");
    for(const k of ["metadata","payload","processing","history"])if(k in update)state.doc[k]=structuredClone(update[k]);
    state.writeCount++;
    if(state.mode==="lost-ack")throw new Error("Commit succeeded but reply lost");
  }
}
`,
  "../firebase":"export const auth=globalThis.__returnTest.auth; export const db={};",
  "./surveyDurability":`
const {state}=globalThis.__returnTest;
export async function commitSubmissionAttempt(value){if(state.mode==="archive-fail")throw new Error("Quota");state.archives.push(structuredClone(value));}
export async function flushHelperArchives(){return true;}
`,
  "./submissionDeliveryStore":`
const {state}=globalThis.__returnTest;
export async function cacheVerifiedRevision(uid,record){state.cache=structuredClone(record);}
export async function listLocalDeliveries(){throw new Error("Original frozen queue must not be touched by a correction");}
export async function putDelivery(){throw new Error("Original frozen queue must not be touched by a correction");}
export async function mirrorDelivery(){throw new Error("Original frozen queue must not be touched by a correction");}
export async function restoreHelperDeliveries(){throw new Error("Original frozen queue must not be touched by a correction");}
export async function readHistory(){return undefined;}
export async function writeHistory(){}
`,
};
registerHooks({resolve(specifier,context,next){
  if(Object.hasOwn(mocked,specifier))return {url:"data:text/javascript,"+encodeURIComponent(mocked[specifier]),shortCircuit:true};
  if(specifier.startsWith(".")&&!/\.(?:ts|mjs|js)$/.test(specifier))return next(specifier+".ts",context);
  return next(specifier,context);
}});
const {submitSurvey}=await import("../src/services/submissionService.ts");
const {returnSubmissionForEdits,approveSubmission}=await import("../src/services/submissionQueueService.ts");
function fixture(mode="normal"){
  Object.assign(state,{doc:markReturned(source(),"Change length",admin,1,"2027-01-02T00:00:00Z"),profile:{active:true,role:"technician"},writeCount:0,reads:0,archives:[],cache:null,mode});
  navigator.onLine=true;auth.currentUser={uid};
  const draft=createReturnedDraft(state.doc,uid);
  draft.specimens[0].Length=55;
  return {session:draft,submitter:{uid,email:"owner@example.test",displayName:"Owner"}};
}
test("real correction service updates the same document, archives both revisions, and acknowledges readback",async()=>{
  const input=fixture(), result=await submitSurvey(input);
  assert.equal(result.ok,true);assert.equal(result.delivery,"confirmed");
  assert.equal(state.writeCount,1);assert.equal(state.doc.metadata.submissionId,"SUB_OLD_17");
  assert.equal(submissionRevision(state.doc),2);assert.equal(state.doc.payload.specimens[0].Length,55);
  assert.ok(state.archives.some(a=>a.payload.specimens[0].Length===40));
  assert.ok(state.archives.some(a=>a.payload.specimens[0].Length===55));
  assert.equal(state.cache.metadata.revision,2);
  assert.equal((await submitSurvey(input)).ok,true);
  assert.equal(state.writeCount,1);
});
test("lost commit acknowledgement safely reconciles without a second write",async()=>{
  const input=fixture("lost-ack");
  const result=await submitSurvey(input);
  assert.equal(result.ok,true);assert.equal(result.delivery,"confirmed");assert.equal(state.writeCount,1);
});
test("commit without authoritative readback does not report success; retry reconciles",async()=>{
  const input=fixture("no-readback");
  const result=await submitSurvey(input);assert.equal(result.ok,false);assert.equal(state.writeCount,1);
  assert.equal(state.cache,null);
  state.mode="normal";assert.equal((await submitSurvey(input)).ok,true);assert.equal(state.writeCount,1);
});
test("offline correction saved but not automatically queued, and quota failure never sends",async()=>{
  let input=fixture();navigator.onLine=false;
  const result=await submitSurvey(input);assert.equal(result.ok,false);assert.equal(result.code,"offline");assert.equal(state.writeCount,0);
  assert.equal(state.archives.length,1);
  input=fixture("archive-fail");assert.equal((await submitSurvey(input)).code,"local-backup-failed");assert.equal(state.writeCount,0);
});
test("changed status, another user, disabled role or denied rules preserve draft without replacing server",async()=>{
  for(const kind of ["race","denied","inactive","other"]){
    const input=fixture(kind);
    if(kind==="inactive")state.profile.active=false;
    if(kind==="other")auth.currentUser={uid:"other"};
    const result=await submitSurvey(input);
    assert.equal(result.ok,false,kind);assert.equal(state.writeCount,0,kind);assert.equal(input.session.specimens[0].Length,55);
    assert.equal(state.doc.payload.specimens[0].Length,40);
  }
});
test("DBA service refuses stale approval after a new revision and requires admin to return",async()=>{
  fixture();
  state.doc=source();
  await assert.rejects(()=>returnSubmissionForEdits("SUB_OLD_17","edit",{...admin,role:"power_user"},1),/administrator/);
  await returnSubmissionForEdits("SUB_OLD_17","edit",admin,1);
  assert.equal(state.doc.processing.businessStatus,"Returned");
  state.doc.metadata.revision=2;state.doc.processing.businessStatus="Queued";
  await assert.rejects(()=>approveSubmission("SUB_OLD_17",admin,1),/newer revision/);
  assert.equal(state.doc.processing.businessStatus,"Queued");
});
test("release workflow never writes to original survey Firestore or delivery queue",async()=>{
  const input=fixture();
  input.session={...input.session,id:"release-fixture",returnedSubmission:undefined,recordKind:"release",specimenFormType:"release_batch",
    survey:{"Release Date":"2026-12-29","Release Crew":"Fixture"},
    specimens:[{ReleaseBatchID:"batch-1","Scientific Name":"Fixture","Release Count":"5","Release Type":"Tagged","Hatchery Name":"Test"}]};
  const before=structuredClone(state.doc);
  const result=await submitSurvey(input);
  assert.equal(result.ok,false);assert.match(result.message,/Release data cannot be sent/);
  assert.equal(state.writeCount,0);assert.equal(state.reads,0);assert.equal(state.archives.length,0);
  assert.deepEqual(state.doc,before);
});
test("survey merge-packet builder rejects manually misrouted release documents", async()=>{
  const {buildMergePacket}=await import("../src/services/mergePacketService.ts");
  const submission=source();
  submission.metadata.specimenFormType="release_batch";
  submission.payload.specimens=[{"ReleaseBatchID":"fixture","Release Count":"50","Scientific Name":"Test"}];
  assert.throws(()=>buildMergePacket({records:[{documentId:"fixture",submission}],generatedBy:admin}),/separate Release Database/);
});

test("additional specimen fields survive returned submission acknowledgement and survey merge packet without overriding survey fields",async()=>{
  const input=fixture();
  input.session.survey={...input.session.survey,IdentifiedBy:"Survey-wide identifier",SamplingMethod:"Survey method"};
  Object.assign(input.session.specimens[0],{SpecimenIdentifiedBy:"Specimen identifier",SpecimenMethod:"Snorkel; Viewscope",MeasurementType:"Total length",MeasurementNotes:"Exact notes",SpecimenTagged:"Yes"});
  const result=await submitSurvey(input);
  assert.equal(result.ok,true);
  const {buildMergePacket}=await import("../src/services/mergePacketService.ts");
  const packet=buildMergePacket({records:[{documentId:"SUB_OLD_17",submission:state.doc}],generatedBy:admin});
  const row=packet.rowsToAppend[0];
  assert.equal(row.IdentifiedBy,"Survey-wide identifier");
  assert.equal(row.SamplingMethod,"Survey method");
  assert.equal(row.SpecimenIdentifiedBy,"Specimen identifier");
  assert.equal(row.SpecimenMethod,"Snorkel; Viewscope");
  assert.equal(row.MeasurementType,"Total length");
  assert.equal(row.MeasurementNotes,"Exact notes");
  assert.equal(row.SpecimenTagged,"Yes");
});

test("DBA merge packet retains all four dimensions, custom crew size and equipment on the same observation",async()=>{
  const {buildMergePacket}=await import("../src/services/mergePacketService.ts");
  const submission=source();
  const dimensions={TotalLength:"48.2",CarapaceLength:"29.1",TotalWidth:"23.5",TotalDepth:"16.2"};
  Object.assign(submission.payload.specimens[0],dimensions);
  Object.assign(submission.payload.survey,{Collectors:"A, B",NumberOfCollectors:5,TotalPersonHours:10,Equipment:"Quadrat; Snorkel Gear"});
  const row=buildMergePacket({records:[{documentId:"fixture",submission}],generatedBy:admin}).rowsToAppend[0];
  for(const [key,value] of Object.entries(dimensions))assert.equal(row[key],value);
  assert.equal(row.NumberOfCollectors,5);assert.equal(row.TotalPersonHours,10);assert.equal(row.Equipment,"Quadrat; Snorkel Gear");
});
