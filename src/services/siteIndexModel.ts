import type { LocationRecord } from "../types/location";
import { historicalReleaseSites, recordKindOf, validRecordKind } from "./releaseEntryModel.ts";
import { submissionKind } from "./submissionRoute.ts";
import type { RecordKind } from "../types/surveySession";
export const SNAPSHOT_SITE_COLUMNS = [
  "SiteID",
  "SiteID_AccessDB",
  "SiteID_Previous",
  "Site_Id",
  "siteID",
  "siteId",
  "NewSiteID",
  "savedSiteID",
  "SiteName",
  "Site_Name",
  "siteName",
  "savedSiteName",
  "Locality",
  "Station",
  "StationName",
  "LocationName",
  "Waterbody",
  "waterbody",
  "Stream",
  "stream",
  "WaterbodyName",
  "County",
  "county",
  "CountyName",
  "State",
  "RiverBasin",
  "Basin",
  "HUC7",
  "HUC8",
  "PhysiographicProvince",
  "RoadName",
  "RoadNumber",
  "LocDescription",
  "LocationDesc",
  "locationDesc",
  "LocationDescription",
  "Description",
  "LatitudeDD",
  "LongitudeDD",
  "DownstreamLat",
  "downstreamLat",
  "DownstreamLatitude",
  "Latitude",
  "latitude",
  "Lat",
  "lat",
  "Lat_Decimal_Degree",
  "Y",
  "y",
  "DownstreamLong",
  "downstreamLong",
  "DownstreamLongitude",
  "Longitude",
  "longitude",
  "Long",
  "long",
  "Lng",
  "lng",
  "Long_Decimal_Degree",
  "X",
  "x",
  "UpstreamLat",
  "upstreamLat",
  "UpstreamLatitude",
  "UpstreamLong",
  "upstreamLong",
  "UpstreamLongitude",
] as const;

type SnapshotRow = Record<string, unknown>;

export function asString(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function asNumber(value: unknown): number {
  if (value === null || value === undefined || String(value).trim() === "") return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function finiteOrNull(value: unknown): number | null {
  const parsed = asNumber(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getValue(
  row: SnapshotRow,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key) && asString(row[key]) !== "") {
      return row[key];
    }
  }

  const keyMap = new Map(
    Object.keys(row).map((key) => [key.toLowerCase(), key]),
  );

  for (const key of keys) {
    const matchedKey = keyMap.get(key.toLowerCase());

    if (matchedKey && asString(row[matchedKey]) !== "") {
      return row[matchedKey];
    }
  }

  return undefined;
}

function getString(
  row: SnapshotRow,
  keys: readonly string[],
): string {
  return asString(getValue(row, keys));
}

function getNumber(
  row: SnapshotRow,
  keys: readonly string[],
): number {
  return asNumber(getValue(row, keys));
}

function isSiteCoordinate(
  latitude: number,
  longitude: number,
): boolean {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    // The NAIADD map defaults to Virginia; that is not a data-entry limit.
    // Retain the existing release workflow's rejection of zero placeholders.
    latitude !== 0 && longitude !== 0 &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function fallbackSiteId(
  latitude: number,
  longitude: number,
): string {
  const latPart = Math.round(latitude * 1_000_000);
  const longPart = Math.round(longitude * 1_000_000);

  return `SITE-${Math.abs(latPart * 31 + longPart)}`;
}

function normalizeState(value: string): string {
  const aliases: Record<string, string> = {
    Virginia: "VA",
    Tennessee: "TN",
    "North Carolina": "NC",
    Maryland: "MD",
    "West Virginia": "WV",
    Kentucky: "KY",
    Pennsylvania: "PA",
    "District of Columbia": "DC",
  };

  return aliases[value] ?? value;
}

export function normalizeLocationRecord(
  raw: SnapshotRow,
  forcedSiteId?: string,
): LocationRecord | null {
  const waterbody = getString(raw, [
    "Waterbody",
    "waterbody",
    "Stream",
    "stream",
    "WaterbodyName",
  ]);

  const sourceSiteId = getString(raw, [
    "SiteID",
    "Site_Id",
    "siteID",
    "siteId",
    "NewSiteID",
    "savedSiteID",
  ]);

  const siteName =
    getString(raw, [
      "SiteName",
      "Site_Name",
      "siteName",
      "savedSiteName",
      "Locality",
      "Station",
      "StationName",
      "LocationName",
    ]) ||
    waterbody ||
    sourceSiteId ||
    forcedSiteId ||
    "";

  const downstreamLat = getNumber(raw, [
    "DownstreamLat",
    "downstreamLat",
    "DownstreamLatitude",
    "LatitudeDD",
    "Latitude",
    "latitude",
    "Lat",
    "lat",
    "Lat_Decimal_Degree",
    "Y",
    "y",
  ]);

  const downstreamLong = getNumber(raw, [
    "DownstreamLong",
    "downstreamLong",
    "DownstreamLongitude",
    "LongitudeDD",
    "Longitude",
    "longitude",
    "Long",
    "long",
    "Lng",
    "lng",
    "Long_Decimal_Degree",
    "X",
    "x",
  ]);

  if (!isSiteCoordinate(downstreamLat, downstreamLong)) {
    return null;
  }

  const siteId =
    forcedSiteId ||
    sourceSiteId ||
    fallbackSiteId(downstreamLat, downstreamLong);

  if (!siteId || !siteName) {
    return null;
  }

  return {
    SiteID: siteId,
    SiteID_AccessDB: getString(raw, ["SiteID_AccessDB"]),
    SiteID_Previous: getString(raw, ["SiteID_Previous"]),
    SiteName: siteName,
    Waterbody: waterbody,
    LatitudeDD: downstreamLat,
    LongitudeDD: downstreamLong,
    DownstreamLat: downstreamLat,
    DownstreamLong: downstreamLong,
    UpstreamLat: finiteOrNull(
      getValue(raw, [
        "UpstreamLat",
        "upstreamLat",
        "UpstreamLatitude",
      ]),
    ),
    UpstreamLong: finiteOrNull(
      getValue(raw, [
        "UpstreamLong",
        "upstreamLong",
        "UpstreamLongitude",
      ]),
    ),
    LocDescription: getString(raw, [
      "LocDescription",
      "LocationDesc",
      "locationDesc",
      "LocationDescription",
      "Description",
    ]),
    County: getString(raw, ["County", "county", "CountyName"]),
    State: normalizeState(getString(raw, ["State"])),
    RiverBasin: getString(raw, ["RiverBasin", "Basin"]),
    HUC7: getString(raw, ["HUC7", "HUC8"]),
    PhysiographicProvince: getString(raw, [
      "PhysiographicProvince",
    ]),
    RoadName: getString(raw, ["RoadName"]),
    RoadNumber: getString(raw, ["RoadNumber"]),
    createdBy: getString(raw, ["createdBy"]),
  };
}

/**
 * Canonical JSON-safe location for the owner-scoped draft. Never performs
 * database I/O. Keep the entry mode so returning to Location reopens the
 * correct editor.
 */
export function prepareDraftLocation(site: LocationRecord): LocationRecord {
  if (!asString(site.SiteID) || !asString(site.SiteName))
    throw new Error("Site ID and Site Name are required.");
  const mode = site.EntryMode === "new" ? "new" : "existing";
  if (mode === "new" && !asString(site.Waterbody))
    throw new Error("Waterbody is required.");
  if (!isSiteCoordinate(asNumber(site.DownstreamLat), asNumber(site.DownstreamLong)))
    throw new Error("Valid downstream decimal-degree latitude and longitude are required (no missing or zero placeholder values).");
  if (mode === "new" && (asString(site.UpstreamLat) !== "" || asString(site.UpstreamLong) !== "") &&
      !isSiteCoordinate(asNumber(site.UpstreamLat), asNumber(site.UpstreamLong)))
    throw new Error("Enter both valid upstream coordinates, or leave both blank.");
  const normalized = normalizeLocationRecord(site as unknown as SnapshotRow, asString(site.SiteID));
  if (!normalized) throw new Error("The location could not be validated.");
  return { ...normalized, EntryMode: mode };
}

function mergeLocationFields(
  existing: LocationRecord,
  candidate: LocationRecord,
): LocationRecord {
  return {
    ...existing,
    SiteName: existing.SiteName || candidate.SiteName,
    Waterbody: existing.Waterbody || candidate.Waterbody,
    LatitudeDD: Number.isFinite(existing.LatitudeDD)
      ? existing.LatitudeDD
      : candidate.LatitudeDD,
    LongitudeDD: Number.isFinite(existing.LongitudeDD)
      ? existing.LongitudeDD
      : candidate.LongitudeDD,
    DownstreamLat: Number.isFinite(existing.DownstreamLat)
      ? existing.DownstreamLat
      : candidate.DownstreamLat,
    DownstreamLong: Number.isFinite(existing.DownstreamLong)
      ? existing.DownstreamLong
      : candidate.DownstreamLong,
    UpstreamLat:
      existing.UpstreamLat !== null &&
      existing.UpstreamLat !== undefined &&
      Number.isFinite(existing.UpstreamLat)
        ? existing.UpstreamLat
        : candidate.UpstreamLat,
    UpstreamLong:
      existing.UpstreamLong !== null &&
      existing.UpstreamLong !== undefined &&
      Number.isFinite(existing.UpstreamLong)
        ? existing.UpstreamLong
        : candidate.UpstreamLong,
    SiteID_AccessDB:
      existing.SiteID_AccessDB || candidate.SiteID_AccessDB,
    SiteID_Previous:
      existing.SiteID_Previous || candidate.SiteID_Previous,
    LocDescription:
      existing.LocDescription || candidate.LocDescription,
    County: existing.County || candidate.County,
    State: existing.State || candidate.State,
    RiverBasin: existing.RiverBasin || candidate.RiverBasin,
    HUC7: existing.HUC7 || candidate.HUC7,
    PhysiographicProvince:
      existing.PhysiographicProvince ||
      candidate.PhysiographicProvince,
    RoadName: existing.RoadName || candidate.RoadName,
    RoadNumber: existing.RoadNumber || candidate.RoadNumber,
    createdBy: existing.createdBy || candidate.createdBy,
  };
}

export function snapshotRowsToSites(
  rows: SnapshotRow[],
): LocationRecord[] {
  const sitesById = new Map<string, LocationRecord>();

  for (const row of rows) {
    const candidate = normalizeLocationRecord(row);
    if (!candidate) continue;

    const existing = sitesById.get(candidate.SiteID);

    sitesById.set(
      candidate.SiteID,
      existing
        ? mergeLocationFields(existing, candidate)
        : candidate,
    );
  }

  return Array.from(sitesById.values());
}

// Release sites use raw hosted rows, not a species lookup or a map's
// taxonomic filters. Keep the historical synthetic IDs for existing drafts.
export function releaseRowsToSites(rows: SnapshotRow[]): LocationRecord[] {
  return historicalReleaseSites(rows.map(raw => ({
    raw,
    latitude:getNumber(raw,["ReleaseLatitude","Release_Latitude","Release Latitude - DS Limit","LatitudeDD","DownstreamLat","Latitude"]),
    longitude:getNumber(raw,["ReleaseLongitude","Release_Longitude","Release Longitude - DS Limit","LongitudeDD","DownstreamLong","Longitude"]),
  })));
}
export function registeredSitesForKind(rows: SnapshotRow[], kind: RecordKind): LocationRecord[] {
  // Untagged registrations predate release entry and belong to Survey.
  return snapshotRowsToSites(rows.filter(row=>kind==="release" ? row.recordKind==="release" : row.recordKind===undefined || row.recordKind==="survey"));
}

export function mergeSites(
  snapshotSites: LocationRecord[],
  firestoreSites: LocationRecord[],
): LocationRecord[] {
  const merged = new Map<string, LocationRecord>();

  for (const site of snapshotSites) {
    merged.set(site.SiteID, site);
  }

  /*
   * Registered sites fill gaps or add new IDs without replacing published coordinates.
   */
  for (const site of firestoreSites) {
    // Published snapshot attributes win; registered/local records fill gaps.
    const existing = merged.get(site.SiteID);
    merged.set(site.SiteID, existing ? mergeLocationFields(existing,site) : site);
  }

  return Array.from(merged.values()).sort((left, right) => {
    const waterbodyCompare = left.Waterbody.localeCompare(
      right.Waterbody,
    );

    if (waterbodyCompare !== 0) {
      return waterbodyCompare;
    }

    return left.SiteName.localeCompare(right.SiteName);
  });
}


import type { SurveySession } from "../types/surveySession";
import type { SurveySubmission } from "../types/submission";
import type { DeliveryRecord } from "./submissionDeliveryModel";
export type PrivateSite = LocationRecord & {DraftSource: "draft"|"pending"};
// Rebuilt for the signed-in user, never written to the shared site index.
export function collectPrivateSites(uid: string, drafts: SurveySession[], deliveries: DeliveryRecord[], history: SurveySubmission[], kind: RecordKind = "survey"): PrivateSite[] {
  const result:PrivateSite[]=[];
  const add=(value:LocationRecord|null|undefined,source:PrivateSite["DraftSource"])=>{
    if(!value)return;
    const site=normalizeLocationRecord(value as unknown as SnapshotRow,value.SiteID);
    if(site) result.push({...site,DraftSource:source});
  };
  const matches=(r:SurveySubmission)=>{
    try{return submissionKind(r)===kind;}catch{return false;}
  };
  const records=history.filter(r=>r.metadata.ownerUid===uid && matches(r));
  const known=new Map(records.map(r=>[r.metadata.submissionId,r]));
  const pending=(r:SurveySubmission)=>["Queued","Approved"].includes(r.processing?.businessStatus??r.metadata.status??"");
  for(const r of records)if(pending(r))add(r.payload.location,"pending");
  for(const d of deliveries){
    if(d.uid!==uid||d.submission.metadata.ownerUid!==uid||!matches(d.submission))continue;
    const remote=known.get(d.id)??d.remoteSubmission;
    if(remote&&(!matches(remote)||!pending(remote)))continue;
    add(d.submission.payload.location,"pending");
  }
  for(const draft of drafts)if(draft.ownerUid===uid && validRecordKind(draft) && recordKindOf(draft)===kind)add(draft.location,"draft");
  return result;
}
