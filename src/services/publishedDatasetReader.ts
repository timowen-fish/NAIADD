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
async function readIndex(): Promise<PublishedDeltaIndex> {
  const snap = await boundedDatabaseRequest(getDocFromServer(doc(db,"deltaIndex","current")), "Published index");
  if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) throw new Error("Published index was not confirmed by the server.");
  const index = snap.exists() ? snap.data() as PublishedDeltaIndex :
    { schemaVersion: 1, updatedAt: "", activeDeltaIds: [], activeDeltas: [] };
  validateActiveIndex(index);
  return index;
}
export async function fetchProductionOverlay(version: string, hmac: string, indexHmac: string, cached: ProductionOverlay | null): Promise<ProductionOverlay> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("Sign in online to synchronize the NAIADD production database.");
  const index = await readIndex();
  const deltas: PublishedRows[] = [];
  // Immutable deltas can be reused only if their full verified identity matches.
  for (const entry of index.activeDeltas) {
    const prior = cached?.deltas.find(d => d.deltaId === entry.deltaId && d.checksum === entry.checksum && d.rows.length === entry.rowCount);
    if (prior) { deltas.push(prior); continue; }
    const ref = doc(db, "publishedDeltas", entry.deltaId);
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
  if (auth.currentUser?.uid !== uid) throw new Error("The signed-in account changed during synchronization.");
  return { format:"NAIADD_PRODUCTION_OVERLAY_V1", snapshotVersion: version, snapshotHmac: hmac, indexHmac, checkedAt:new Date().toISOString(), index, deltas, registeredSites };
}
