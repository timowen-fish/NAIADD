import { deltaSignature, stableSerialize, validateActiveIndex, type DataRow, type PublishedRows } from "./productionDataModel.ts";
import type { PublishedDeltaIndex } from "./publishedDeltaService";
export const RELEASE_BASE_URL = "/data/distributions/observations/release-output/part-0001.json";
export const RELEASE_BASE_VERSION = "access-2026-09-24";
export const RELEASE_BASE_CHECKSUM = "506a95f05bc807183f580dd9dafe30868e6522c14ec96e7b5300d8cad7926a32";
export type ReleaseSnapshot = {
  format: "NAIADD_RELEASE_SNAPSHOT_V1";
  baseVersion: string; baseChecksum: string; baseRows: DataRow[];
  // Absent on legacy bundled snapshots. Never store the release key here.
  hostedFingerprint?: string;
  index: PublishedDeltaIndex; deltas: PublishedRows[]; checkedAt: string;
};
export async function releaseBaseChecksum(rows: DataRow[]): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableSerialize(rows)))), b => b.toString(16).padStart(2,"0")).join("");
}
export function assertReleaseSnapshot(value: ReleaseSnapshot): void {
  if (value?.format !== "NAIADD_RELEASE_SNAPSHOT_V1" || !value.baseVersion || !value.baseChecksum ||
      (value.hostedFingerprint !== undefined && !/^[0-9a-f]{64}$/.test(value.hostedFingerprint)) ||
      !Array.isArray(value.baseRows) || !Array.isArray(value.deltas) || !Number.isFinite(Date.parse(value.checkedAt)))
    throw new Error("Invalid release snapshot.");
  validateActiveIndex(value.index);
  const lookup = new Map(value.index.activeDeltas.map(entry => [entry.deltaId, entry]));
  if (value.deltas.length !== lookup.size || new Set(value.deltas.map(item=>item.deltaId)).size !== lookup.size ||
      value.deltas.some(item=>!Array.isArray(item.rows) || lookup.get(item.deltaId)?.checksum !== item.checksum ||
        lookup.get(item.deltaId)?.rowCount !== item.rows.length)) throw new Error("Release snapshot is missing active rows.");
  const ids = new Set<string>();
  for (const row of [...value.baseRows,...value.deltas.flatMap(item=>item.rows)]) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid release row.");
    const id=String(row.FlatRowID ?? "");
    if (!id || ids.has(id)) throw new Error("Duplicate or missing release flat-row identity.");
    ids.add(id);
  }
}
export function releaseSignature(value: ReleaseSnapshot | undefined): string {
  return value ? JSON.stringify([value.baseVersion,value.baseChecksum,value.hostedFingerprint ?? "",deltaSignature(value.index)]) : "";
}
export function releaseSnapshotRows(value: ReleaseSnapshot): DataRow[] {
  return [...value.baseRows, ...value.deltas.flatMap(item=>item.rows)];
}
