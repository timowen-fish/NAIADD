import type { RecordKind } from "../types/surveySession";
import { databaseRoute } from "./submissionRoute";
import { assertReleaseSnapshot, releaseBaseChecksum, RELEASE_BASE_URL, RELEASE_BASE_CHECKSUM, RELEASE_BASE_VERSION, type ReleaseSnapshot } from "./releaseSnapshotModel";
import { parseHostedReleaseConfig, sameHostedReleaseConfig, hostedReleaseFingerprint, downloadHostedRelease, type HostedReleaseConfig } from "./releaseHostedSnapshot";
import { collection, doc, getDocFromServer, getDocsFromServer, orderBy, query } from "firebase/firestore";
import { auth, db } from "../firebase";
import type { PublishedDeltaIndex, PublishedDeltaMetadata } from "./publishedDeltaService";
import { deltaSignature, publishedChecksum, validateActiveIndex, type DataRow, type ProductionOverlay, type PublishedRows } from "./productionDataModel";

// No Firestore cache reads qualify as a successful refresh.
export async function boundedDatabaseRequest<T>(request: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out. The last synchronized database was retained.`)), 25000);
    })]);
  } finally { clearTimeout(timer); }
}
async function readIndex(kind: RecordKind = "survey"): Promise<PublishedDeltaIndex> {
  const snap = await boundedDatabaseRequest(getDocFromServer(doc(db,databaseRoute(kind).index,"current")), "Published index");
  if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) throw new Error("Published index was not confirmed by the server.");
  const index = snap.exists() ? snap.data() as PublishedDeltaIndex :
    { schemaVersion: 1, updatedAt: "", activeDeltaIds: [], activeDeltas: [] };
  validateActiveIndex(index);
  return index;
}
async function readDeltas(index: PublishedDeltaIndex, cached: PublishedRows[] | undefined, kind: RecordKind): Promise<PublishedRows[]> {
  const deltas: PublishedRows[] = [];
  // Immutable deltas can be reused only if their full verified identity matches.
  for (const entry of index.activeDeltas) {
    const prior = cached?.find(d => d.deltaId === entry.deltaId && d.checksum === entry.checksum && d.rows.length === entry.rowCount);
    if (prior) { deltas.push(prior); continue; }
    const ref = doc(db, databaseRoute(kind).deltas, entry.deltaId);
    const meta = await boundedDatabaseRequest(getDocFromServer(ref), `Published delta ${entry.deltaId}`);
    const m = meta.data() as PublishedDeltaMetadata | undefined;
    if (!m || meta.metadata.fromCache || meta.metadata.hasPendingWrites || m.status !== "Published" ||
        m.deltaId !== entry.deltaId || m.checksum !== entry.checksum || m.rowCount !== entry.rowCount)
      throw new Error(`Published delta ${entry.deltaId} metadata does not match its index.`);
    const chunks = await boundedDatabaseRequest(getDocsFromServer(query(collection(ref, "rowChunks"), orderBy("chunkIndex", "asc"))), `Rows for ${entry.deltaId}`);
    if (chunks.metadata.fromCache || chunks.metadata.hasPendingWrites || chunks.size !== m.rowChunkCount) throw new Error(`Published delta ${entry.deltaId} has missing chunks.`);
    const rows: DataRow[] = [];
    chunks.docs.forEach((chunk,i) => {
      const value = chunk.data();
      if (value.chunkIndex !== i || !Array.isArray(value.rows)) throw new Error(`Invalid row chunk ${i} in ${entry.deltaId}.`);
      rows.push(...value.rows);
    });
    if (rows.length !== m.rowCount || await publishedChecksum(m,rows) !== m.checksum)
      throw new Error(`Published delta ${entry.deltaId} failed count or checksum verification.`);
    deltas.push({ deltaId: entry.deltaId, checksum: entry.checksum, rows });
  }
  return deltas;
}
async function readHostedReleaseConfig(): Promise<HostedReleaseConfig | null> {
  const snap = await boundedDatabaseRequest(getDocFromServer(doc(db,"snapshotKeys","release")), "Release snapshot configuration");
  if (snap.metadata.fromCache || snap.metadata.hasPendingWrites)
    throw new Error("Release snapshot configuration was not confirmed by the server.");
  return snap.exists() ? parseHostedReleaseConfig(snap.data()) : null;
}
async function fetchReleaseSnapshot(cached: ReleaseSnapshot | undefined, config: HostedReleaseConfig | null, force: boolean): Promise<ReleaseSnapshot> {
  const baseVersion = config?.version ?? RELEASE_BASE_VERSION;
  const baseChecksum = config?.baseChecksum ?? RELEASE_BASE_CHECKSUM;
  const hostedFingerprint = config ? await hostedReleaseFingerprint(config) : undefined;
  if (!config && cached?.hostedFingerprint)
    throw new Error("The hosted release configuration is missing. The last synchronized database was retained.");
  // Only a matching, verified immutable base may be reused. Explicit Sync
  // Database also verifies the hosted endpoint again, even on the same version.
  let baseRows = cached?.baseVersion === baseVersion && cached.baseChecksum === baseChecksum &&
    cached.hostedFingerprint === hostedFingerprint && (!config || !force) ? cached.baseRows : undefined;
  if (!baseRows) {
    if (config) baseRows = await downloadHostedRelease(config);
    else {
      // Migration fallback only before snapshotKeys/release exists.
      const response = await fetch(RELEASE_BASE_URL, {cache:"no-cache",signal:AbortSignal.timeout(25000)});
      if (!response.ok) throw new Error("Release base snapshot download failed (" + response.status + ").");
      baseRows = await response.json() as DataRow[];
      if (!Array.isArray(baseRows) || await releaseBaseChecksum(baseRows) !== RELEASE_BASE_CHECKSUM)
        throw new Error("Release base snapshot checksum mismatch. The previous synchronized database was retained.");
    }
  }
  const index = await readIndex("release");
  const deltas = await readDeltas(index,cached?.deltas,"release");
  const result: ReleaseSnapshot = {format:"NAIADD_RELEASE_SNAPSHOT_V1",baseVersion,baseChecksum,baseRows,index,deltas,checkedAt:new Date().toISOString(),
    ...(hostedFingerprint ? {hostedFingerprint} : {})};
  // Includes cross-base/delta duplicate detection. Never silently drop rows.
  assertReleaseSnapshot(result);
  return result;
}
export async function fetchProductionOverlay(version: string, hmac: string, indexHmac: string, cached: ProductionOverlay | null, force = false): Promise<ProductionOverlay> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("Sign in online to synchronize the NAIADD production database.");
  const index = await readIndex();
  const deltas = await readDeltas(index,cached?.deltas,"survey");
  const releaseConfig = await readHostedReleaseConfig();
  const release = await fetchReleaseSnapshot(cached?.release,releaseConfig,force);
  const sites = await boundedDatabaseRequest(getDocsFromServer(collection(db,"sites")), "Registered sites");
  if (sites.metadata.fromCache || sites.metadata.hasPendingWrites) throw new Error("Registered sites were not confirmed by the server.");
  // Avoid storing Firestore Timestamp objects inside the portable JSON package.
  const registeredSites = sites.docs.map(d => {
    const data=Object.fromEntries(Object.entries(d.data()).filter(([key])=>key!=="createdAt" && key!=="updatedAt"));
    return {...data,SiteID:d.id};
  });
  const confirmed = await readIndex();
  if (deltaSignature(confirmed) !== deltaSignature(index) || confirmed.updatedAt !== index.updatedAt)
    throw new Error("The published index changed during synchronization. Retry Sync Database.");
  const confirmedReleaseIndex = await readIndex("release");
  if (deltaSignature(release.index)!==deltaSignature(confirmedReleaseIndex)||release.index.updatedAt!==confirmedReleaseIndex.updatedAt)
    throw new Error("Release publication index changed during synchronization. Retry Sync Database.");
  if (!sameHostedReleaseConfig(releaseConfig,await readHostedReleaseConfig()))
    throw new Error("Release snapshot configuration changed during synchronization. Retry Sync Database.");
  if (auth.currentUser?.uid !== uid) throw new Error("The signed-in account changed during synchronization.");
  return { format:"NAIADD_PRODUCTION_OVERLAY_V1", snapshotVersion: version, snapshotHmac: hmac, indexHmac, checkedAt:new Date().toISOString(), index, deltas, registeredSites, release };
}
