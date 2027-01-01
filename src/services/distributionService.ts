import { readProductionRows, readReleaseSnapshotDataset } from "./snapshotService";
import { buildReleaseDashboardAnalytics } from "./releaseDashboardModel.ts";

export type DistributionCondition = "Live" | "Shell" | "Historic" | "Unknown";

export type DistributionRecord = {
  id: string;
  sourceRow: number;
  sourceFile: string;
  dataset: string;
  datasetGroup: string;
  bova: string;
  scientificName: string;
  surveyDate: string;
  surveyDateValue: number | null;
  latitude: number;
  longitude: number;
  condition: DistributionCondition;
  project: string;
  raw: Record<string, unknown>;
};

export type DistributionSpecies = {
  bova: string;
  scientificName: string;
  commonName: string;
  label: string;
};

type JsonRecord = Record<string, unknown>;

type DatasetManifestEntry = {
  dataset: string;
  sourceFile: string;
  files: string[] | string;
};

type DistributionManifest = {
  version: number;
  datasets: DatasetManifestEntry[];
};

const DISTRIBUTION_BASE = "/data/distributions";
const MANIFEST_URL = `${DISTRIBUTION_BASE}/observations/manifest.json`;
const SPECIES_URL = `${DISTRIBUTION_BASE}/lookups/species-reference.json`;

const SNAPSHOT_COLUMNS = [
  "BOVA",
  "ScientificName",
  "Scientific_Name",
  "SurveyDate",
  "Survey_Date",
  "Latitude",
  "Longitude",
  "LatitudeDD",
  "LongitudeDD",
  "DownstreamLat",
  "DownstreamLong",
  "Condition",
  "Project",
  "Dataset",
  "HistoricData",
  "CollectionID",
  "SpecimenID",
];

let manifestRequest: Promise<DistributionManifest> | null = null;
const datasetRequests = new Map<DatasetManifestEntry, Promise<DistributionRecord[]>>();
const releaseBaselineRows = new Map<DatasetManifestEntry, JsonRecord[]>();
let speciesRequest: Promise<Map<string, DistributionSpecies>> | null = null;

function loadManifest(): Promise<DistributionManifest> {
  if (!manifestRequest) {
    manifestRequest = fetchJson<DistributionManifest>(MANIFEST_URL, "no-cache")
      .then(manifest => {
        if (!Array.isArray(manifest?.datasets) || !manifest.datasets.length)
          throw new Error(`${MANIFEST_URL} is missing its datasets list.`);
        return manifest;
      }).catch(error => { manifestRequest = null; throw error; });
  }
  return manifestRequest;
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function first(row: JsonRecord, candidates: string[]): unknown {
  for (const candidate of candidates) {
    if (candidate in row && row[candidate] !== null && row[candidate] !== undefined && row[candidate] !== "") return row[candidate];
  }

  return undefined;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  const parsed = Number(text(value).replaceAll(",", ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeBova(value: unknown): string {
  const digits = text(value).replace(/\D/g, "");
  return digits ? digits.padStart(6, "0") : "";
}

function bovaMatchKey(value: unknown): string {
  const digits = text(value).replace(/\D/g, "");
  if (!digits) return "";
  return digits.replace(/^0+/, "") || "0";
}

function parseDate(value: unknown): {
  display: string;
  timestamp: number | null;
} {
  const raw = text(value);

  if (!raw || ["NA", "NaN", "Unknown", "UNKNOWN"].includes(raw)) {
    return { display: "Unknown", timestamp: null };
  }

  const parsed = new Date(raw);

  if (Number.isFinite(parsed.getTime())) {
    return {
      display: parsed.toLocaleDateString(),
      timestamp: parsed.getTime(),
    };
  }

  const mdy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);

  if (mdy) {
    const year = Number(mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3]);
    const fallback = new Date(year, Number(mdy[1]) - 1, Number(mdy[2]));

    if (Number.isFinite(fallback.getTime())) {
      return {
        display: fallback.toLocaleDateString(),
        timestamp: fallback.getTime(),
      };
    }
  }

  return { display: raw, timestamp: null };
}

function datasetGroup(datasetValue: unknown, sourceFile: string): string {
  const normalized = text(datasetValue || sourceFile)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");

  if (["naiadd", "naiaddsnapshot", "aquaticsnongameoutput"].includes(normalized)) {
    return "NAIADD Snapshot";
  }

  if (["brianreleasedatabase", "releaseoutput"].includes(normalized)) {
    return "Brian Release Database";
  }

  if (["vafwis", "vafwislatlong"].includes(normalized)) {
    return "VAFWIS";
  }

  if (["aldermandataset", "jmadataset", "jma"].includes(normalized)) {
    return "Alderman Dataset";
  }

  if (["naturalheritage", "naturalheritageclean", "nhp"].includes(normalized)) {
    return "Natural Heritage";
  }

  if (
    ["ortmannhistoricdataset", "historicortmanndata", "ortmann"].includes(
      normalized,
    )
  ) {
    return "Ortmann Historic Dataset";
  }

  return text(datasetValue) || sourceFile.replace(/\.rds$/i, "");
}

function normalizeCondition(
  conditionValue: unknown,
  historicValue: unknown,
  group: string,
): DistributionCondition {
  if (group === "Brian Release Database") return "Live";

  const condition = text(conditionValue);
  const historic = text(historicValue).toLowerCase();

  if (
    historic === "yes" ||
    ["D", "Historic"].includes(condition)
  ) {
    return "Historic";
  }

  if (["Live", "L", "N"].includes(condition)) return "Live";

  if (
    ["F", "Fresh Dead", "Qualitative", "Relic Shell", "S", "Shell"].includes(
      condition,
    )
  ) {
    return "Shell";
  }

  return "Unknown";
}

function normalizeRecord(
  row: JsonRecord,
  sourceFile: string,
  sourceRow: number,
): DistributionRecord | null {
  const latitude = numberValue(
    first(row, [
      "Latitude",
      "latitude",
      "LatitudeDD",
      "DownstreamLat",
      "LatDD",
      "ReleaseLatitude",
      "Lat",
      "LAT",
    ]),
  );
  const longitude = numberValue(
    first(row, [
      "Longitude",
      "longitude",
      "LongitudeDD",
      "DownstreamLong",
      "LongDD",
      "ReleaseLongitude",
      "Lon",
      "Long",
      "LONG",
    ]),
  );

  if (
    latitude === null ||
    longitude === null ||
    latitude === 0 ||
    longitude === 0 ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const group = datasetGroup(first(row, ["Dataset", "dataset"]), sourceFile);
  const date = parseDate(
    first(row, [
      "SurveyDate",
      "Survey_Date",
      "ReleaseDate",
      "Release Date",
      "ObsDate",
      "Date",
    ]),
  );
  const bova = normalizeBova(
    first(row, ["BOVA", "Bova", "bova", "BOVA Species Code", "SppBova"]),
  );
  const scientificName = text(
    first(row, [
      "ScientificName",
      "Scientific_Name",
      "Scientific Name",
      "Species",
    ]),
  );

  return {
    id: sourceFile === "NAIADD_Snapshot.parquet"
      ? `${text(first(row, ["TableID", "SpecimenID", "CollectionID"])) || "snapshot"}__${sourceRow}`
      : text(first(row, group === "Brian Release Database" ? ["FlatRowID", "TableID", "SpecimenID", "CollectionID"] : ["TableID", "SpecimenID", "CollectionID"])) ||
        `${sourceFile.replace(/\.rds$/i, "")}__${sourceRow}`,
    sourceRow,
    sourceFile,
    dataset: text(first(row, ["Dataset", "dataset"])) || group,
    datasetGroup: group,
    bova,
    scientificName,
    surveyDate: date.display,
    surveyDateValue: date.timestamp,
    latitude,
    longitude,
    condition: normalizeCondition(
      first(row, ["Condition", "condition", "Cond"]),
      first(row, ["HistoricData", "Historic", "historic"]),
      group,
    ),
    project:
      text(
        first(row, [
          "Project",
          "project",
          "Affiliated Projects",
          "PartnersandAffiliatedProjects",
          "DB_Description",
        ]),
      ) || "Unknown",
    raw: row,
  };
}

async function fetchJson<T>(
  url: string,
  cache: RequestCache = "force-cache",
): Promise<T> {
  const response = await fetch(url, { cache });

  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}.`);
  }

  const body = await response.text();

  if (!body.trim()) {
    throw new Error(`${url} was empty.`);
  }

  try {
    return JSON.parse(body) as T;
  } catch (error) {
    throw new Error(
      `${url} contains invalid or incomplete JSON: ${
        error instanceof Error ? error.message : "parse failed"
      }`,
    );
  }
}

async function fetchJsonRows(
  url: string,
  cache: RequestCache = "force-cache",
): Promise<JsonRecord[]> {
  const value = await fetchJson<unknown>(url, cache);

  if (!Array.isArray(value)) {
    throw new Error(`${url} did not contain a JSON array.`);
  }

  return value.filter(
    (item): item is JsonRecord => Boolean(item && typeof item === "object"),
  );
}

function loadStaticDataset(dataset: DatasetManifestEntry): Promise<DistributionRecord[]> {
  const existing = datasetRequests.get(dataset);
  if (existing) return existing;
  const request = (async () => {
    const loaded: DistributionRecord[] = [];
    const rawRelease: JsonRecord[] = [];
    const isRelease = datasetGroup(dataset.dataset,dataset.sourceFile) === "Brian Release Database";
    let sourceRow = 0;
    const files = Array.isArray(dataset.files) ? dataset.files : [dataset.files];
    if (!files.length || files.some(path => typeof path !== "string" ||
        /[\\:%?#]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")))
      throw new Error(`Invalid distribution partition for ${dataset.dataset}.`);
    for (const path of files) {
      // Exact URLs work with both the helper and the PWA precache.
      const rows = await fetchJsonRows(`${DISTRIBUTION_BASE}/observations/${path}`, "no-cache");
      if(isRelease) rawRelease.push(...rows);
      for (const row of rows) {
        const normalized = normalizeRecord(
          { ...row, Dataset: row.Dataset || dataset.dataset }, dataset.sourceFile, ++sourceRow,
        );
        if (normalized) loaded.push(normalized);
      }
    }
    if(isRelease) releaseBaselineRows.set(dataset,rawRelease);
    return loaded;
  })().catch(error => { datasetRequests.delete(dataset); throw error; });
  datasetRequests.set(dataset, request);
  return request;
}

async function loadStaticRecords(): Promise<DistributionRecord[]> {
  const manifest = await loadManifest();
  const loaded: DistributionRecord[] = [];
  // Keep the large partitions sequential to bound peak memory.
  for (const dataset of manifest.datasets) {
    if (datasetGroup(dataset.dataset,dataset.sourceFile) === "Brian Release Database") continue;
    for (const record of await loadStaticDataset(dataset)) loaded.push(record);
  }
  return loaded;
}

async function loadStaticReleaseRecords(): Promise<DistributionRecord[]> {
  const manifest = await loadManifest();
  const releases = manifest.datasets.filter(entry =>
    datasetGroup(entry.dataset, entry.sourceFile) === "Brian Release Database");
  if (!releases.length) throw new Error("Mussel release dataset is missing from the distribution manifest.");
  const loaded: DistributionRecord[] = [];
  for (const entry of releases) {
    for (const record of await loadStaticDataset(entry)) loaded.push(record);
  }
  return loaded;
}

async function loadSnapshotRecords(): Promise<DistributionRecord[]> {
  const rows = await readProductionRows({ columns: SNAPSHOT_COLUMNS });

  return rows
    .map((row, index) =>
      normalizeRecord(
        {
          ...row,
          Dataset: "NAIADD Snapshot",
        },
        "NAIADD_Snapshot.parquet",
        index + 1,
      ),
    )
    .filter((record): record is DistributionRecord => record !== null);
}

function loadSpeciesReference(): Promise<Map<string, DistributionSpecies>> {
  if (!speciesRequest) {
    speciesRequest = readSpeciesReference().catch(error => { speciesRequest = null; throw error; });
  }
  return speciesRequest;
}

async function readSpeciesReference(): Promise<Map<string, DistributionSpecies>> {
  const lookupRows = await fetchJsonRows(SPECIES_URL, "no-cache");
  const reference = new Map<string, DistributionSpecies>();

  for (const row of lookupRows) {
    const rawBova = first(row, ["BOVA", "Bova", "bova"]);
    const key = bovaMatchKey(rawBova);
    const bova = normalizeBova(rawBova);
    const scientificName = text(
      first(row, ["ScientificName", "Scientific_Name", "Scientific Name"]),
    );
    const commonName = text(
      first(row, [
        "CommonName",
        "Common_Name",
        "Common Name",
        "COMMON_NAME",
        "COMMON_NAM",
      ]),
    );

    if (!key || !bova || !scientificName) continue;

    reference.set(key, {
      bova,
      scientificName,
      commonName,
      label: `${scientificName} (${bova})`,
    });
  }

  return reference;
}


// Return the raw rows, normalized map records and snapshot identity from the
// same read; never aggregate one revision and map a different one.
async function loadReleaseView(requireHosted = false) {
  const snapshot = await readReleaseSnapshotDataset();
  if(requireHosted && !snapshot?.hosted)
    throw new Error("Release Database has not been synchronized. Use Sync Database on the Dashboard.");

  const [historical, speciesReference] = await Promise.all([
    snapshot === null ? loadStaticReleaseRecords() : Promise.resolve(snapshot.rows.map((row,index)=>normalizeRecord({...row,Dataset:"BrianReleaseDatabase"},row.SubmissionDocumentID ? "NAIADD Release Publication" : "NAIADD Release Snapshot "+snapshot.baseVersion,index+1)).filter((row): row is DistributionRecord=>row!==null)),
    loadSpeciesReference(),
  ]);
  const records = historical
    .filter((record) => record.datasetGroup === "Brian Release Database")
    .map((record) => {
      const referenceSpecies = speciesReference.get(bovaMatchKey(record.bova));
      if (!referenceSpecies) return record;
      return {...record,bova:referenceSpecies.bova,scientificName:referenceSpecies.scientificName};
    });
  const rows = snapshot?.rows ?? [...releaseBaselineRows.values()].flat();
  return {rows,records,synchronized:snapshot!==null,baseVersion:snapshot?.baseVersion,
    hosted:snapshot?.hosted ?? false,checkedAt:snapshot?.checkedAt,
    publishedRowCount:snapshot?.publishedRowCount ?? 0};
}

export async function loadBrianReleaseRecords(): Promise<DistributionRecord[]> {
  return (await loadReleaseView()).records;
}

// Query Data must never silently substitute the migration-only bundled data.
export async function loadSynchronizedReleaseRecords(): Promise<DistributionRecord[]> {
  return (await loadReleaseView(true)).records;
}

export async function loadReleaseDashboardData() {
  const view = await loadReleaseView();
  // All raw data is included, regardless of whether a record can be mapped.
  return {...view,analytics:buildReleaseDashboardAnalytics(view.rows,view.records)};
}

export async function loadDistributionRecords(): Promise<DistributionRecord[]> {
  const [snapshot, historical, speciesReference, releases] = await Promise.all([
    loadSnapshotRecords(),
    loadStaticRecords(),
    loadSpeciesReference(),
    loadBrianReleaseRecords(),
  ]);

  return [...snapshot, ...historical, ...releases].map((record) => {
    const referenceSpecies = speciesReference.get(bovaMatchKey(record.bova));

    if (!referenceSpecies) return record;

    return {
      ...record,
      bova: referenceSpecies.bova,
      scientificName: referenceSpecies.scientificName,
    };
  });
}

export async function loadDistributionSpecies(
  records: DistributionRecord[],
): Promise<DistributionSpecies[]> {

  const speciesReference = await loadSpeciesReference();
  const matches = new Map<string, DistributionSpecies>();
  for (const record of records) {
    const key=bovaMatchKey(record.bova);
    if(!key || matches.has(key))continue;
    const known=speciesReference.get(key);
    if(known){matches.set(key,known);continue;}
    if(record.scientificName && record.bova){
      matches.set(key,{bova:record.bova,scientificName:record.scientificName,commonName:"",label:`${record.scientificName} (${record.bova})`});
    }
  }
  return [...matches.values()].sort((left,right)=>left.scientificName.localeCompare(right.scientificName));

}

export function exportDistributionRecords(
  rows: DistributionRecord[],
  fileName = "NAIADD_Distribution_Records.csv",
): void {
  const columns = [
    "Dataset",
    "BOVA",
    "ScientificName",
    "SurveyDate",
    "Condition",
    "Project",
    "Latitude",
    "Longitude",
    "SourceFile",
    "SourceRow",
  ];

  const escape = (value: unknown) => {
    const stringValue = value === null || value === undefined ? "" : String(value);
    return `"${stringValue.replaceAll('"', '""')}"`;
  };

  const lines = [
    columns.join(","),
    ...rows.map((row) =>
      [
        row.datasetGroup,
        row.bova,
        row.scientificName,
        row.surveyDate,
        row.condition,
        row.project,
        row.latitude,
        row.longitude,
        row.sourceFile,
        row.sourceRow,
      ]
        .map(escape)
        .join(","),
    ),
  ];

  const blob = new Blob([lines.join("\n")], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function loadReleaseDashboardRows(): Promise<{ rows: JsonRecord[]; synchronized: boolean }> {
  const snapshot = await readReleaseSnapshotDataset();
  if (snapshot !== null) return {rows:snapshot.rows,synchronized:true};
  await loadStaticReleaseRecords();
  return {rows:[...releaseBaselineRows.values()].flat(), synchronized:false};
}
