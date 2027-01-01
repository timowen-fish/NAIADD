import { ACCESS_RELEASE_TAG_TYPES } from "./accessReleaseLookups.ts";
import type { LocationRecord } from "../types/location.ts";
import type { SurveyInfoRecord } from "../types/survey.ts";
import type { RecordKind, SurveySession, SpecimenRecord, SurveySpecimenFormType } from "../types/surveySession.ts";
import type { SubmissionValidationIssue } from "../types/submission.ts";

export const RELEASE_FORM = "release_batch" as const;
export const RELEASE_TYPES = ["Tagged", "Un-Tagged", "Streamside Infestation", "Translocated"] as const;
export const HATCHERIES = [
  "AWCC - Aquatic Wildlife Conservation Center", "VFAWC - VA Fisheries & Aquatic Wildlife Center",
  "WSSNFH - White Sulphur Springs NFH", "FMCC - Freshwater Mollusk Conservation Center",
  "AABC - Alabama Aquatic Biodiversity Center",
] as const;
export const HATCHERY_LOCATIONS: Readonly<Record<string,string>> = {
  [HATCHERIES[0]]:"Marion, VA", [HATCHERIES[1]]:"Charles City, VA",
  [HATCHERIES[2]]:"White Sulphur Springs, WV", [HATCHERIES[3]]:"Blacksburg, VA",
  [HATCHERIES[4]]:"Marion, AL",
};
export const TAG_TYPES = ACCESS_RELEASE_TAG_TYPES;

// Explicit legacy default: old drafts without a kind belong to Survey Data.
// A mismatched kind/form is blocked, never silently converted.
export function recordKindOf(session: Pick<SurveySession, "recordKind" | "specimenFormType">): RecordKind {
  return session.recordKind === "release" || session.specimenFormType === RELEASE_FORM ? "release" : "survey";
}
export function isReleaseDraft(session: Pick<SurveySession, "recordKind" | "specimenFormType">): boolean {
  return recordKindOf(session) === "release";
}
export function surveyForm(type: SurveySession["specimenFormType"]): SurveySpecimenFormType | null {
  return type === "standard_mussel" || type === "quads" || type === "musselrama" ? type : null;
}
export function validRecordKind(session: Pick<SurveySession, "recordKind" | "specimenFormType" | "returnedSubmission">): boolean {
  if (session.recordKind === "release") return session.specimenFormType === RELEASE_FORM;
  if (session.recordKind !== undefined && session.recordKind !== "survey") return false;
  return session.specimenFormType === null || surveyForm(session.specimenFormType) !== null;
}
export function hasDraftContent(session: SurveySession): boolean {
  return Boolean(session.location || session.survey || session.specimens.length || session.returnedSubmission ||
    session.specimenFormType && session.specimenFormType !== RELEASE_FORM);
}
export function applySelectedLocation(current: SurveySession, fresh: () => SurveySession, kind: RecordKind, location: LocationRecord): SurveySession {
  if (!validRecordKind(current)) throw new Error("Invalid data-entry type; restore the original draft before changing its location.");
  const changing = recordKindOf(current) !== kind;
  if (changing && current.returnedSubmission) throw new Error("A returned survey or release cannot be changed to another database.");
  // A different database always receives a new identity once work exists.
  const base = changing && hasDraftContent(current) ? fresh() : current;
  return { ...base, recordKind: kind, location, currentStep: "survey",
    specimenFormType: kind === "release" ? RELEASE_FORM : changing ? null : base.specimenFormType,
    specimens: changing ? [] : base.specimens,
    survey: changing ? null : base.survey };
}
export function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function releaseCount(value: unknown): number | null {
  const trimmed = text(value);
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
export function releaseTotal(rows: SpecimenRecord[]): number {
  return rows.reduce((sum, batch) => sum + (releaseCount(batch["Release Count"]) ?? 0), 0);
}
export function releaseSpeciesCount(rows: SpecimenRecord[]): number {
  return new Set(rows.map(row => text(row["Scientific Name"]).toLowerCase()).filter(Boolean)).size;
}
export function validReleaseDate(value: unknown): boolean {
  const raw = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const parsed = new Date(raw + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === raw;
}
export function validCoordinates(lat: unknown, lon: unknown): boolean {
  const a = text(lat), b = text(lon);
  return !!a && !!b && Number.isFinite(Number(a)) && Number.isFinite(Number(b)) &&
    Math.abs(Number(a)) <= 90 && Math.abs(Number(b)) <= 180 && Number(a) !== 0 && Number(b) !== 0;
}
export function makeReleaseBatch(): SpecimenRecord {
  return { ReleaseBatchID: crypto.randomUUID(), "Scientific Name": "", "Common Name": "", BOVA: "",
    "Release Count": "", "Release Type": "", "Hatchery Name": "", "Batch Number": "", "Release Mussel Condition": "" };
}

// Keep text-valued historical fields (age, average size, tag ranges) lossless.
export const RELEASE_EVENT_FIELDS = [
  "Release Date","Release Crew","Release Method","Release Habitat","Affiliated Projects","Partner/Cooperator",
  "Release Comments","Overall Comments","Reference Excel File","Reference Excel File 2","Reference PDF/Word File",
] as const;
export const RELEASE_BATCH_FIELDS = [
  "Scientific Name","Common Name","BOVA","Release Count","Release Type","Release Mussel Condition",
  "Hatchery Name","Hatchery Location","Batch Number","Release Age","Release Average Size (mm)",
  "R Tag Type 1","R Tag 1- Details","R Tag Type 2","R Tag 2- Details","R Tag Type 3","R Tag 3- Details",
  "Partner Mussels (Yes/No?)","Cooperator Mussels (Yes/No?)",
  "Release Method","Release Habitat","Release Comments","Affiliated Projects","Partner/Cooperator",
  "Reference Excel File","Reference Excel File 2","Reference PDF/Word File",
  "Broodstock River","Broodstock Collection Date","Broodstock Count","Broodstock Tag Type","Broodstock Tag Color/Number",
  "Broodstock Location","Broodstock Drainage","Broodstock County","Broodstock State","Broodstock Latitude","Broodstock Longitude",
  "Broodstock Crew","Broodstock Collection Method","Broodstock Condition","Broodstock Habitat","Broodstock Holding Structure",
  "Broodstock Holding Duration","Invitro","Broodstock Comments",
  "Host Sci Name","Host Com Name","Host Collection Date","Host Count","Host Collection Site","Host Drainage","Host County, State",
  "Host Latitude","Host Longitude","Host Collection Crew","Host Collection Method","Host Comments",
] as const;
export function validateReleaseDetails(survey: SurveyInfoRecord | null): SubmissionValidationIssue[] {
  const issues: SubmissionValidationIssue[] = [];
  if (!validReleaseDate(survey?.["Release Date"])) issues.push(issue("release-date","Enter a valid release date.","survey.Release Date"));
  if (!text(survey?.["Release Crew"])) issues.push(issue("release-crew","Enter the release crew.","survey.Release Crew"));
  return issues;
}
function issue(code: string, message: string, field: string): SubmissionValidationIssue {
  return { code, message, field, severity: "error" };
}
export function validateReleaseBatch(batch: SpecimenRecord, index: number): SubmissionValidationIssue[] {
  const errors: SubmissionValidationIssue[] = [];
  const label = `Batch ${index+1}`;
  const add = (code: string, message: string, field: string) => errors.push(issue(code, `${label}: ${message}`, `specimens.${index}.${field}`));
  if (!text(batch.ReleaseBatchID)) add("batch-id","Missing stable local batch ID.","ReleaseBatchID");
  if (!text(batch["Scientific Name"])) add("species","Enter a scientific name.","Scientific Name");
  if (releaseCount(batch["Release Count"]) === null) add("release-count","Release count must be a positive whole number.","Release Count");
  if (!(RELEASE_TYPES as readonly string[]).includes(text(batch["Release Type"]))) add("release-type","Select a release type.","Release Type");
  if (!text(batch["Hatchery Name"]))
    add("hatchery","Enter a hatchery or source facility (or document not applicable).","Hatchery Name");
  if (!text(batch["Batch Number"])) add("batch-number","Enter a batch number.","Batch Number");
  if (!text(batch["Release Mussel Condition"])) add("mussel-condition","Enter mussel condition.","Release Mussel Condition");
  for (const name of ["Broodstock Count","Host Count"]) {
    const val = text(batch[name]);
    if (val && (!/^\d+$/.test(val) || !Number.isSafeInteger(Number(val)))) add("count", `${name} must be a nonnegative whole number.`,name);
  }
  for (const name of ["Broodstock Collection Date","Host Collection Date"]) {
    if (text(batch[name]) && !validReleaseDate(batch[name])) add("date",`${name} is not a valid date.`,name);
  }
  for (const prefix of ["Broodstock","Host"]) {
    if (text(batch[prefix+" Latitude"]) || text(batch[prefix+" Longitude"])) {
      if (!validCoordinates(batch[prefix+" Latitude"],batch[prefix+" Longitude"]))
        add("coordinates",`${prefix} latitude and longitude must both be valid decimal degrees.`,prefix+" Latitude");
    }
  }
  return errors;
}
export function validateReleaseDraft(session: SurveySession): SubmissionValidationIssue[] {
  if (!validRecordKind(session) || session.recordKind !== "release")
    return [issue("release-route","The draft is not a valid Release Data session.","recordKind")];
  const errors = validateReleaseDetails(session.survey);
  if (!session.location || !text(session.location.SiteID) || !text(session.location.SiteName) ||
      !text(session.location.Waterbody) || !validCoordinates(session.location.DownstreamLat,session.location.DownstreamLong))
    errors.unshift(issue("release-location","Select a valid release location.","location"));
  if (!session.ownerUid || !session.collectionId) errors.push(issue("release-identity","The draft has no owner or local identifier.","collectionId"));
  if (!Array.isArray(session.specimens) || !session.specimens.length)
    errors.push(issue("release-batches","Enter at least one release batch.","specimens"));
  const ids = new Set<string>();
  for (const [index,batch] of (session.specimens ?? []).entries()) {
    errors.push(...validateReleaseBatch(batch,index));
    const id = text(batch.ReleaseBatchID);
    if (ids.has(id)) errors.push(issue("duplicate-release-batch","Two rows have the same local batch ID.","specimens"));
    ids.add(id);
  }
  if (!Number.isSafeInteger(releaseTotal(session.specimens ?? []))) errors.push(issue("release-total","Total release count exceeds the supported integer range.","specimens"));
  return errors;
}
// The survey delivery service must reject releases before any Firestore or
// delivery-queue call; releases use their own route.
export function assertSurveyDeliveryRoute(session: SurveySession): void {
  if (!validRecordKind(session) || isReleaseDraft(session) || "Release Date" in record(session.survey) || session.specimens?.some(row =>
    "Release Count" in record(row) || "Release Type" in record(row) || "ReleaseBatchID" in record(row)))
    throw new Error("Release data cannot be sent to the Survey Database. Use the separate release submission route.");
}

type HistoricalReleaseLocation = { latitude: number; longitude: number; raw: Record<string,unknown> };
export function historicalReleaseSites(records: HistoricalReleaseLocation[]): LocationRecord[] {
  const found = new Map<string,LocationRecord>();
  for (const item of records) {
    const r = item.raw;
    const SiteName = text(r["Release Site Location"] ?? r.SiteName);
    const Waterbody = text(r["Release River"] ?? r.Waterbody);
    if (!SiteName || !Waterbody || !validCoordinates(item.latitude,item.longitude)) continue;
    const key = JSON.stringify([SiteName,Waterbody,item.latitude,item.longitude]);
    const SiteID = text(r.SiteID) || "RELEASE_SITE_" + encodeURIComponent(key);
    if (found.has(SiteID)) continue;
    const upLat = r["Release Latitude - US Limit"], upLon = r["Release Longitude - US Limit"];
    const upstream = validCoordinates(upLat,upLon);
    found.set(SiteID, { SiteID, SiteName, Waterbody, EntryMode:"existing",
      LatitudeDD:item.latitude,LongitudeDD:item.longitude,DownstreamLat:item.latitude,DownstreamLong:item.longitude,
      UpstreamLat:upstream?Number(upLat):null,UpstreamLong:upstream?Number(upLon):null,
      County:text(r["Release County"]),State:text(r["Release State"]),RiverBasin:text(r["Release Drainage"]),
      LocDescription:SiteName });
  }
  return [...found.values()];
}

// Preserve the historical flat release field names. The DBA publisher adds
// authoritative namespaced Release Event and FlatRowID identities only after
// validation, separately from the survey index.
export function projectReleaseRows(session: SurveySession): {
  recordKind: "release"; localCollectionId: string; rows: Record<string, unknown>[];
} {
  const issues = validateReleaseDraft(session);
  if (issues.length) throw new Error(issues.map(item=>item.message).join(" "));
  const loc = session.location!;
  const event = session.survey!;
  const upstream = validCoordinates(loc.UpstreamLat,loc.UpstreamLong);
  const shared: Record<string,unknown> = {};
  for (const field of RELEASE_EVENT_FIELDS) if (text(event[field])) shared[field] = event[field];
  return {
    recordKind:"release",localCollectionId:session.collectionId,
    rows:session.specimens.map(batch=>{
      const entry: Record<string,unknown> = {...shared};
      for (const field of RELEASE_BATCH_FIELDS) if (text(batch[field])) entry[field]=batch[field];
      for (const field of ["Broodstock Count","Host Count","Broodstock Latitude","Broodstock Longitude","Host Latitude","Host Longitude"])
        if (text(entry[field])) entry[field]=Number(entry[field]);
      return {...entry,
        LocalReleaseBatchID:batch.ReleaseBatchID, LocalReleaseDraftID:session.collectionId,
        "Release Count": releaseCount(batch["Release Count"])!,
        "Release River":loc.Waterbody, "Release Site Location":loc.SiteName,
        "Release County":loc.County??"", "Release State":loc.State??"", "Release Drainage":loc.RiverBasin??"",
        "Release Latitude - DS Limit":loc.DownstreamLat, "Release Longitude - DS Limit":loc.DownstreamLong,
        "Release Latitude - US Limit":upstream?loc.UpstreamLat:null, "Release Longitude - US Limit":upstream?loc.UpstreamLong:null,
      };
    }),
  };
}
