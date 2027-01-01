import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { prepareDraftLocation, normalizeLocationRecord, snapshotRowsToSites, collectPrivateSites } from "../src/services/siteIndexModel.ts";
import { applySelectedLocation, projectReleaseRows } from "../src/services/releaseEntryModel.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";

const uid = "local-fixture";
const stamp = "2026-12-31T00:00:00.000Z";
const location = {
  EntryMode: "new", SiteID: "SITE-fixture", SiteName: "Lemhi test fixture", Waterbody: "Lemhi River",
  LatitudeDD: 45.187097, LongitudeDD: -113.891473,
  DownstreamLat: 45.187097, DownstreamLong: -113.891473,
  UpstreamLat: 45.186345, UpstreamLong: -113.891038,
  State: "ID", County: "Fixture County", LocDescription: "Local test only", createdBy: uid,
};
const fresh = (id = "draft") => ({
  ownerUid: uid, id, collectionId: "COL-" + id, currentStep: "location",
  specimenFormType: null, location: null, survey: null, specimens: [],
  createdAt: stamp, updatedAt: stamp, version: 1,
});

test("new non-Virginia site is a valid JSON-safe draft location", () => {
  const actual = prepareDraftLocation(location);
  for (const [key, value] of Object.entries(location)) assert.equal(actual[key], value, key);
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), actual);
  assert.equal(normalizeLocationRecord(location).DownstreamLat, 45.187097);
});

test("new sites reject incomplete names, missing/zero/out-of-range coordinates and partial upstream", () => {
  for (const value of [
    { SiteID: "" }, { SiteName: "" }, { Waterbody: " " },
    { DownstreamLat: NaN }, { DownstreamLat: 0 }, { DownstreamLat: 90.1 },
    { DownstreamLong: Infinity }, { DownstreamLong: -181 }, { DownstreamLong: 0 },
    { UpstreamLong: null }, { UpstreamLat: 91 },
  ]) assert.throws(() => prepareDraftLocation({ ...location, ...value }), /required|upstream|valid/i);
  const blank = prepareDraftLocation({ ...location, UpstreamLat: null, UpstreamLong: null });
  assert.equal(blank.UpstreamLat, null);
  assert.equal(blank.UpstreamLong, null);
});

test("both workflows preserve the entire new or existing location in portable local drafts", () => {
  for (const kind of ["survey", "release"]) {
    for (const mode of ["new", "existing"]) {
      const canonical = prepareDraftLocation({ ...location, EntryMode: mode });
      const draft = applySelectedLocation(fresh(), fresh, kind, canonical);
      assert.equal(draft.currentStep, "survey");
      assert.equal(draft.recordKind, kind);
      assert.equal(draft.specimenFormType, kind === "release" ? "release_batch" : null);
      const restored = parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(draft))), uid);
      assert.deepEqual(restored.location, canonical);
      assert.equal(restored.location.EntryMode, mode);
    }
  }
});

test("site edits keep the draft ID and all survey or release records", () => {
  for (const kind of ["survey", "release"]) {
    const prior = { ...applySelectedLocation(fresh(), fresh, kind, prepareDraftLocation(location)),
      survey: { Fixture: "information" }, specimens: [{ Fixture: "specimen" }] };
    const next = applySelectedLocation(prior, () => { throw Error("must keep same ID"); }, kind,
      prepareDraftLocation({ ...location, LocDescription: "Updated" }));
    assert.equal(next.id, prior.id);
    assert.deepEqual(next.specimens, prior.specimens);
    assert.deepEqual(next.survey, prior.survey);
    assert.equal(next.location.LocDescription, "Updated");
  }
});

test("draft and pending sites stay owner-scoped, and published sites retain out-of-state coordinates", () => {
  const canonical = prepareDraftLocation(location);
  const local = applySelectedLocation(fresh(), fresh, "survey", canonical);
  const foreign = { ...local, ownerUid: "other", location: { ...canonical, SiteID: "private-other" } };
  const sites = collectPrivateSites(uid, [local, foreign], [], []);
  assert.deepEqual(sites.map(s => s.SiteID), [location.SiteID]);
  assert.equal(sites[0].DownstreamLat, location.DownstreamLat);
  assert.equal(sites[0].DraftSource, "draft");
  assert.equal(collectPrivateSites("other", [local], [], []).length, 0);
  const published = snapshotRowsToSites([canonical, { ...canonical, SiteID: "bad", DownstreamLat: 100 }]);
  assert.equal(published.length, 1);
  assert.equal(published[0].SiteID, canonical.SiteID);
});

test("release publication projection retains the same new site coordinates", () => {
  const draft = {
    ...applySelectedLocation(fresh(), fresh, "release", prepareDraftLocation(location)),
    survey: { "Release Date": "2026-12-31", "Release Crew": "Fixture" },
    specimens: [{ ReleaseBatchID: "test-batch", "Scientific Name": "Elliptio complanata", "Release Count": "1",
      "Release Type": "Tagged", "Hatchery Name": "Fixture", "Batch Number": "1", "Release Mussel Condition": "Live" }],
  };
  const [row] = projectReleaseRows(draft).rows;
  assert.equal(row["Release Latitude - DS Limit"], location.DownstreamLat);
  assert.equal(row["Release Longitude - DS Limit"], location.DownstreamLong);
  assert.equal(row["Release River"], location.Waterbody);
});

test("Location routes await the draft checkpoint and have no eager site registration or legacy location storage", async () => {
  const source = (path) => readFile(new URL("../src/" + path, import.meta.url), "utf8");
  const [newSite, existingSite, workflow, service] = await Promise.all([
    source("pages/data-entry/LocationStepNew.tsx"), source("pages/data-entry/ExistingSiteStep.tsx"),
    source("pages/data-entry/DataEntryWorkflow.tsx"), source("services/siteService.ts"),
  ]);
  for (const file of [newSite, existingSite]) {
    assert.doesNotMatch(file, /\b(createSite|saveCurrentLocation|setDoc|addDoc)\b|firebase\/firestore/);
    assert.match(file, /await onLocationSaved\(/);
  }
  assert.doesNotMatch(service, /\b(setDoc|addDoc|createSite|saveCurrentLocation)\b/);
  assert.match(service, /production-v3-/);
  const save = workflow.slice(workflow.indexOf("async function locationSaved"), workflow.indexOf("// Release inputs"));
  assert.match(save, /prepareDraftLocation\(location\)/);
  assert.match(save, /saveSurveySession\(next\)/);
  assert.match(save, /await flushLocalSurveyStorage\(profile\.uid\);[\s\S]*setStep\("survey"\)/);
});
