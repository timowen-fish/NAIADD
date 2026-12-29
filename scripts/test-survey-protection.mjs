// Node 24+; no application dependencies required. Run:
// node --test scripts/test-survey-protection.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptySurveyState, mergeSurveyStates, nextSurveyTimestamp } from "../src/services/surveyStateMerge.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";

const uid = "test-bio";
const stamp = n => new Date(Date.UTC(2027, 0, 1, 0, 0, n)).toISOString();
const draft = (id, n, ownerUid = uid, form = "standard_mussel") => ({
  id, collectionId: "TEST-" + id, ownerUid, currentStep: "specimens",
  location: { SiteID: "fixture", Waterbody: "Test Waterbody" },
  survey: { SurveyDate: "2026-12-29" }, specimenFormType: form,
  specimens: Array.from({length: 1000}, (_, i) => ({ ScientificName: "Fixture", Quantity: 1, Size: i })),
  createdAt: stamp(0), updatedAt: stamp(n), version: 1,
});
const withState = (drafts, activeSession = null, activeUpdatedAt = "", deletedDrafts = {}) =>
  ({ drafts, activeSession, deletedDrafts, activeUpdatedAt });

test("newer revision wins without discarding unrelated drafts", () => {
  const old = draft("a", 1), fresh = draft("a", 3), other = draft("b", 2);
  const result = mergeSurveyStates(uid, withState([fresh], fresh, stamp(3)), withState([old, other], old, stamp(1)));
  assert.deepEqual(result.drafts.map(d => d.id), ["a", "b"]);
  assert.equal(result.activeSession.updatedAt, stamp(3));
  assert.equal(result.drafts[0].specimens.length, 1000);
});
test("deleted draft does not resurrect from stale legacy browser or helper state", () => {
  const old = draft("a", 1);
  const result = mergeSurveyStates(uid, withState([], null, stamp(2), { a: stamp(2) }), withState([old], old, stamp(1)));
  assert.equal(result.drafts.length, 0);
  assert.equal(result.activeSession, null);
  assert.equal(result.deletedDrafts.a, stamp(2));
});
test("explicitly restored/newer draft can supersede an old deletion", () => {
  const newer = draft("a", 3);
  const result = mergeSurveyStates(uid, withState([], null, stamp(2), { a: stamp(2) }), withState([newer], newer, stamp(3)));
  assert.equal(result.activeSession.id, "a");
  assert.equal(result.drafts.length, 1);
});
test("clear active pointer retains draft but cannot be undone by older pointer", () => {
  const current = draft("a", 1);
  const result = mergeSurveyStates(uid, withState([current], null, stamp(3)), withState([current], current, stamp(2)));
  assert.equal(result.drafts.length, 1);
  assert.equal(result.activeSession, null);
});
test("foreign-owner drafts never enter current user's state", () => {
  const foreign = draft("a", 1, "other");
  const result = mergeSurveyStates(uid, emptySurveyState(), withState([foreign], foreign, stamp(1)));
  assert.equal(result.drafts.length, 0);
  assert.equal(result.activeSession, null);
});
test("portable file roundtrip preserves all 1000 specimens in all three forms", () => {
  for (const form of ["standard_mussel", "quads", "musselrama"]) {
    const source = draft("a", 1, uid, form);
    const parsed = parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(source))), uid);
    assert.deepEqual(parsed, {...source, currentStep: "review"});
    assert.deepEqual(parseSurveyFile(source, uid), parsed);
  }
});
test("reject foreign accounts, unrelated formats, broken rows and wrong versions", () => {
  const source = draft("a", 1);
  assert.throws(() => parseSurveyFile(createSurveyFile(source), "other"), /another account/);
  assert.throws(() => parseSurveyFile({...createSurveyFile(source), format: "VADMA_SURVEY_FILE"}, uid), /Invalid/);
  assert.throws(() => parseSurveyFile({...source, specimens: [null]}, uid), /Invalid/);
  assert.throws(() => parseSurveyFile({...source, version: 2}, uid), /Invalid/);
});
test("monotonic timestamps advance even past a former deletion", () => {
  const future = "2099-01-01T00:00:00.000Z";
  assert.equal(nextSurveyTimestamp(future), "2099-01-01T00:00:00.001Z");
});
