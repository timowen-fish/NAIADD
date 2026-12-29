import { doc, serverTimestamp, setDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import type { LocationRecord } from "../types/location";
import { getProductionRevision, productionRevisionFromMetadata, readProductionDataset, syncSnapshotIfNeeded } from "./snapshotService";
import { initializeSurveyStorage, listSurveyDrafts } from "./surveySessionService";
import { listLocalDeliveries, readHistory, restoreHelperDeliveries } from "./submissionDeliveryStore";
import { loadSubmissionHistory } from "./submissionService";
import { readSiteIndex, writeSiteIndex } from "./siteIndexCache";
import { asString, collectPrivateSites, mergeSites, normalizeLocationRecord, snapshotRowsToSites, SNAPSHOT_SITE_COLUMNS } from "./siteIndexModel";

const SITES_COLLECTION = "sites";
const CURRENT_LOCATION_KEY = "naiadd.currentLocation";
type SnapshotRow = Record<string, unknown>;
type SharedIndex = { revision: string; sites: LocationRecord[]; publishedCount: number; cachedAt: string };
export type SiteSource = "snapshot" | "registered" | "draft" | "pending";
export type IndexedSite = LocationRecord & { DraftSource?: SiteSource };
export type SiteIndexResult = { sites: IndexedSite[]; publishedCount: number; warnings: string[]; cached: boolean };

let shared: SharedIndex | undefined;
let inFlight: Promise<SharedIndex> | undefined;
let inFlightRevision = "";
function validIndex(value: unknown): value is SharedIndex {
  const v = value as SharedIndex;
  return !!v && typeof v.revision === "string" && Array.isArray(v.sites) && Number.isFinite(v.publishedCount);
}
async function getSharedIndex(force = false): Promise<SharedIndex> {
  const revision = getProductionRevision();
  if (!force && shared?.revision === revision) return shared;
  if (inFlight && inFlightRevision === revision) return inFlight;
  const task = (async () => {
    if (!force) {
      const stored = await readSiteIndex("production", undefined, validIndex);
      if (stored && stored.revision === revision && revision) {shared=stored;return stored;}
    }
    const {rows,overlay,meta} = await readProductionDataset({columns:[...SNAPSHOT_SITE_COLUMNS]});
    const published = snapshotRowsToSites(rows).map(site=>({...site,DraftSource:"snapshot" as const}));
    const registered = snapshotRowsToSites(overlay?.registeredSites ?? []).map(site=>({...site,DraftSource:"registered" as const}));
    const next: SharedIndex = {revision:productionRevisionFromMetadata(meta),sites:mergeSites(published,registered),publishedCount:published.length,cachedAt:new Date().toISOString()};
    // If a sync finished during the scan, rebuild rather than label an old scan as new.
    if (next.revision !== getProductionRevision()) throw new Error("Database changed while the site index was building. Refresh Sites again.");
    shared=next;
    await writeSiteIndex("production",next);
    return next;
  })();
  inFlight=task;inFlightRevision=revision;
  try {return await task;} finally {if(inFlight===task)inFlight=undefined;}
}

export async function getSiteIndex(uid?: string, refresh = false): Promise<SiteIndexResult> {
  const warnings: string[] = [];
  if (refresh && navigator.onLine && auth.currentUser) {
    try { await syncSnapshotIfNeeded(); }
    catch (error) { warnings.push(`Server refresh unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  }
  let base: SharedIndex | undefined;
  let cached = !refresh;
  try { base=await getSharedIndex(refresh); }
  catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
    cached=true;
    // Legacy Existing Sites was snapshot-only. Do not import the shared old
    // Firestore cache or any user-derived entries as production locations.
    const prior = shared ?? await readSiteIndex("production",undefined,validIndex);
    if (prior) {base=prior;warnings.push("Showing the previous site index, not a newly rebuilt one.");}
    else {
      try {
        const raw = JSON.parse(localStorage.getItem("naiadd_existing_sites_cache_v1") ?? "null");
        if (Array.isArray(raw?.sites)) {
          const sites=snapshotRowsToSites(raw.sites.filter((s: IndexedSite)=>!s.DraftSource || s.DraftSource==="snapshot"));
          base={revision:"legacy",sites,publishedCount:sites.length,cachedAt:String(raw.cachedAt??"")};
          warnings.push("Showing a legacy site index. Sync Database to update it.");
        }
      } catch { /* no usable index */ }
    }
  }
  const privateSites: IndexedSite[]=[];
  if (uid) {
    try {
      await initializeSurveyStorage(uid);
      if (refresh) await restoreHelperDeliveries(uid);
      const [deliveries,history] = await Promise.all([
        listLocalDeliveries(uid),
        refresh && auth.currentUser?.uid===uid && navigator.onLine
          ? loadSubmissionHistory(uid)
          : readHistory(uid)
      ]);
      if(refresh && history && "cached" in history && history.cached) warnings.push("Submission locations use the last confirmed local history.");
      privateSites.push(...collectPrivateSites(uid,[],deliveries,history?.records ?? []));
    } catch (error) { warnings.push(`Submission locations unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    // Drafts remain visible even if history or delivery storage is unavailable.
    privateSites.push(...collectPrivateSites(uid,listSurveyDrafts(uid),[],[]));
  }
  if (!base && !privateSites.length) warnings.push("No local site index. Sync Database while online or save a survey location.");
  return {sites:mergeSites(base?.sites ?? [],privateSites) as IndexedSite[],publishedCount:base?.publishedCount ?? 0,warnings,cached};
}
export async function listSites(): Promise<LocationRecord[]> {
  return (await getSiteIndex()).sites;
}
export async function refreshSites(): Promise<LocationRecord[]> {
  return (await getSiteIndex(undefined,true)).sites;
}
export async function createSite(site: LocationRecord): Promise<void> {
  const normalized = normalizeLocationRecord(site as unknown as SnapshotRow,site.SiteID);
  if (!normalized) throw new Error("The site record does not contain valid NAIADD location coordinates.");
  // Offline entry keeps the location in the owner-scoped durable survey draft.
  // Its eventual survey submission carries the location; no fabricated online write.
  if (!navigator.onLine || !auth.currentUser) return;
  await setDoc(doc(db,SITES_COLLECTION,normalized.SiteID),{...normalized,createdAt:serverTimestamp(),updatedAt:serverTimestamp()});
}
export function saveCurrentLocation(
  site: LocationRecord,
): void {
  const normalized = normalizeLocationRecord(
    site as unknown as SnapshotRow,
    asString(site.SiteID),
  );

  if (!normalized) {
    throw new Error(
      "The selected site does not contain valid NAIADD location coordinates.",
    );
  }

  localStorage.setItem(
    CURRENT_LOCATION_KEY,
    JSON.stringify(normalized),
  );
}

export function loadCurrentLocation(): LocationRecord | null {
  try {
    const raw = localStorage.getItem(CURRENT_LOCATION_KEY);
    if (!raw) return null;

    return normalizeLocationRecord(
      JSON.parse(raw) as SnapshotRow,
    );
  } catch {
    return null;
  }
}

export function clearCurrentLocation(): void {
  localStorage.removeItem(CURRENT_LOCATION_KEY);
}
