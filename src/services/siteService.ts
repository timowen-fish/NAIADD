import { auth } from "../firebase";
import type { LocationRecord } from "../types/location";
import type { RecordKind } from "../types/surveySession";
import { getProductionRevision, productionRevisionFromMetadata, readProductionDataset, readReleaseSnapshotDataset, syncSnapshotIfNeeded } from "./snapshotService";
import { initializeSurveyStorage, listSurveyDrafts } from "./surveySessionService";
import { listLocalDeliveries, readHistory, restoreHelperDeliveries } from "./submissionDeliveryStore";
import { loadSubmissionHistory } from "./submissionService";
import { readSiteIndex, writeSiteIndex } from "./siteIndexCache";
import { collectPrivateSites, mergeSites, snapshotRowsToSites, releaseRowsToSites, registeredSitesForKind, SNAPSHOT_SITE_COLUMNS } from "./siteIndexModel";

// V3 isolates Survey and Release caches; never reuse a mixed or unscoped index.
const siteIndexKey = (kind:RecordKind) => "production-v3-" + kind;
type SharedIndex = { kind: RecordKind; revision: string; sites: LocationRecord[]; publishedCount: number; cachedAt: string };
export type SiteSource = "snapshot" | "registered" | "draft" | "pending";
export type IndexedSite = LocationRecord & { DraftSource?: SiteSource };
export type SiteIndexResult = { sites: IndexedSite[]; publishedCount: number; warnings: string[]; cached: boolean };

const shared = new Map<RecordKind,SharedIndex>();
const inFlight = new Map<RecordKind,{revision:string;task:Promise<SharedIndex>}>();
function validIndex(kind:RecordKind) {
  return (value: unknown): value is SharedIndex => {
    const v = value as SharedIndex;
    return !!v && v.kind===kind && typeof v.revision === "string" && Array.isArray(v.sites) && Number.isFinite(v.publishedCount);
  };
}
async function getSharedIndex(kind:RecordKind, force = false): Promise<SharedIndex> {
  const revision = getProductionRevision();
  const memory=shared.get(kind);
  if (!force && revision && memory?.revision === revision) return memory;
  const flight=inFlight.get(kind);
  if (flight?.revision === revision) return flight.task;
  const task = (async () => {
    if (!force) {
      const stored = await readSiteIndex(siteIndexKey(kind), undefined, validIndex(kind));
      if (stored && stored.revision === revision && revision) {shared.set(kind,stored);return stored;}
    }
    let builtRevision:string;
    let rows:LocationRecord[];
    let registered:LocationRecord[]=[];
    if(kind==="release"){
      const snapshot=await readReleaseSnapshotDataset();
      if(!snapshot?.hosted)throw new Error("Release Database not synchronized. Use Sync Database on the Dashboard.");
      rows=releaseRowsToSites(snapshot.rows);
      builtRevision=snapshot.productionRevision;
    } else {
      const {rows:raw,overlay,meta} = await readProductionDataset({columns:[...SNAPSHOT_SITE_COLUMNS]});
      rows=snapshotRowsToSites(raw);
      registered=registeredSitesForKind(overlay?.registeredSites ?? [],kind);
      builtRevision=productionRevisionFromMetadata(meta);
    }
    const published=rows.map(site=>({...site,DraftSource:"snapshot" as const}));
    const next:SharedIndex={kind,revision:builtRevision,sites:mergeSites(published,registered.map(site=>({...site,DraftSource:"registered" as const}))),publishedCount:published.length,cachedAt:new Date().toISOString()};
    if(next.revision!==getProductionRevision())throw new Error("Database changed while the site index was building. Refresh Sites again.");
    shared.set(kind,next);
    await writeSiteIndex(siteIndexKey(kind),next);
    return next;
  })();
  inFlight.set(kind,{revision,task});
  try{return await task;}finally{if(inFlight.get(kind)?.task===task)inFlight.delete(kind);}
}


export async function getSiteIndex(uid?: string, refresh = false, kind: RecordKind = "survey"): Promise<SiteIndexResult> {
  const warnings: string[] = [];
  if (refresh && navigator.onLine && auth.currentUser) {
    try { await syncSnapshotIfNeeded(); }
    catch (error) { warnings.push(`Server refresh unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  }
  let base: SharedIndex | undefined;
  let cached = !refresh;
  try { base=await getSharedIndex(kind,refresh); }
  catch (error) {
    warnings.push(error instanceof Error ? error.message : String(error));
    cached=true;
    // Legacy Existing Sites was snapshot-only. Do not import the shared old
    // Firestore cache or any user-derived entries as production locations.
    const prior = shared.get(kind) ?? await readSiteIndex(siteIndexKey(kind),undefined,validIndex(kind));
    if (prior) {base=prior;warnings.push("Showing the previous site index, not a newly rebuilt one.");}
    else if(kind==="survey") {
      try {
        const raw = JSON.parse(localStorage.getItem("naiadd_existing_sites_cache_v1") ?? "null");
        if (Array.isArray(raw?.sites)) {
          const sites=snapshotRowsToSites(raw.sites.filter((s: IndexedSite)=>!s.DraftSource || s.DraftSource==="snapshot"));
          base={kind,revision:"legacy",sites,publishedCount:sites.length,cachedAt:String(raw.cachedAt??"")};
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
      privateSites.push(...collectPrivateSites(uid,[],deliveries,history?.records ?? [],kind));
    } catch (error) { warnings.push(`Submission locations unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    // Drafts remain visible even if history or delivery storage is unavailable.
    privateSites.push(...collectPrivateSites(uid,listSurveyDrafts(uid),[],[],kind));
  }
  if (!base && !privateSites.length) warnings.push("No local site index. Sync Database while online or save a location in this workflow.");
  return {sites:mergeSites(base?.sites ?? [],privateSites) as IndexedSite[],publishedCount:base?.publishedCount ?? 0,warnings,cached};
}
export async function listSites(): Promise<LocationRecord[]> {
  return (await getSiteIndex()).sites;
}
export async function refreshSites(): Promise<LocationRecord[]> {
  return (await getSiteIndex(undefined,true)).sites;
}
