// Biological counts must never be filtered by a mapping requirement.
// A release event may have multiple batch rows, each with its own count.
type Row = Record<string, unknown>;
type MappedRelease = {
  scientificName: string;
  latitude: number;
  longitude: number;
  raw: Row;
};
export type ReleaseMapPoint = {
  coordinateKey: string;
  recordCount: number;
  species: string[];
  latitude: number;
  longitude: number;
};
export type ReleaseDashboardSummary = {
  releasesCompleted: number;
  releaseLocations: number;
  speciesPropagated: number;
  musselsPropagated: number;
  highestPropagatedSpecies: string;
};
export const EMPTY_RELEASE_DASHBOARD_SUMMARY: ReleaseDashboardSummary = {
  releasesCompleted: 0, releaseLocations: 0, speciesPropagated: 0,
  musselsPropagated: 0, highestPropagatedSpecies: "—",
};
function first(row: Row, names: string[]): unknown {
  const keys = new Map(Object.keys(row).map(k=>[k.toLowerCase(),k]));
  for (const name of names) {
    const key = Object.hasOwn(row,name) ? name : keys.get(name.toLowerCase());
    const value = key === undefined ? undefined : row[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
}
function text(value: unknown): string { return String(value ?? "").trim(); }
function count(row: Row): number {
  const value = Number(first(row,["Release Count","ReleaseCount","Release_Count","Quantity","Count"]));
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
export function buildReleaseDashboardAnalytics(rows: Row[], mapped: MappedRelease[]) {
  const eventIds = new Set<string>();
  const totals = new Map<string,number>();
  let musselsPropagated = 0;
  for (const [index,row] of rows.entries()) {
    // Stable events group the batches within one accepted submission.
    const event = text(first(row,["Release Event","ReleaseEvent","Release_Event"]));
    const flatRow = text(first(row,["FlatRowID","TableID"]));
    eventIds.add(event ? "event:"+event : flatRow ? "row:"+flatRow : "legacy-row:"+index);
    const species = text(first(row,["ScientificName","Scientific Name","Scientific_Name"]));
    const quantity = count(row);
    musselsPropagated += quantity;
    if (species) totals.set(species,(totals.get(species) ?? 0)+quantity);
  }
  const speciesTotals = [...totals.entries()].map(([label,value])=>({label,value}))
    .sort((a,b)=>b.value-a.value || a.label.localeCompare(b.label));
  const groups = new Map<string,ReleaseMapPoint>();
  let mappedRowCount = 0, mappedMussels = 0;
  for (const record of mapped) {
    const {latitude,longitude} = record;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude===0 || longitude===0 ||
        Math.abs(latitude)>90 || Math.abs(longitude)>180) continue;
    mappedRowCount += 1;
    mappedMussels += count(record.raw);
    const coordinateKey = `${latitude},${longitude}`;
    const species = text(record.scientificName);
    const existing = groups.get(coordinateKey);
    if (existing) {
      existing.recordCount++;
      if (species && !existing.species.includes(species)) existing.species.push(species);
    } else groups.set(coordinateKey,{coordinateKey,latitude,longitude,recordCount:1,species:species?[species]:[]});
  }
  for (const point of groups.values()) point.species.sort((a,b)=>a.localeCompare(b));
  const summary: ReleaseDashboardSummary = {
    releasesCompleted:eventIds.size, releaseLocations:groups.size,
    speciesPropagated:totals.size, musselsPropagated,
    highestPropagatedSpecies:speciesTotals[0]?.label ?? "—",
  };
  return {summary, topSpecies:speciesTotals.slice(0,8), sitePoints:[...groups.values()],
    rowCount:rows.length, mappedRowCount, unmappedRowCount:rows.length-mappedRowCount,
    unmappedMussels:musselsPropagated-mappedMussels};
}
