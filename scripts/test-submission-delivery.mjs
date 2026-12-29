// Runs with recent Node (native TypeScript stripping); no Firebase connection.
import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceDelivery, cleanJson, createCommitBody, deliveryId, isDeliveryRecord,
  mergeDelivery, permanentDeliveryError, retryDelay, sameSurvey, verifyDelivery,
} from "../src/services/submissionDeliveryModel.ts";

const uid = "test-user";
const id = await deliveryId(uid, "COL-001");
function submission(form = "standard_mussel") {
  return {
    schemaVersion: 1,
    metadata: { ownerUid: uid, submittedByUid: uid, collectionId: "COL-001", submissionId: id, specimenFormType: form, createdAt: "2026-12-29T12:00:00.000Z" },
    payload: { location: { Waterbody: "TEST", optional: undefined }, survey: { CollectionID: "COL-001" }, specimens: [{ ScientificName: "Test species", Quantity: 3, Length: 42.5 }] },
    processing: { businessStatus: "Queued", processingState: "Pending" },
    history: [],
  };
}
function record() {
  return { id, uid, sessionId: "session", submission: cleanJson(submission()), state: "pending", updatedAt: "2026-12-29T12:00:00.000Z", attempts: 0, nextAttemptAt: 0, lastError: null, confirmedAt: null, remoteSubmission: null };
}
test("stable delivery identity scoped to owner and Collection ID", async () => {
  assert.equal(await deliveryId(uid, "COL-001"), id);
  assert.notEqual(await deliveryId("other-owner", "COL-001"), id);
  assert.notEqual(await deliveryId(uid, "COL-002"), id);
});
test("canonical payload ignores field order and omitted undefined, but rejects data changes", () => {
  const original = submission();
  const identical = cleanJson(original);
  identical.metadata.createdAt = "2027-01-02T12:00:00.000Z";
  assert.ok(sameSurvey(original, identical));
  identical.payload.specimens[0].Quantity = 4;
  assert.equal(sameSurvey(original, identical), false);
  assert.throws(() => cleanJson({ value: NaN }));
  assert.deepEqual(cleanJson([1, undefined, 3]), [1, null, 3]);
});
test("create-only Firestore commit includes server timestamps and typed biological values", () => {
  const write = createCommitBody("naiadd-test", submission()).writes[0];
  assert.deepEqual(write.currentDocument, { exists: false });
  assert.equal(write.update.name, "projects/naiadd-test/databases/(default)/documents/submissions/" + id);
  const specimens = write.update.fields.payload.mapValue.fields.specimens.arrayValue.values;
  assert.deepEqual(specimens[0].mapValue.fields.Quantity, { integerValue: "3" });
  assert.deepEqual(specimens[0].mapValue.fields.Length, { doubleValue: 42.5 });
  assert.deepEqual(write.updateTransforms.map(t => t.setToServerValue), ["REQUEST_TIME", "REQUEST_TIME"]);
});
test("confirmed receipt cannot be overwritten by a newer pending or blocked state", () => {
  const pending = record();
  const receipt = advanceDelivery(pending, { state: "confirmed", confirmedAt: new Date().toISOString(), remoteSubmission: cleanJson(submission()) });
  const stale = advanceDelivery(receipt, { state: "pending", confirmedAt: null, remoteSubmission: null });
  assert.equal(mergeDelivery(receipt, stale), receipt);
  assert.equal(mergeDelivery(stale, receipt).state, "confirmed");
});
test("conflicting frozen payload and foreign users are rejected", () => {
  const old = record();
  const changed = structuredClone(old);
  changed.submission.payload.specimens[0].Quantity = 9;
  assert.throws(() => mergeDelivery(old, changed), /different survey/);
  assert.equal(isDeliveryRecord(old, "different-user"), false);
  assert.equal(isDeliveryRecord({ ...old, state: "confirmed" }, uid), false);
});
test("queue merges preserve the initially frozen package", () => {
  const old = record();
  const next = advanceDelivery(structuredClone(old), { attempts: 2, lastError: "offline" });
  next.submission.metadata.createdAt = "2027-01-01T00:00:00.000Z";
  const merged = mergeDelivery(old, next);
  assert.equal(merged.attempts, 2);
  assert.equal(merged.submission.metadata.createdAt, old.submission.metadata.createdAt);
});
test("acknowledgement requires read-back; successful commit alone isn't confirmation", async () => {
  let calls = 0;
  await assert.rejects(() => verifyDelivery(async () => null, async () => { calls++; }), /could not yet be read back/);
  assert.equal(calls, 1);
  const server = submission();
  let created = false;
  assert.equal(await verifyDelivery(async () => created ? server : null, async () => { created = true; }), server);
});
test("lost acknowledgement reconciles stored survey; existing receipt avoids repeat write", async () => {
  const server = submission();
  let created = false;
  let writes = 0;
  const lookup = async () => created ? server : null;
  const create = async () => { writes++; created = true; throw new Error("connection lost"); };
  assert.equal(await verifyDelivery(lookup, create), server);
  assert.equal(await verifyDelivery(lookup, create), server);
  assert.equal(writes, 1);
});
test("failed preflight or conflicting remote record prevents a write", async () => {
  let writes = 0;
  await assert.rejects(() => verifyDelivery(async () => { throw new Error("conflicting existing survey"); }, async () => { writes++; }), /conflicting/);
  assert.equal(writes, 0);
});
test("network errors remain retryable, permission and conflict are blocked, backoff bounded", () => {
  assert.equal(permanentDeliveryError("UNAVAILABLE"), false);
  assert.equal(permanentDeliveryError("PERMISSION_DENIED"), true);
  assert.equal(permanentDeliveryError("conflict"), true);
  assert.ok(retryDelay(2) > retryDelay(1));
  assert.equal(retryDelay(100), 300000);
});
for (const form of ["standard_mussel", "quads", "musselrama"]) {
  test(`frozen delivery retains 1000 specimens: ${form}`, () => {
    const survey = submission(form);
    survey.payload.specimens = Array.from({ length: 1000 }, (_, i) => ({ ScientificName: "Test species", Quantity: i + 1, Length: i / 2 }));
    const frozen = cleanJson(survey);
    const recovered = JSON.parse(JSON.stringify(frozen));
    assert.equal(recovered.payload.specimens.length, 1000);
    assert.ok(sameSurvey(survey, recovered));
    const write = createCommitBody("naiadd-test", frozen).writes[0];
    assert.equal(write.update.fields.payload.mapValue.fields.specimens.arrayValue.values.length, 1000);
  });
}
