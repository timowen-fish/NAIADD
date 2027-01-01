import { getProductionRevision, PRODUCTION_DATA_EVENT } from "./snapshotService";
import { auth } from "../firebase";

export type QueryDataCoordinate = {
  latitude: number;
  longitude: number;
};

export type QueryDataCustomFilterField =
  | "collectionID"
  | "species"
  | "surveyor"
  | "project"
  | "targetSpecies"
  | "surveyType"
  | "equipment";

export type QueryDataCustomFilters = Partial<
  Record<QueryDataCustomFilterField, string[]>
>;

export type QueryDataBoundaryType = "county" | "huc8" | "";

export type QueryDataSource = "survey" | "release";

export type QueryDataTaxa = string;

export type QueryDataSession = {
  dataSources: QueryDataSource[];
  taxaOptions: QueryDataTaxa[];
  startDate: string;
  endDate: string;
  areaPolygon: QueryDataCoordinate[];
  areaBoundaryType: QueryDataBoundaryType;
  areaBoundaryId: string;
  areaBoundaryLabel: string;
  selectedSiteNames: string[];
  selectedWaterbodies: string[];
  activeCustomFilterFields: QueryDataCustomFilterField[];
  customFilters: QueryDataCustomFilters;
};


export type AppliedReleaseRecord = {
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
  condition: string;
  project: string;
  raw: Record<string, unknown>;
};

export type AppliedQueryData = {
  session: QueryDataSession;
  collectionIDs: string[];
  releaseRecords: AppliedReleaseRecord[];
  appliedAt: string;
  productionRevision?: string;
  releaseSource?: "hosted";
};

export type SavedQueryData = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  session: QueryDataSession;
};

const QUERY_DATA_SESSION_KEY = "naiadd-query-data-session";
const SAVED_QUERY_DATA_KEY_PREFIX = "naiadd-query-data-saved";
export const SAVED_QUERY_DATA_EVENT = "naiadd-query-data-saved-updated";
export const QUERY_DATA_SESSION_EVENT = "naiadd-query-data-session-updated";
export const APPLIED_QUERY_DATA_EVENT = "naiadd-query-data-applied-updated";
const APPLIED_QUERY_DATA_KEY = "naiadd-query-data-applied";
const OFFLINE_HELPER_SAVED_QUERIES_URL =
  "http://127.0.0.1:43128/saved-queries";

type HelperSavedQueriesPackage = {
  format: "NAIADD_OFFLINE_SAVED_QUERIES_V1";
  uid: string;
  updatedAt: string;
  data: SavedQueryData[];
};


const DEFAULT_QUERY_DATA_SESSION: QueryDataSession = {
  dataSources: ["survey", "release"],
  taxaOptions: ["Aquatic Snail", "Clam", "Limpet", "Mussel"],
  startDate: "",
  endDate: "",
  areaPolygon: [],
  areaBoundaryType: "",
  areaBoundaryId: "",
  areaBoundaryLabel: "",
  selectedSiteNames: [],
  selectedWaterbodies: [],
  activeCustomFilterFields: [],
  customFilters: {},
};

function isValidDateInput(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "" || /^\d{4}-\d{2}-\d{2}$/.test(value))
  );
}

function normalizePolygon(value: unknown): QueryDataCoordinate[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((coordinate) => {
      if (!coordinate || typeof coordinate !== "object") {
        return null;
      }

      const candidate = coordinate as Partial<QueryDataCoordinate>;
      const latitude = Number(candidate.latitude);
      const longitude = Number(candidate.longitude);

      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        return null;
      }

      return { latitude, longitude };
    })
    .filter(
      (coordinate): coordinate is QueryDataCoordinate =>
        coordinate !== null,
    );
}


const CUSTOM_FILTER_FIELDS: QueryDataCustomFilterField[] = [
  "collectionID",
  "species",
  "surveyor",
  "project",
  "targetSpecies",
  "surveyType",
  "equipment",
];

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCustomFilters(
  value: unknown,
): QueryDataCustomFilters {
  if (!value || typeof value !== "object") {
    return {};
  }

  const candidate = value as Record<string, unknown>;
  const normalized: QueryDataCustomFilters = {};

  for (const field of CUSTOM_FILTER_FIELDS) {
    const values = normalizeStringArray(candidate[field]);

    if (values.length > 0) {
      normalized[field] = values;
    }
  }

  return normalized;
}

function normalizeBoundaryType(value: unknown): QueryDataBoundaryType {
  return value === "county" || value === "huc8" ? value : "";
}

function normalizeSession(value: unknown): QueryDataSession {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_QUERY_DATA_SESSION };
  }

  const candidate = value as Partial<QueryDataSession>;

  return {
    dataSources: normalizeStringArray(candidate.dataSources).filter(
      (source): source is QueryDataSource => source === "survey" || source === "release",
    ).length > 0
      ? normalizeStringArray(candidate.dataSources).filter(
          (source): source is QueryDataSource => source === "survey" || source === "release",
        )
      : ["survey", "release"],
    taxaOptions:
      normalizeStringArray(candidate.taxaOptions).length > 0
        ? normalizeStringArray(candidate.taxaOptions)
        : ["Aquatic Snail", "Clam", "Limpet", "Mussel"],
    startDate: isValidDateInput(candidate.startDate)
      ? candidate.startDate
      : "",
    endDate: isValidDateInput(candidate.endDate)
      ? candidate.endDate
      : "",
    areaPolygon: normalizePolygon(candidate.areaPolygon),
    areaBoundaryType: normalizeBoundaryType(candidate.areaBoundaryType),
    areaBoundaryId:
      typeof candidate.areaBoundaryId === "string"
        ? candidate.areaBoundaryId.trim()
        : "",
    areaBoundaryLabel:
      typeof candidate.areaBoundaryLabel === "string"
        ? candidate.areaBoundaryLabel.trim()
        : "",
    selectedSiteNames: Array.isArray(candidate.selectedSiteNames)
      ? candidate.selectedSiteNames
          .filter((siteName): siteName is string => typeof siteName === "string")
          .map((siteName) => siteName.trim())
          .filter(Boolean)
      : [],
    selectedWaterbodies: normalizeStringArray(
      candidate.selectedWaterbodies,
    ),
    activeCustomFilterFields: normalizeStringArray(
      candidate.activeCustomFilterFields,
    ).filter(
      (field): field is QueryDataCustomFilterField =>
        CUSTOM_FILTER_FIELDS.includes(
          field as QueryDataCustomFilterField,
        ),
    ),
    customFilters: normalizeCustomFilters(candidate.customFilters),
  };
}

export function loadQueryDataSession(): QueryDataSession {
  try {
    const stored = window.localStorage.getItem(QUERY_DATA_SESSION_KEY);

    if (!stored) {
      return { ...DEFAULT_QUERY_DATA_SESSION };
    }

    return normalizeSession(JSON.parse(stored));
  } catch (error) {
    console.warn("Unable to load Query Data session.", error);
    return { ...DEFAULT_QUERY_DATA_SESSION };
  }
}

export function saveQueryDataSession(
  session: QueryDataSession,
): QueryDataSession {
  const normalized = normalizeSession(session);

  try {
    window.localStorage.setItem(
      QUERY_DATA_SESSION_KEY,
      JSON.stringify(normalized),
    );

    window.dispatchEvent(
      new CustomEvent<QueryDataSession>(QUERY_DATA_SESSION_EVENT, {
        detail: normalized,
      }),
    );
  } catch (error) {
    console.warn("Unable to save Query Data session.", error);
  }

  return normalized;
}

export function updateQueryDataSession(
  updates: Partial<QueryDataSession>,
): QueryDataSession {
  return saveQueryDataSession({
    ...loadQueryDataSession(),
    ...updates,
  });
}

export function clearQueryDataSession(): QueryDataSession {
  return saveQueryDataSession(DEFAULT_QUERY_DATA_SESSION);
}


function getCurrentUserStorageKey(): string {
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);

      if (!key || !key.startsWith("firebase:authUser:")) {
        continue;
      }

      const rawUser = window.localStorage.getItem(key);
      if (!rawUser) continue;

      const user = JSON.parse(rawUser) as { uid?: unknown; email?: unknown };
      const identity = String(user.uid ?? user.email ?? "").trim();

      if (identity) {
        return identity.replace(/[^a-zA-Z0-9@._-]/g, "_");
      }
    }
  } catch (error) {
    console.warn("Unable to resolve the Query Data user storage key.", error);
  }

  try {
    const offlineUid = window.localStorage
      .getItem("naiadd.offlineUserUid")
      ?.trim();

    if (offlineUid) {
      return offlineUid.replace(/[^a-zA-Z0-9@._-]/g, "_");
    }
  } catch {
    // Ignore browser storage restrictions.
  }

  return "local-user";
}

function getSavedQueryStorageKey(identity?: string): string {
  const resolved = (identity ?? getCurrentUserStorageKey())
    .trim()
    .replace(/[^a-zA-Z0-9@._-]/g, "_");

  return `${SAVED_QUERY_DATA_KEY_PREFIX}:${resolved || "local-user"}`;
}

async function writeSavedQueriesToHelper(
  uid: string,
  queries: SavedQueryData[],
): Promise<void> {
  if (!uid) return;

  try {
    await fetch(OFFLINE_HELPER_SAVED_QUERIES_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: "NAIADD_OFFLINE_SAVED_QUERIES_V1",
        uid,
        updatedAt: new Date().toISOString(),
        data: queries,
      } satisfies HelperSavedQueriesPackage),
    });
  } catch {
    // Helper is optional on ordinary/mobile devices.
  }
}

export async function restoreSavedQueriesFromHelper(
  uid: string,
): Promise<SavedQueryData[]> {
  try {
    const response = await fetch(OFFLINE_HELPER_SAVED_QUERIES_URL, {
      cache: "no-store",
    });

    if (!response.ok) return loadSavedQueryData(uid);

    const payload =
      (await response.json()) as Partial<HelperSavedQueriesPackage>;

    if (
      payload.format !== "NAIADD_OFFLINE_SAVED_QUERIES_V1" ||
      payload.uid !== uid ||
      !Array.isArray(payload.data)
    ) {
      return loadSavedQueryData(uid);
    }

    const normalized = payload.data
      .map(normalizeSavedQuery)
      .filter((query): query is SavedQueryData => query !== null)
      .sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );

    window.localStorage.setItem(
      getSavedQueryStorageKey(uid),
      JSON.stringify(normalized),
    );

    window.dispatchEvent(
      new CustomEvent<SavedQueryData[]>(SAVED_QUERY_DATA_EVENT, {
        detail: normalized,
      }),
    );

    return normalized;
  } catch {
    return loadSavedQueryData(uid);
  }
}

export async function backupSavedQueriesToHelper(
  uid: string,
): Promise<void> {
  await writeSavedQueriesToHelper(uid, loadSavedQueryData(uid));
}

function normalizeSavedQuery(value: unknown): SavedQueryData | null {
  if (!value || typeof value !== "object") return null;

  const candidate = value as Partial<SavedQueryData>;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const name = typeof candidate.name === "string" ? candidate.name.trim() : "";

  if (!id || !name) return null;

  const createdAt =
    typeof candidate.createdAt === "string" && candidate.createdAt
      ? candidate.createdAt
      : new Date().toISOString();
  const updatedAt =
    typeof candidate.updatedAt === "string" && candidate.updatedAt
      ? candidate.updatedAt
      : createdAt;

  return {
    id,
    name,
    createdAt,
    updatedAt,
    session: normalizeSession(candidate.session),
  };
}

export function loadSavedQueryData(identity?: string): SavedQueryData[] {
  try {
    const stored = window.localStorage.getItem(getSavedQueryStorageKey(identity));
    if (!stored) return [];

    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .map(normalizeSavedQuery)
      .filter((query): query is SavedQueryData => query !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  } catch (error) {
    console.warn("Unable to load saved Query Data queries.", error);
    return [];
  }
}

function persistSavedQueryData(queries: SavedQueryData[]): SavedQueryData[] {
  const normalized = queries
    .map(normalizeSavedQuery)
    .filter((query): query is SavedQueryData => query !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  try {
    window.localStorage.setItem(
      getSavedQueryStorageKey(),
      JSON.stringify(normalized),
    );
    window.dispatchEvent(
      new CustomEvent<SavedQueryData[]>(SAVED_QUERY_DATA_EVENT, {
        detail: normalized,
      }),
    );
  } catch (error) {
    console.warn("Unable to save Query Data queries.", error);
  }

  const uid = auth.currentUser?.uid;
  if (uid) {
    void writeSavedQueriesToHelper(uid, normalized);
  }

  return normalized;
}

export function saveNamedQueryData(
  name: string,
  session: QueryDataSession,
  existingId?: string,
): SavedQueryData[] {
  const trimmedName = name.trim();
  if (!trimmedName) return loadSavedQueryData();

  const now = new Date().toISOString();
  const current = loadSavedQueryData();
  const matchingById = existingId
    ? current.find((query) => query.id === existingId)
    : undefined;
  const matchingByName = current.find(
    (query) => query.name.toLowerCase() === trimmedName.toLowerCase(),
  );
  const existing = matchingById ?? matchingByName;
  const id =
    existing?.id ??
    `query_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const saved: SavedQueryData = {
    id,
    name: trimmedName,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    session: normalizeSession(session),
  };

  return persistSavedQueryData([
    saved,
    ...current.filter((query) => query.id !== id),
  ]);
}

export function deleteSavedQueryData(id: string): SavedQueryData[] {
  return persistSavedQueryData(
    loadSavedQueryData().filter((query) => query.id !== id),
  );
}


export function saveAppliedQueryData(
  session: QueryDataSession,
  collectionIDs: string[],
  releaseRecords: AppliedReleaseRecord[] = [],
): AppliedQueryData {
  const applied: AppliedQueryData = {
    session: normalizeSession(session),
    collectionIDs: [...new Set(collectionIDs.map((value) => value.trim()).filter(Boolean))],
    releaseRecords,
    appliedAt: new Date().toISOString(),
    productionRevision: getProductionRevision(),
    ...(session.dataSources.includes("release") ? {releaseSource:"hosted" as const} : {}),
  };

  try {
    window.localStorage.setItem(APPLIED_QUERY_DATA_KEY, JSON.stringify(applied));
    window.dispatchEvent(
      new CustomEvent<AppliedQueryData>(APPLIED_QUERY_DATA_EVENT, {
        detail: applied,
      }),
    );
  } catch (error) {
    console.warn("Unable to save the applied Query Data result.", error);
  }

  return applied;
}

export function loadAppliedQueryData(): AppliedQueryData | null {
  try {
    const stored = window.localStorage.getItem(APPLIED_QUERY_DATA_KEY);
    if (!stored) return null;

    const candidate = JSON.parse(stored) as Partial<AppliedQueryData>;
    if (!candidate || typeof candidate !== "object") return null;
    if (!candidate.productionRevision || candidate.productionRevision !== getProductionRevision()) return null;
    if (normalizeSession(candidate.session).dataSources.includes("release") && candidate.releaseSource !== "hosted") return null;

    return {
      session: normalizeSession(candidate.session),
      collectionIDs: normalizeStringArray(candidate.collectionIDs),
      releaseRecords: Array.isArray(candidate.releaseRecords)
        ? candidate.releaseRecords.filter(
            (record): record is AppliedReleaseRecord =>
              Boolean(record && typeof record === "object" && typeof record.id === "string"),
          )
        : [],
      productionRevision: candidate.productionRevision,
      releaseSource: candidate.releaseSource,
      appliedAt:
        typeof candidate.appliedAt === "string"
          ? candidate.appliedAt
          : "",
    };
  } catch (error) {
    console.warn("Unable to load the applied Query Data result.", error);
    return null;
  }
}


// Saved query definitions are untouched. Applied results from either database must be
// reapplied after the production revision changes.
if (typeof window !== "undefined") {
  let revision=getProductionRevision();
  window.addEventListener(PRODUCTION_DATA_EVENT,()=>{
    const next=getProductionRevision();
    if(next!==revision){revision=next;window.dispatchEvent(new Event(APPLIED_QUERY_DATA_EVENT));}
  });
}
