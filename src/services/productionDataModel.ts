import { assertReleaseSnapshot, type ReleaseSnapshot } from "./releaseSnapshotModel.ts";
// The immutable production overlay contains ONLY server-published data and
// shared registered sites. Private draft/delivery locations are never placed here.
import type { PublishedDeltaIndex, PublishedDeltaMetadata } from "./publishedDeltaService";
export type DataRow = Record<string, unknown>;
export type PublishedRows = { deltaId: string; checksum: string; rows: DataRow[] };
export type ProductionOverlay = {
  format: "NAIADD_PRODUCTION_OVERLAY_V1";
  snapshotVersion: string;
  snapshotHmac: string;
  indexHmac: string;
  checkedAt: string;
  index: PublishedDeltaIndex;
  deltas: PublishedRows[];
  registeredSites: DataRow[];
  release?: ReleaseSnapshot;
};

export function deltaSignature(index: PublishedDeltaIndex): string {
  return JSON.stringify(index.activeDeltas.map(d => [d.deltaId, d.checksum, d.rowCount]).sort((a,b) => String(a[0]).localeCompare(String(b[0]))));
}

export function validateActiveIndex(index: PublishedDeltaIndex): void {
  if (index.schemaVersion !== 1 || !Array.isArray(index.activeDeltaIds) || !Array.isArray(index.activeDeltas))
    throw new Error("Unsupported published-delta index.");
  const ids = new Set(index.activeDeltaIds);
  const entries = new Set(index.activeDeltas.map(d => d.deltaId));
  if (ids.size !== index.activeDeltaIds.length || entries.size !== index.activeDeltas.length ||
      ids.size !== entries.size || [...ids].some(id => !entries.has(id)) ||
      index.activeDeltas.some(d => !d.deltaId || !d.checksum || !Number.isSafeInteger(d.rowCount) || d.rowCount < 0))
    throw new Error("The active published-delta index is incomplete or inconsistent.");
}

export function assertOverlay(value: unknown, version: string, hmac: string, indexHmac: string): asserts value is ProductionOverlay {
  const p = value as ProductionOverlay;
  if (!p || p.format !== "NAIADD_PRODUCTION_OVERLAY_V1" || p.snapshotVersion !== version ||
      !hmac || p.snapshotHmac !== hmac || !indexHmac || p.indexHmac !== indexHmac || !Number.isFinite(Date.parse(p.checkedAt)) ||
      !Array.isArray(p.deltas) || !Array.isArray(p.registeredSites))
    throw new Error("Published-data cache does not match this snapshot.");
  validateActiveIndex(p.index);
  if (p.release !== undefined) assertReleaseSnapshot(p.release);
  const entries = new Map(p.index.activeDeltas.map(d => [d.deltaId, d]));
  if (p.deltas.length !== entries.size || new Set(p.deltas.map(d => d.deltaId)).size !== entries.size ||
      p.deltas.some(d => {
        const e = entries.get(d.deltaId);
        return !e || e.checksum !== d.checksum || !Array.isArray(d.rows) || d.rows.length !== e.rowCount ||
          d.rows.some(r => !r || typeof r !== "object" || Array.isArray(r));
      })) throw new Error("Cached published delta rows are incomplete.");
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const r = value as DataRow;
  return `{${Object.keys(r).sort().map(k => `${JSON.stringify(k)}:${stableSerialize(r[k])}`).join(",")}}`;
}

export async function publishedChecksum(metadata: Pick<PublishedDeltaMetadata, "deltaId" | "schemaVersion" | "firestoreDocumentIds" | "submissionIds" | "collectionIds">, rows: DataRow[]): Promise<string> {
  const { deltaId, schemaVersion, firestoreDocumentIds, submissionIds, collectionIds } = metadata;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableSerialize({ deltaId, schemaVersion, firestoreDocumentIds, submissionIds, collectionIds, rows })));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export function collectionId(row: DataRow): string {
  return String(row.CollectionID ?? row.collectionId ?? row.collectionID ?? "").trim();
}

export function projectRows(rows: DataRow[], columns?: string[]): DataRow[] {
  if (!columns?.length) return rows;
  return rows.map(row => {
    const lower=new Map(Object.keys(row).map(k=>[k.toLowerCase(),k]));
    return Object.fromEntries(columns.flatMap(k=>{
      const matched=Object.hasOwn(row,k)?k:lower.get(k.toLowerCase());
      return matched===undefined?[]:[[k,row[matched]]];
    }));
  });
}

// Keep all active rows, including legitimate repeated specimen rows. The
// publisher's active index is authoritative; never silently deduplicate data.
export function activeRows(overlay: ProductionOverlay | null): DataRow[] {
  return overlay?.deltas.flatMap(d => d.rows) ?? [];
}
export function combineCollectionIndex<T extends { CollectionID: string; rowCount: number; rowStart: number; rowEnd: number }>(base: T[], deltaRows: DataRow[]): T[] {
  const index = new Map<string, T>();
  for (const record of base) {
    const old=index.get(record.CollectionID);
    if(old)old.rowCount += record.rowCount;
    else index.set(record.CollectionID,{...record});
  }
  for (const row of deltaRows) {
    const id = collectionId(row);
    if (!id) continue;
    const existing = index.get(id);
    if (existing) existing.rowCount += 1;
    else index.set(id, {
      CollectionID: id, rowStart: 0, rowEnd: 0, rowCount: 1,
      Survey_Date: String(row.Survey_Date ?? row.SurveyDate ?? ""),
      Waterbody: String(row.Waterbody ?? ""), SiteID: String(row.SiteID ?? ""),
    } as unknown as T);
  }
  return [...index.values()];
}


// Use 1-based inclusive bounds from the existing R-generated index. Refuse
// malformed entries rather than silently dropping collections from Raw Data.
export function validateCollectionIndex(value: unknown): Array<DataRow & { CollectionID: string; rowStart: number; rowEnd: number; rowCount: number }> {
  if(!Array.isArray(value)) throw new Error("Decrypted collection index was not an array.");
  return value.map(item=>{
    const rowStart=Number(item?.rowStart),rowEnd=Number(item?.rowEnd);
    const rowCount=Number(item?.rowCount ?? rowEnd-rowStart+1);
    if(typeof item?.CollectionID!=="string" || !item.CollectionID.trim() ||
       !Number.isSafeInteger(rowStart)||rowStart<1||!Number.isSafeInteger(rowEnd)||rowEnd<rowStart||
       !Number.isSafeInteger(rowCount)||rowCount!==rowEnd-rowStart+1)
      throw new Error("Production collection index contains an invalid row range.");
    return {...item,CollectionID:item.CollectionID.trim(),rowStart,rowEnd,rowCount};
  });
}
