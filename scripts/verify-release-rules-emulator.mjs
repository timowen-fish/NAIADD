// Run only against a disposable local emulator. Never production.
import { readFile } from "node:fs/promises";
import { markReturned, createReturnedDraft, makeResubmission } from "../src/services/returnedSubmissionModel.ts";
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "")) throw new Error("Start a local Firestore emulator.");
const {initializeTestEnvironment,assertSucceeds,assertFails}=await import("@firebase/rules-unit-testing");
const {doc,setDoc,getDoc,updateDoc,serverTimestamp}=await import("firebase/firestore");
const env=await initializeTestEnvironment({projectId:"demo-naiadd",firestore:{rules:await readFile(new URL("../firestore.rules",import.meta.url),"utf8")}});
const owner="release-owner", admin={uid:"fixture-admin",role:"admin",displayName:"DBA"};
const original={schemaVersion:1,metadata:{submissionId:"fixture-release",collectionId:"COL-RELEASE",ownerUid:owner,submittedByUid:owner,recordKind:"release",specimenFormType:"release_batch",revision:1,createdAt:"2026-12-31T00:00:00Z"},
  payload:{location:{SiteID:"site",SiteName:"Fixture",Waterbody:"Fixture",DownstreamLat:37,DownstreamLong:-78},survey:{"Release Date":"2026-12-31","Release Crew":"Fixture"},specimens:[{ReleaseBatchID:"batch","Scientific Name":"Fixture","Release Count":"10","Release Type":"Tagged","Hatchery Name":"Fixture","Batch Number":"1","Release Mussel Condition":"Live"}]},
  processing:{businessStatus:"Queued",processingState:"Pending"},history:[{id:"queued",type:"Queued"}]};
try {
 await env.withSecurityRulesDisabled(async ctx=>{const db=ctx.firestore();for(const [uid,role,active] of [[owner,"biologist",true],[admin.uid,"admin",true],["other","biologist",true],["viewer","viewer",true],["inactive","biologist",false]])await setDoc(doc(db,"users",uid),{uid,role,active});});
 const dbFor=uid=>env.authenticatedContext(uid).firestore();
 const releaseRef=uid=>doc(dbFor(uid),"releaseSubmissions","fixture-release");
 await assertFails(setDoc(doc(dbFor(owner),"submissions","fixture-release"),original));
 for(const uid of ["viewer","inactive"])await assertFails(setDoc(doc(dbFor(uid),"releaseSubmissions","blocked"),{...original,metadata:{...original.metadata,submissionId:"blocked",ownerUid:uid,submittedByUid:uid}}));
 await assertSucceeds(setDoc(releaseRef(owner),original));
 await assertSucceeds(getDoc(releaseRef(owner)));
 await assertFails(getDoc(releaseRef("other")));
 await assertFails(updateDoc(releaseRef(owner),{"processing.businessStatus":"Approved"}));
 const index=uid=>doc(dbFor(uid),"releaseDeltaIndex","current");
 await assertFails(setDoc(index(owner),{activeDeltaIds:[]}));
 await assertSucceeds(setDoc(index(admin.uid),{activeDeltaIds:[]}));
 await assertSucceeds(getDoc(index(owner)));
 await assertFails(setDoc(doc(dbFor(owner),"publishedReleaseDeltas","fixture"),{status:"Published"}));
 const returned=markReturned(original,"Correct count",admin,1);
 await assertSucceeds(updateDoc(releaseRef(admin.uid),{metadata:returned.metadata,processing:returned.processing,history:returned.history}));
 const draft=createReturnedDraft(returned,owner);draft.specimens[0]["Release Count"]="12";
 const corrected=makeResubmission(returned,draft,[]);
 const changes={metadata:corrected.metadata,payload:corrected.payload,processing:corrected.processing,history:corrected.history,"serverTimestamps.queuedAt":serverTimestamp(),"serverTimestamps.lastResubmittedAt":serverTimestamp()};
 await assertFails(updateDoc(releaseRef(owner),{...changes,metadata:{...changes.metadata,recordKind:"survey",specimenFormType:"quads"}}));
 await assertSucceeds(updateDoc(releaseRef(owner),changes));
 const actual=(await assertSucceeds(getDoc(releaseRef(owner)))).data();
 if(actual.metadata.recordKind!=="release"||actual.metadata.revision!==2||actual.payload.specimens[0]["Release Count"]!=="12")throw new Error("Release correction did not round-trip.");
 await assertFails(updateDoc(releaseRef(owner),changes));
 console.log("Release Firestore rules: isolation, roles, owner read, DBA publication, correction, stale replay passed.");
}finally{await env.cleanup();}
