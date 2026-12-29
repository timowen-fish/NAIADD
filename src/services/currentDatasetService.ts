import {
  forceSyncSnapshot, getProductionRevision, readProductionDataset, readProductionCollection,
  type SnapshotSyncStatus,
} from "./snapshotService";

export type CurrentDatasetRow = Record<string, unknown>;

export type DatasetSourceSummary = {
  snapshotVersion: string;
  snapshotRowCount: number;
  deltaIndexUpdatedAt: string;
  activeDeltaCount: number;
  deltaRowCount: number;
  totalRowCount: number;
  loadedAt: string;
};

export type CurrentDatasetResult = {
  rows: CurrentDatasetRow[];
  source: DatasetSourceSummary;
};

export type CurrentCollectionResult = {
  collectionId: string;
  rows: CurrentDatasetRow[];
  snapshotRowCount: number;
  deltaRowCount: number;
  loadedAt: string;
};

export type SiteSearchResult = {
  siteId: string;
  siteName: string;
  waterbody: string;
  latitude: number | null;
  longitude: number | null;
  collectionCount: number;
  rowCount: number;
  latestSurveyDate: string;
};

export type RefreshCurrentDatasetResult = {
  snapshot: SnapshotSyncStatus;
  dataset: CurrentDatasetResult;
};

type DatasetMemoryCache = {
  cacheKey: string;
  result: CurrentDatasetResult;
};

let datasetMemoryCache: DatasetMemoryCache | null = null;
let inFlightDatasetLoad: Promise<CurrentDatasetResult> | null = null;

function text(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function firstText(
  row: CurrentDatasetRow,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const value = text(row[key]);
    if (value) return value;
  }

  return "";
}

function firstNumber(
  row: CurrentDatasetRow,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = row[key];

    if (value === undefined || value === null || value === "") {
      continue;
    }

    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

function collectionIdFromRow(row: CurrentDatasetRow): string {
  return firstText(row, [
    "CollectionID",
    "collectionID",
    "collectionId",
    "CollectionId",
  ]);
}

function siteIdFromRow(row: CurrentDatasetRow): string {
  return firstText(row, [
    "SiteID",
    "siteID",
    "siteId",
    "LocationID",
    "locationID",
    "locationId",
  ]);
}

function siteNameFromRow(row: CurrentDatasetRow): string {
  return firstText(row, [
    "SiteName",
    "siteName",
    "Site_Name",
    "LocationName",
    "locationName",
  ]);
}

function waterbodyFromRow(row: CurrentDatasetRow): string {
  return firstText(row, [
    "Waterbody",
    "waterbody",
    "WaterBody",
    "WaterbodyName",
    "waterbodyName",
    "StreamName",
  ]);
}

function surveyDateFromRow(row: CurrentDatasetRow): string {
  return firstText(row, [
    "Survey_Date",
    "SurveyDate",
    "surveyDate",
    "Date",
    "date",
  ]);
}

function latestDate(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;

  const leftTime = new Date(left).getTime();
  const rightTime = new Date(right).getTime();

  if (Number.isNaN(leftTime) || Number.isNaN(rightTime)) {
    return right.localeCompare(left) > 0 ? right : left;
  }

  return rightTime > leftTime ? right : left;
}

async function buildCurrentDataset(forceReload = false): Promise<CurrentDatasetResult> {
  const cacheKey = getProductionRevision();
  if (!forceReload && datasetMemoryCache?.cacheKey === cacheKey) return datasetMemoryCache.result;
  const {rows,meta,overlay,baseRowCount,deltaRowCount}=await readProductionDataset();
  const result: CurrentDatasetResult = {rows,source:{
    snapshotVersion:meta.version,snapshotRowCount:baseRowCount,
    deltaIndexUpdatedAt:overlay?.index.updatedAt ?? "",activeDeltaCount:overlay?.deltas.length ?? 0,
    deltaRowCount,totalRowCount:rows.length,loadedAt:new Date().toISOString()
  }};
  if (cacheKey === getProductionRevision()) datasetMemoryCache = { cacheKey,result };
  return result;
}
let inFlightRevision = "";
export async function loadCurrentDataset(forceReload = false): Promise<CurrentDatasetResult> {
  const revision = getProductionRevision();
  if (!forceReload && inFlightDatasetLoad && inFlightRevision === revision) return inFlightDatasetLoad;
  const task = buildCurrentDataset(forceReload);
  inFlightRevision=revision; inFlightDatasetLoad=task;
  try {return await task;} finally {if(inFlightDatasetLoad===task) inFlightDatasetLoad=null;}
}
export async function loadCollection(collectionId: string): Promise<CurrentCollectionResult> {
  const normalized = collectionId.trim();
  if (!normalized) throw new Error("CollectionID was empty.");
  const {rows,baseRowCount,deltaRowCount}=await readProductionCollection(normalized);
  return {collectionId:normalized,rows,snapshotRowCount:baseRowCount,deltaRowCount,loadedAt:new Date().toISOString()};
}

/**
 * Returns every active row associated with a SiteID or compatible location ID.
 */
export async function findSite(
  siteId: string,
): Promise<CurrentDatasetRow[]> {
  const normalizedSiteId = siteId.trim();

  if (!normalizedSiteId) {
    return [];
  }

  const dataset = await loadCurrentDataset();

  return dataset.rows.filter(
    (row) => siteIdFromRow(row) === normalizedSiteId,
  );
}

/**
 * Searches unique sites by SiteID, site name, waterbody, coordinates,
 * collection ID, and survey date.
 */
export async function searchSites(
  searchText: string,
  limit = 50,
): Promise<SiteSearchResult[]> {
  const normalizedSearch = searchText.trim().toLowerCase();
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const dataset = await loadCurrentDataset();

  type MutableSite = {
    siteId: string;
    siteName: string;
    waterbody: string;
    latitude: number | null;
    longitude: number | null;
    collectionIds: Set<string>;
    rowCount: number;
    latestSurveyDate: string;
    searchable: Set<string>;
  };

  const sites = new Map<string, MutableSite>();

  dataset.rows.forEach((row) => {
    const siteId = siteIdFromRow(row);
    const siteName = siteNameFromRow(row);
    const waterbody = waterbodyFromRow(row);
    const collectionId = collectionIdFromRow(row);
    const surveyDate = surveyDateFromRow(row);
    const latitude = firstNumber(row, [
      "Latitude",
      "latitude",
      "Lat",
      "lat",
      "DecimalLatitude",
      "decimalLatitude",
    ]);
    const longitude = firstNumber(row, [
      "Longitude",
      "longitude",
      "Lon",
      "lon",
      "Long",
      "long",
      "DecimalLongitude",
      "decimalLongitude",
    ]);

    const fallbackKey =
      siteId ||
      [
        waterbody.toLowerCase(),
        siteName.toLowerCase(),
        latitude ?? "",
        longitude ?? "",
      ].join("|");

    if (!fallbackKey.replaceAll("|", "")) {
      return;
    }

    const existing = sites.get(fallbackKey) ?? {
      siteId,
      siteName,
      waterbody,
      latitude,
      longitude,
      collectionIds: new Set<string>(),
      rowCount: 0,
      latestSurveyDate: "",
      searchable: new Set<string>(),
    };

    if (!existing.siteId && siteId) existing.siteId = siteId;
    if (!existing.siteName && siteName) existing.siteName = siteName;
    if (!existing.waterbody && waterbody) existing.waterbody = waterbody;
    if (existing.latitude === null && latitude !== null) {
      existing.latitude = latitude;
    }
    if (existing.longitude === null && longitude !== null) {
      existing.longitude = longitude;
    }

    if (collectionId) existing.collectionIds.add(collectionId);

    existing.rowCount += 1;
    existing.latestSurveyDate = latestDate(
      existing.latestSurveyDate,
      surveyDate,
    );

    [
      siteId,
      siteName,
      waterbody,
      collectionId,
      surveyDate,
      latitude,
      longitude,
    ].forEach((value) => {
      const normalized = text(value).toLowerCase();
      if (normalized) existing.searchable.add(normalized);
    });

    sites.set(fallbackKey, existing);
  });

  return [...sites.values()]
    .filter(
      (site) =>
        !normalizedSearch ||
        [...site.searchable].some((value) =>
          value.includes(normalizedSearch),
        ),
    )
    .sort((left, right) => {
      const waterbodyCompare = left.waterbody.localeCompare(
        right.waterbody,
      );

      if (waterbodyCompare !== 0) return waterbodyCompare;

      const siteNameCompare = left.siteName.localeCompare(
        right.siteName,
      );

      if (siteNameCompare !== 0) return siteNameCompare;

      return left.siteId.localeCompare(right.siteId);
    })
    .slice(0, safeLimit)
    .map((site) => ({
      siteId: site.siteId,
      siteName: site.siteName,
      waterbody: site.waterbody,
      latitude: site.latitude,
      longitude: site.longitude,
      collectionCount: site.collectionIds.size,
      rowCount: site.rowCount,
      latestSurveyDate: site.latestSurveyDate,
    }));
}

/**
 * Forces the encrypted snapshot to refresh, clears all in-memory delta/data
 * caches, and rebuilds the current dataset from its authoritative sources.
 */
export async function refreshCurrentDataset(): Promise<RefreshCurrentDatasetResult> {
  const snapshot = await forceSyncSnapshot();

  clearCurrentDatasetMemoryCache();

  const dataset = await loadCurrentDataset(true);

  return {
    snapshot,
    dataset,
  };
}

/**
 * Clears only in-memory caches. It does not remove the IndexedDB snapshot.
 */
export function clearCurrentDatasetMemoryCache(): void {
  datasetMemoryCache = null;
  inFlightDatasetLoad = null;
}

/**
 * Returns the currently loaded result without triggering disk or network I/O.
 */
export function getCurrentDatasetFromMemory(): CurrentDatasetResult | null {
  return datasetMemoryCache?.cacheKey === getProductionRevision() ? datasetMemoryCache.result : null;
}
