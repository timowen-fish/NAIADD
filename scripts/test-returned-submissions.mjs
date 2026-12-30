import test from "node:test";
import assert from "node:assert/strict";
import { markReturned, createReturnedDraft, assertReturnedLink, makeResubmission, confirmedResubmission,
  matchesReturnedSource, canReturnForEdits, submissionRevision } from "../src/services/returnedSubmissionModel.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";

const uid = "original-user", reviewer = { uid: "reviewer", displayName: "DBA", role: "admin" };
const returnedAt = "2027-01-02T01:00:00.000Z", resubmittedAt = "2027-01-03T01:00:00.000Z";
function original(form = "standard_mussel", status = "Queued") {
  return {
    schemaVersion: 1,
    metadata: { submissionId: "SUB_LEGACY_17", collectionId: "COL-A", ownerUid: uid, submittedByUid: uid,
      submittedByDisplayName: "Original User", specimenFormType: form, createdAt: "2027-01-01T00:00:00Z", status },
    payload: { location: { Waterbody: "Example", SiteName: "Site" }, survey: { CollectionID: "COL-A" },
      specimens: [{ ScientificName: "Fixture mussel", Quantity: 2, Length: 40 }] },
    processing: { businessStatus: status, processingState: "Pending", approvedByUid: status === "Approved" ? "reviewer" : null },
    history: [{ id: "prior-event", type: "Queued" }],
  };
}
function returned(form, status) { return markReturned(original(form,status), "Correct specimen length.", reviewer, 1, returnedAt); }
test("DBA return is distinct from rejection, keeps payload and clears approval without incrementing revision", () => {
  const source = original("standard_mussel", "Approved");
  const result = markReturned(source, "  Correct length  ", reviewer, 1, returnedAt);
  assert.equal(result.metadata.status, "Returned");
  assert.equal(result.processing.businessStatus, "Returned");
  assert.equal(result.processing.processingState, "Cancelled");
  assert.equal(result.processing.approvedByUid, null);
  assert.equal(result.processing.returnReason, "Correct length");
  assert.equal(result.metadata.revision, 1);
  assert.deepEqual(result.payload, source.payload);
  assert.deepEqual(result.history.slice(0,-1), source.history);
  assert.equal(result.history.at(-1).type, "Returned");
  assert.equal(source.processing.businessStatus, "Approved");
});
test("non-admin, missing instruction, wrong revision, published or running record cannot be returned", () => {
  const source = original();
  assert.throws(() => markReturned(source,"fix",{...reviewer,role:"power_user"},1), /administrator/);
  assert.throws(() => markReturned(source," ",reviewer,1), /instructions/);
  assert.throws(() => markReturned(source,"fix",reviewer,2), /changed/);
  for(const status of ["Merged","Archived","Rejected","Returned","Draft"]) {
    assert.equal(canReturnForEdits(original("standard_mussel",status)),false);
    assert.throws(() => markReturned(original("standard_mussel",status),"fix",reviewer,1));
  }
  const running=original();running.processing.processingState="Running";
  assert.equal(canReturnForEdits(running),false);
});
for (const form of ["standard_mussel", "quads", "musselrama"]) {
  test(`correction preserves 5,000 ${form} rows, original IDs and portable linkage`, () => {
    const source=original(form);
    source.payload.specimens=Array.from({length:5000},(_,i)=>({ScientificName:"Test",Quantity:i+1,Length:i/2,Run:"A"}));
    const ret=markReturned(source,"Fix one length",reviewer,1,returnedAt);
    const draft=createReturnedDraft(ret,uid,returnedAt);
    assert.equal(draft.specimenFormType,form);
    assert.equal(draft.collectionId,source.metadata.collectionId);
    assert.equal(draft.specimens.length,5000);
    assert.equal(createReturnedDraft(ret,uid).id,draft.id);
    const restored=parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(draft))),uid);
    restored.specimens[1].Length=77;
    const submitted=makeResubmission(ret,restored,[],resubmittedAt);
    assert.equal(submitted.metadata.submissionId,source.metadata.submissionId);
    assert.equal(submitted.metadata.collectionId,source.metadata.collectionId);
    assert.equal(submitted.metadata.revision,2);
    assert.equal(submitted.metadata.status,"Queued");
    assert.equal(submitted.processing.processingState,"Pending");
    assert.equal(submitted.processing.approvedAt,null);
    assert.equal(submitted.processing.mergedAt,null);
    assert.equal(submitted.payload.specimens.length,5000);
    assert.equal(submitted.payload.specimens[1].Length,77);
    assert.notEqual(source.payload.specimens[1].Length,77);
    assert.equal(submitted.history.at(-1).type,"Resubmitted");
    assert.deepEqual(submitted.history.slice(0,-1),ret.history);
    assert.ok(confirmedResubmission(submitted,restored));
  });
}
test("foreign account, stale return, wrong collection and missing/import-tampered linkage rejected", () => {
  const ret=returned(), draft=createReturnedDraft(ret,uid);
  assert.throws(()=>createReturnedDraft(ret,"other"),/account/);
  assert.throws(()=>createReturnedDraft(original(),uid));
  assert.throws(()=>parseSurveyFile(createSurveyFile(draft),"other"));
  assert.throws(()=>assertReturnedLink({...draft,returnedSubmission:undefined}),/missing/);
  assert.throws(()=>assertReturnedLink({...draft,returnedSubmission:{...draft.returnedSubmission,revision:2}}));
  assert.equal(matchesReturnedSource(ret,{...draft,collectionId:"wrong"}),false);
  assert.equal(matchesReturnedSource(ret,{...draft,ownerUid:"other"}),false);
  assert.equal(matchesReturnedSource({...ret,processing:{...ret.processing,returnedAt:resubmittedAt}},draft),false);
  assert.throws(()=>makeResubmission({...ret,processing:{...ret.processing,businessStatus:"Merged"}},draft,[]));
});
test("read-back requires the exact next revision, matching biological rows and resubmission history", ()=>{
  const ret=returned(), draft=createReturnedDraft(ret,uid);
  const next=makeResubmission(ret,draft,[],resubmittedAt);
  assert.equal(confirmedResubmission(ret,draft),false);
  assert.equal(confirmedResubmission({...next,history:[]},draft),false);
  assert.equal(confirmedResubmission({...next,metadata:{...next.metadata,revision:3}},draft),false);
  assert.equal(confirmedResubmission({...next,payload:{...next.payload,specimens:[]}},draft),false);
  assert.ok(confirmedResubmission({...next,processing:{...next.processing,businessStatus:"Approved"}},draft));
  const again=markReturned(next,"Second correction",reviewer,2,"2027-01-04T01:00:00Z");
  assert.notEqual(createReturnedDraft(again,uid).id,draft.id);
  assert.equal(matchesReturnedSource(again,draft),false);
  assert.equal(submissionRevision(again),2);
  assert.ok(confirmedResubmission(again,draft)); // DBA may already have returned revision 2 before read-back
});
