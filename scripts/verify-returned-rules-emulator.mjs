// Optional integration check against a disposable local Firestore emulator.
// Never uses the deployed NAIADD database.
import { readFile } from "node:fs/promises";
import { markReturned, createReturnedDraft, makeResubmission } from "../src/services/returnedSubmissionModel.ts";
if (!process.env.FIRESTORE_EMULATOR_HOST || !/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST)) {
  throw new Error("Start a local Firestore emulator first; no production database is permitted.");
}
const { initializeTestEnvironment, assertSucceeds, assertFails } = await import("@firebase/rules-unit-testing");
const { doc, setDoc, getDoc, updateDoc, serverTimestamp } = await import("firebase/firestore");
const env = await initializeTestEnvironment({
  projectId: "demo-naiadd",
  firestore: { rules: await readFile(new URL("../firestore.rules", import.meta.url), "utf8") },
});
const owner = "fixture-owner", admin = { uid: "fixture-admin", role: "admin", displayName: "DBA" };
const ref = (db, id = "fixture-submission") => doc(db, "submissions", id);
const original = {
  schemaVersion: 1, metadata: { submissionId: "fixture-submission", collectionId: "COL-FIXTURE",
    ownerUid: owner, submittedByUid: owner, submittedByDisplayName: "Fixture", specimenFormType: "standard_mussel",
    createdAt: "2027-01-01T00:00:00Z", status: "Queued" },
  payload: { location: { Waterbody: "Fixture" }, survey: {}, specimens: [{ Quantity: 1 }] },
  processing: { businessStatus: "Queued", processingState: "Pending" },
  history: [{ id: "initial", type: "Queued" }],
};
const returned = markReturned(original, "Correct quantity", admin, 1);
const draft = createReturnedDraft(returned, owner);
draft.specimens[0].Quantity = 2;
const next = makeResubmission(returned, draft, []);
const correction = () => ({
  metadata: structuredClone(next.metadata), payload: structuredClone(next.payload),
  processing: structuredClone(next.processing), history: structuredClone(next.history),
  "serverTimestamps.queuedAt": serverTimestamp(), "serverTimestamps.lastResubmittedAt": serverTimestamp(),
});
async function seed(status = returned, role = "biologist", active = true) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "users", owner), { uid: owner, role, active });
    await setDoc(doc(db, "users", admin.uid), { uid: admin.uid, role: "admin", active: true });
    await setDoc(doc(db, "users", "foreign"), { uid: "foreign", role: "biologist", active: true });
    await setDoc(ref(db), status);
  });
}
try {
  const mine = ref(env.authenticatedContext(owner).firestore());
  const other = ref(env.authenticatedContext("foreign").firestore());
  const dba = ref(env.authenticatedContext(admin.uid).firestore());
  await seed(original);
  await assertFails(updateDoc(mine, correction())); // not yet returned
  await assertSucceeds(updateDoc(dba, { metadata: returned.metadata, processing: returned.processing, history: returned.history }));
  await assertFails(getDoc(other));
  await assertFails(updateDoc(other, correction()));
  for (const alter of [
    c => { c.metadata.collectionId = "another-collection"; },
    c => { c.metadata.revision = 3; },
    c => { c.metadata.ownerUid = "foreign"; },
    c => { c.processing.businessStatus = "Approved"; },
    c => { c.processing.mergedAt = "2027-01-01"; },
    c => { c.history[0].id = "forged"; },
    c => { c.metadata.returnReason = "deleted reviewer instructions"; },
    c => { c["serverTimestamps.queuedAt"] = new Date(0); },
  ]) { const c = correction(); alter(c); await assertFails(updateDoc(mine, c)); }
  await seed(returned, "viewer"); await assertFails(updateDoc(mine, correction()));
  await seed(returned, "biologist", false); await assertFails(updateDoc(mine, correction()));
  await seed();
  await assertSucceeds(updateDoc(mine, correction()));
  const verified = (await assertSucceeds(getDoc(mine))).data();
  if (verified.metadata.revision !== 2 || verified.payload.specimens[0].Quantity !== 2 ||
      verified.processing.businessStatus !== "Queued") throw new Error("Corrected record did not round-trip.");
  await assertFails(updateDoc(mine, correction())); // stale replay
  console.log("Firestore emulator: DBA return, owner correction, read-back, stale and unauthorized writes passed.");
} finally { await env.cleanup(); }
