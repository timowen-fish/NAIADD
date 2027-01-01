import { releaseSignature, releaseSnapshotRows } from "./releaseSnapshotModel";
import { doc, getDocFromServer } from "firebase/firestore";
import { auth, db } from "../firebase";
import { boundedDatabaseRequest, fetchProductionOverlay } from "./publishedDatasetReader";
import { activeRows, assertOverlay, collectionId, combineCollectionIndex, deltaSignature, projectRows, stableSerialize, validateCollectionIndex, type ProductionOverlay } from "./productionDataModel";

const SNAPSHOT_DB_NAME = "naiadd_snapshot_cache_v1";
const SNAPSHOT_DB_VERSION = 1;
const SNAPSHOT_STORE_NAME = "snapshotCache";

const SNAPSHOT_RECORD_ID = "currentSnapshot";
const COLLECTION_INDEX_RECORD_ID = "currentCollectionIndex";
const OVERLAY_RECORD_ID = "currentProductionOverlay";
export const PRODUCTION_DATA_EVENT = "naiadd:production-data-changed";
const SNAPSHOT_META_KEY = "naiadd_snapshot_meta_v1";

const OFFLINE_HELPER_BASE_URL = "http://127.0.0.1:43128";
const OFFLINE_HELPER_SNAPSHOT_URL = `${OFFLINE_HELPER_BASE_URL}/snapshot`;
const OFFLINE_HELPER_SNAPSHOT_META_URL = `${OFFLINE_HELPER_BASE_URL}/snapshot-meta`;
const OFFLINE_HELPER_SNAPSHOT_INDEX_URL = `${OFFLINE_HELPER_BASE_URL}/snapshot-index`;
const OFFLINE_HELPER_BUNDLE_URL = `${OFFLINE_HELPER_BASE_URL}/production-bundle`;
const OFFLINE_HELPER_BUNDLE_META_URL = `${OFFLINE_HELPER_BASE_URL}/production-bundle-meta`;
const OFFLINE_HELPER_BUNDLE_KEY_URL = `${OFFLINE_HELPER_BASE_URL}/production-bundle-key`;
const OFFLINE_HELPER_SNAPSHOT_KEY_URL = `${OFFLINE_HELPER_BASE_URL}/snapshot-key`;

export type SnapshotConfiguration = {
  active: boolean;
  version: string;
  snapshotUrl: string;
  snapshotIndexUrl?: string;
  snapshotKey: string;
};

export type SnapshotMetadata = {
  version: string;
  cachedAt: string;
  sizeBytes: number;
  snapshotUrl: string;
  encrypted: true;
  snapshotHmac?: string;
  keyFingerprint?: string;
  indexHmac?: string;
  dataRevision?: string;
  publishedCheckedAt?: string;
};

export type CachedSnapshot = {
  meta: SnapshotMetadata;
  blob: Blob;
};

export type CollectionIndexRecord = {
  CollectionID: string;
  rowStart: number;
  rowEnd: number;
  rowCount: number;
  Survey_Date?: string;
  Waterbody?: string;
  SiteID?: string;
  [key: string]: unknown;
};

export type SnapshotReadOptions = {
  columns?: string[];
  rowStart?: number;
  rowEnd?: number;
};

export type SnapshotSyncState =
  | "idle"
  | "cached"
  | "updated"
  | "offline"
  | "error";

export type SnapshotSyncStatus = {
  state: SnapshotSyncState;
  message: string;
  version?: string;
  sizeMB?: number;
  helperSynced?: boolean;
};

type SnapshotCacheRecord = {
  id: typeof SNAPSHOT_RECORD_ID;
  meta: SnapshotMetadata;
  blob: Blob;
};

type CollectionIndexCacheRecord = {
  id: typeof COLLECTION_INDEX_RECORD_ID;
  version: string;
  cachedAt: string;
  records: CollectionIndexRecord[];
};

type OverlayCacheRecord = { id: typeof OVERLAY_RECORD_ID; overlay: ProductionOverlay };
type ProductionCache = { snapshot: SnapshotCacheRecord; index: CollectionIndexCacheRecord | null; overlay: ProductionOverlay | null };
let cachedProduction: ProductionCache | null = null;
let productionRead: Promise<ProductionCache | null> | null = null;
let syncInFlight: Promise<SnapshotSyncStatus> | null = null;
let syncIsForced=false;
let restoreInFlight: Promise<boolean> | null = null;

function publishMetadata(meta: SnapshotMetadata | null) {
  try {
    if (meta) localStorage.setItem(SNAPSHOT_META_KEY, JSON.stringify(meta));
    else localStorage.removeItem(SNAPSHOT_META_KEY);
  } catch { /* IndexedDB remains authoritative. */ }
  window.dispatchEvent(new Event(PRODUCTION_DATA_EVENT));
}
export function productionRevisionFromMetadata(meta: SnapshotMetadata | null): string {
  return meta ? JSON.stringify([meta.version,meta.snapshotHmac ?? meta.cachedAt,meta.dataRevision ?? "legacy"]) : "";
}
export function getProductionRevision(): string { return productionRevisionFromMetadata(getCachedSnapshotMetadata()); }
if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (event.key === SNAPSHOT_META_KEY) {
    cachedProduction = null;
    productionRead = null;
    window.dispatchEvent(new Event(PRODUCTION_DATA_EVENT));
  }
});

type DataRow = Record<string, unknown>;

type EncryptedPayload = {
  format:
    | "naiadd_AES_256_CBC_HMAC_SHA256_V1"
    | "NAIADD_AES_256_CBC_HMAC_SHA256_V1"
    | "VADMA_AES_256_CBC_HMAC_SHA256_V1";
  algorithm?: string;
  integrity?: string;
  keyLengthBits?: number;
  iv: string;
  ciphertext: string;
  hmac: string;
};

function formatMegabytes(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 100) / 100;
}

function openSnapshotDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SNAPSHOT_DB_NAME, SNAPSHOT_DB_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;

      if (!database.objectStoreNames.contains(SNAPSHOT_STORE_NAME)) {
        database.createObjectStore(SNAPSHOT_STORE_NAME, { keyPath: "id" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onblocked = () => reject(new Error("Close other NAIADD tabs to open the production database."));
    request.onerror = () => {
      reject(
        request.error ??
          new Error("Unable to open the local NAIADD snapshot database."),
      );
    };
  });
}

// Snapshot, matching row-offset index and published data commit together. A
// failed request, validation, or quota error leaves the old transaction intact.
async function commitProduction(value: ProductionCache): Promise<void> {
  const database = await openSnapshotDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(SNAPSHOT_STORE_NAME, "readwrite");
      const store = tx.objectStore(SNAPSHOT_STORE_NAME);
      const previous = store.get(SNAPSHOT_RECORD_ID);
      previous.onsuccess = () => {
        const old = previous.result as SnapshotCacheRecord | undefined;
        if (old?.meta.publishedCheckedAt && (!value.overlay ||
            old.meta.publishedCheckedAt > value.overlay.checkedAt)) { tx.abort(); return; }
        store.put(value.snapshot);
        if (value.index) store.put(value.index); else store.delete(COLLECTION_INDEX_RECORD_ID);
        if (value.overlay) store.put({ id: OVERLAY_RECORD_ID, overlay: value.overlay });
        else store.delete(OVERLAY_RECORD_ID);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Production cache transaction failed."));
    });
  } finally { database.close(); }
  cachedProduction = value;
  publishMetadata(value.snapshot.meta);
}
async function readProductionCache(): Promise<ProductionCache | null> {
  if (cachedProduction) return cachedProduction;
  if (productionRead) return productionRead;
  const task = (async () => {
    const database = await openSnapshotDatabase();
    try {
      return await new Promise<ProductionCache | null>((resolve,reject) => {
        const tx = database.transaction(SNAPSHOT_STORE_NAME,"readonly");
        const store = tx.objectStore(SNAPSHOT_STORE_NAME);
        const snapshot = store.get(SNAPSHOT_RECORD_ID);
        const index = store.get(COLLECTION_INDEX_RECORD_ID);
        const overlay = store.get(OVERLAY_RECORD_ID);
        tx.oncomplete = () => {
          const base = snapshot.result as SnapshotCacheRecord | undefined;
          if (!base?.blob || !base.meta?.version) { resolve(null); return; }
          const idx = index.result as CollectionIndexCacheRecord | undefined;
          const candidate = (overlay.result as OverlayCacheRecord | undefined)?.overlay;
          let valid: ProductionOverlay | null = null;
          if (candidate) try { assertOverlay(candidate,base.meta.version,base.meta.snapshotHmac ?? "",base.meta.indexHmac ?? ""); valid = candidate; }
          catch (error) { console.warn("Published cache rejected:",error); }
          const safeBase=valid?base:{...base,meta:{...base.meta,publishedCheckedAt:undefined,dataRevision:undefined}};
          resolve({ snapshot: safeBase, index: idx?.version === base.meta.version ? idx : null, overlay: valid });
        };
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Production cache read failed."));
      });
    } finally { database.close(); }
  })();
  productionRead = task;
  try {
    const value = await task;
    // Never let an older read overwrite a concurrent commit or invalidation.
    if (productionRead === task && !cachedProduction) {
      const previousMeta=getCachedSnapshotMetadata();
      cachedProduction=value;
      const meta=value?.snapshot.meta??null;
      if(JSON.stringify(previousMeta)!==JSON.stringify(meta))publishMetadata(meta);
    }
    return cachedProduction ?? value;
  } finally { if (productionRead === task) productionRead = null; }
}
function validateConfiguration(value: unknown): SnapshotConfiguration {
  if (!value || typeof value !== "object") {
    throw new Error("Snapshot configuration was empty.");
  }

  const configuration = value as Partial<SnapshotConfiguration>;

  if (configuration.active !== true) {
    throw new Error("The production NAIADD snapshot is not active.");
  }

  if (
    typeof configuration.version !== "string" ||
    configuration.version.trim() === ""
  ) {
    throw new Error("Snapshot configuration is missing a version.");
  }

  if (
    typeof configuration.snapshotUrl !== "string" ||
    configuration.snapshotUrl.trim() === ""
  ) {
    throw new Error("Snapshot configuration is missing a snapshot URL.");
  }

  if (
    typeof configuration.snapshotKey !== "string" ||
    !/^[0-9a-fA-F]{128}$/.test(configuration.snapshotKey.trim())
  ) {
    throw new Error(
      "Snapshot configuration requires a 128-character hexadecimal CBC/HMAC key.",
    );
  }

  return {
    active: true,
    version: configuration.version.trim(),
    snapshotUrl: configuration.snapshotUrl.trim(),
    snapshotIndexUrl:
      typeof configuration.snapshotIndexUrl === "string" &&
      configuration.snapshotIndexUrl.trim() !== ""
        ? configuration.snapshotIndexUrl.trim()
        : undefined,
    snapshotKey: configuration.snapshotKey.trim(),
  };
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);

  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }

  return bytes;
}

function base64ToBytes(value: string): Uint8Array {
  const cleaned = value.trim().replace(/^data:.*?;base64,/, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatenateBytes(parts: Uint8Array[]): Uint8Array {
  const totalLength = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;

  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }

  return result;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let difference = 0;

  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }

  return difference === 0;
}

function parseEncryptedPayload(text: string): EncryptedPayload {
  const trimmed = text.trim();

  let jsonText = trimmed;

  if (!trimmed.startsWith("{")) {
    jsonText = new TextDecoder().decode(base64ToBytes(trimmed)).trim();
  }

  const payload = JSON.parse(jsonText) as Partial<EncryptedPayload>;

  const supportedFormats = new Set<EncryptedPayload["format"]>([
    "naiadd_AES_256_CBC_HMAC_SHA256_V1",
    "NAIADD_AES_256_CBC_HMAC_SHA256_V1",
    "VADMA_AES_256_CBC_HMAC_SHA256_V1",
  ]);

  if (
    typeof payload.format !== "string" ||
    !supportedFormats.has(payload.format as EncryptedPayload["format"])
  ) {
    throw new Error(
      `Unsupported NAIADD snapshot encryption format: ${String(
        payload.format ?? "missing",
      )}`,
    );
  }

  if (
    typeof payload.iv !== "string" ||
    typeof payload.ciphertext !== "string" ||
    typeof payload.hmac !== "string"
  ) {
    throw new Error("Encrypted NAIADD payload is incomplete.");
  }

  return payload as EncryptedPayload;
}

async function decryptPayload(
  payload: EncryptedPayload,
  keyHex: string,
): Promise<ArrayBuffer> {
  const keyBytes = hexToBytes(keyHex);

  if (keyBytes.length !== 64) {
    throw new Error("Snapshot decryption key must contain exactly 64 bytes.");
  }

  const aesKeyBytes = keyBytes.slice(0, 32);
  const hmacKeyBytes = keyBytes.slice(32, 64);
  const iv = base64ToBytes(payload.iv);
  const ciphertext = base64ToBytes(payload.ciphertext);
  const expectedHmac = base64ToBytes(payload.hmac);

  const hmacKey = await crypto.subtle.importKey(
    "raw",
    bytesToArrayBuffer(hmacKeyBytes),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );

  const macInput = concatenateBytes([
    new TextEncoder().encode(payload.format),
    iv,
    ciphertext,
  ]);

  const calculatedHmac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      hmacKey,
      bytesToArrayBuffer(macInput),
    ),
  );

  if (!constantTimeEqual(calculatedHmac, expectedHmac)) {
    throw new Error("Snapshot integrity validation failed.");
  }

  const aesKey = await crypto.subtle.importKey(
    "raw",
    bytesToArrayBuffer(aesKeyBytes),
    { name: "AES-CBC" },
    false,
    ["decrypt"],
  );

  return crypto.subtle.decrypt(
    {
      name: "AES-CBC",
      iv: bytesToArrayBuffer(iv),
    },
    aesKey,
    bytesToArrayBuffer(ciphertext),
  );
}

async function fetchEncryptedPayloadText(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    signal: AbortSignal.timeout(120000),
  });

  if (!response.ok) {
    throw new Error(
      `Snapshot request failed: ${response.status} ${response.statusText}`,
    );
  }

  return response.text();
}

async function fetchEncryptedPayload(url: string): Promise<EncryptedPayload> {
  return parseEncryptedPayload(await fetchEncryptedPayloadText(url));
}


function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i=0;i<bytes.length;i+=16384) binary += String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(binary);
}
async function encryptOverlay(value: ProductionOverlay, keyHex: string): Promise<string> {
  const format = "NAIADD_AES_256_CBC_HMAC_SHA256_V1";
  const keyBytes = hexToBytes(keyHex);
  const aes = await crypto.subtle.importKey("raw", bytesToArrayBuffer(keyBytes.slice(0,32)), {name:"AES-CBC"}, false, ["encrypt"]);
  const hmac = await crypto.subtle.importKey("raw", bytesToArrayBuffer(keyBytes.slice(32)), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name:"AES-CBC",iv},aes,new TextEncoder().encode(JSON.stringify(value))));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC",hmac,bytesToArrayBuffer(concatenateBytes([new TextEncoder().encode(format),iv,ciphertext]))));
  return JSON.stringify({format,iv:bytesToBase64(iv),ciphertext:bytesToBase64(ciphertext),hmac:bytesToBase64(mac)});
}
async function helperGet(url: string, timeout = 4000): Promise<Response> {
  return fetch(url,{cache:"no-store",signal:AbortSignal.timeout(timeout)});
}
async function mirrorProduction(value: ProductionCache, key: string, encryptedSnapshot?: string, encryptedIndex?: string): Promise<{confirmed:boolean;legacyFilesSynced:boolean}> {
  try {
    const status = await helperGet(OFFLINE_HELPER_BASE_URL + "/status");
    if (!status.ok || (await status.json()).productionBundleVersion !== 1 || !value.overlay) return {confirmed:false,legacyFilesSynced:false};
    // Never modify an older helper's snapshot files. The upgraded helper
    // commits a single complete bundle, preserving the old one on failure.
    const response=await fetch(OFFLINE_HELPER_BUNDLE_URL,{
      method:"PUT",headers:{"Content-Type":"application/json"},signal:AbortSignal.timeout(120000),
      body:JSON.stringify({format:"NAIADD_PRODUCTION_BUNDLE_V1",meta:value.snapshot.meta,
        snapshot:encryptedSnapshot ? JSON.stringify(parseEncryptedPayload(encryptedSnapshot)) : undefined,index:encryptedIndex ? JSON.stringify(parseEncryptedPayload(encryptedIndex)) : undefined,overlay:await encryptOverlay(value.overlay,key),snapshotKey:key})
    });
    if (!response.ok) throw new Error(`Workspace production bundle write failed (${response.status}).`);
    const ack=await response.json();
    return {confirmed:ack.ok===true,legacyFilesSynced:ack.legacyFilesSynced===true};
  } catch (error) { console.warn("Workspace production copy was not confirmed:",error); return {confirmed:false,legacyFilesSynced:false}; }
}
async function restoreHelper(): Promise<boolean> {
  try {
    const current = await readProductionCache();
    const statusResponse=await helperGet(OFFLINE_HELPER_BASE_URL+"/status");
    if (!statusResponse.ok) return false;
    const newHelper=(await statusResponse.json()).productionBundleVersion===1;
    let modern=false;
    let metaResponse:Response;
    if (newHelper) {
      metaResponse=await helperGet(OFFLINE_HELPER_BUNDLE_META_URL,15000);
      modern=metaResponse.ok;
      // A corrupt modern bundle is not silently replaced with stale legacy data.
      if (!modern && metaResponse.status!==404) return false;
    }
    if (!modern) metaResponse=await helperGet(OFFLINE_HELPER_SNAPSHOT_META_URL);
    if (!metaResponse!.ok) return false;
    const meta=await metaResponse!.json() as SnapshotMetadata;
    if (!meta?.version || !Number.isFinite(Date.parse(meta.cachedAt))) return false;
    const localMeta=current?.snapshot.meta;
    const incomingTime=Date.parse(meta.publishedCheckedAt ?? meta.cachedAt);
    const localTime=Date.parse(localMeta?.publishedCheckedAt ?? localMeta?.cachedAt ?? "");
    if(localMeta && (localTime>incomingTime || (localTime===incomingTime && current?.index && current.overlay))) return false;
    if(current?.overlay && !modern) return false;
    let encryptedBase:string,encryptedIndex:string,encryptedOverlay:string|undefined,key:string;
    if (modern) {
      const [bundleResponse,keyResponse]=await Promise.all([helperGet(OFFLINE_HELPER_BUNDLE_URL,120000),helperGet(OFFLINE_HELPER_BUNDLE_KEY_URL,15000)]);
      if(!bundleResponse.ok||!keyResponse.ok)return false;
      const bundle=await bundleResponse.json();
      const keyPackage=await keyResponse.json();
      if(bundle.format!=="NAIADD_PRODUCTION_BUNDLE_V1" || bundle.meta?.publishedCheckedAt!==meta.publishedCheckedAt ||
          keyPackage.snapshotHmac!==meta.snapshotHmac) throw new Error("Workspace production bundle changed during restoration.");
      encryptedBase=bundle.snapshot;encryptedIndex=bundle.index;encryptedOverlay=bundle.overlay;key=String(keyPackage.snapshotKey??"").trim();
    } else {
      const [base,index,keyResponse]=await Promise.all([helperGet(OFFLINE_HELPER_SNAPSHOT_URL,120000),helperGet(OFFLINE_HELPER_SNAPSHOT_INDEX_URL,120000),helperGet(OFFLINE_HELPER_SNAPSHOT_KEY_URL)]);
      if(!base.ok||!index.ok||!keyResponse.ok)return false;
      encryptedBase=await base.text();encryptedIndex=await index.text();key=String((await keyResponse.json()).snapshotKey??"").trim();
    }
    if(!/^[0-9a-fA-F]{128}$/.test(key))return false;
    const basePayload=parseEncryptedPayload(encryptedBase);
    const indexPayload=parseEncryptedPayload(encryptedIndex);
    if ((meta.snapshotHmac && meta.snapshotHmac!==basePayload.hmac) || (meta.indexHmac && meta.indexHmac!==indexPayload.hmac))
      throw new Error("Workspace snapshot and index fingerprints do not match.");
    const [base,indexBytes]=await Promise.all([decryptPayload(basePayload,key),decryptPayload(indexPayload,key)]);
    const records=normalizeIndexRecords(JSON.parse(new TextDecoder().decode(indexBytes)));
    let overlay:ProductionOverlay|null=null;
    if(modern){
      if(!encryptedOverlay)throw new Error("Missing encrypted published-data overlay.");
      const candidate:unknown=JSON.parse(new TextDecoder().decode(await decryptPayload(parseEncryptedPayload(encryptedOverlay),key)));
      assertOverlay(candidate,meta.version,basePayload.hmac,indexPayload.hmac);
      if(candidate.checkedAt!==meta.publishedCheckedAt)throw new Error("Workspace production manifest is incomplete.");
      overlay=candidate;
    }
    const restoredMeta={...meta,sizeBytes:base.byteLength,encrypted:true as const,snapshotHmac:basePayload.hmac,indexHmac:indexPayload.hmac};
    if(!modern){delete restoredMeta.publishedCheckedAt;delete restoredMeta.dataRevision;}
    await commitProduction({snapshot:{id:SNAPSHOT_RECORD_ID,meta:restoredMeta,blob:new Blob([base])},
      index:{id:COLLECTION_INDEX_RECORD_ID,version:meta.version,cachedAt:meta.cachedAt,records},overlay});
    return true;
  } catch(error){console.warn("Workspace production recovery skipped:",error);return false;}
}
export function restoreSnapshotFromHelper(): Promise<boolean> {
  if (restoreInFlight) return restoreInFlight;
  if (syncInFlight) return Promise.resolve(false);
  const task = restoreHelper();
  restoreInFlight = task;
  void task.finally(() => { if (restoreInFlight === task) restoreInFlight = null; });
  return task;
}
function normalizeIndexRecords(value: unknown): CollectionIndexRecord[] {
  return validateCollectionIndex(value);
}

function coerceParquetValue(value: unknown): unknown {
  return typeof value === "bigint" ? Number(value) : value;
}

function coerceParquetRow(row: DataRow): DataRow {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      coerceParquetValue(value),
    ]),
  );
}

async function getAvailableParquetColumns(
  file: ArrayBuffer,
): Promise<string[] | null> {
  try {
    const hyparquet: typeof import("hyparquet") = await import("hyparquet");
    const metadata = await hyparquet.parquetMetadataAsync(file);
    const schema = hyparquet.parquetSchema(metadata);

    return Array.isArray(schema.children)
      ? schema.children
          .map((child) => child.element?.name)
          .filter((name): name is string => typeof name === "string")
      : [];
  } catch (error) {
    console.warn("Unable to read Parquet column metadata.", error);
    return null;
  }
}

export async function fetchSnapshotConfiguration(): Promise<SnapshotConfiguration> {
  const reference = doc(db, "snapshotKeys", "current");
  const snapshot = await boundedDatabaseRequest(getDocFromServer(reference), "Snapshot configuration");
  if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) throw new Error("Snapshot configuration is not server confirmed.");

  if (!snapshot.exists()) {
    throw new Error("Firestore snapshotKeys/current was not found.");
  }

  return validateConfiguration(snapshot.data());
}

export async function downloadSnapshotBlob(
  snapshotUrl: string,
  snapshotKey: string,
): Promise<Blob> {
  const payload = await fetchEncryptedPayload(snapshotUrl);
  const decrypted = await decryptPayload(payload, snapshotKey);

  if (decrypted.byteLength < 8) {
    throw new Error("Decrypted snapshot was empty or invalid.");
  }

  return new Blob([decrypted], {
    type: "application/octet-stream",
  });
}

export async function downloadCollectionIndex(
  snapshotIndexUrl: string,
  snapshotKey: string,
): Promise<CollectionIndexRecord[]> {
  const payload = await fetchEncryptedPayload(snapshotIndexUrl);
  const decrypted = await decryptPayload(payload, snapshotKey);
  const json = new TextDecoder("utf-8").decode(decrypted);

  return normalizeIndexRecords(JSON.parse(json));
}

export function getCachedSnapshotMetadata(): SnapshotMetadata | null {
  if(cachedProduction) return cachedProduction.snapshot.meta;
  let stored: string | null;
  try { stored = localStorage.getItem(SNAPSHOT_META_KEY); } catch { return null; }

  if (!stored) {
    return null;
  }

  try {
    return JSON.parse(stored) as SnapshotMetadata;
  } catch {
    try { localStorage.removeItem(SNAPSHOT_META_KEY); } catch { /* unavailable */ }
    return null;
  }
}

async function getProductionCache(): Promise<ProductionCache | null> {
  let value = await readProductionCache();
  if (!value) {
    if(syncInFlight) await syncInFlight.catch(()=>undefined);
    else await restoreSnapshotFromHelper();
    value=await readProductionCache();
  }
  return value;
}
export async function getCachedSnapshot(): Promise<CachedSnapshot | null> {
  const value = await getProductionCache();
  return value ? {meta:value.snapshot.meta,blob:value.snapshot.blob} : null;
}
export async function getCachedCollectionIndex(): Promise<CollectionIndexRecord[] | null> {
  return (await getProductionCache())?.index?.records ?? null;
}
export async function ensureCollectionIndex(): Promise<CollectionIndexRecord[]> {
  const index = await getCachedCollectionIndex();
  if (!index) throw new Error("No matching local NAIADD collection index. Use Sync Database while signed in online.");
  return index;
}
export async function getCachedProductionOverlay(): Promise<ProductionOverlay | null> {
  return (await getProductionCache())?.overlay ?? null;
}

async function performSync(force: boolean, supplied?: SnapshotConfiguration): Promise<SnapshotSyncStatus> {
  // Await a restore already started by the login flow; do not race cache writes.
  if (restoreInFlight) await restoreInFlight;
  const old = await readProductionCache();
  if (!navigator.onLine || !auth.currentUser) return {
    state: old ? "cached" : "offline",
    message: old ? "Offline or not signed in to Firebase. Using the last locally available database; no server sync was performed." : "Sign in online to download the NAIADD production database.",
    version: old?.snapshot.meta.version,
  };
  const uid = auth.currentUser.uid;
  const configuration = supplied ?? await fetchSnapshotConfiguration();
  if (!configuration.snapshotIndexUrl) throw new Error("The production snapshot has no collection index URL. Previous cached data retained.");
  const keyDigest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(configuration.snapshotKey));
  const keyFingerprint=Array.from(new Uint8Array(keyDigest),b=>b.toString(16).padStart(2,"0")).join("");
  let snapshot = old?.snapshot;
  let index = old?.index;
  let encryptedSnapshot: string | undefined;
  let encryptedIndex: string | undefined;
  if (force || !snapshot || !index || snapshot.meta.version !== configuration.version ||
      !snapshot.meta.snapshotHmac || !snapshot.meta.indexHmac || snapshot.meta.snapshotUrl !== configuration.snapshotUrl || snapshot.meta.keyFingerprint !== keyFingerprint) {
    [encryptedSnapshot,encryptedIndex] = await Promise.all([
      fetchEncryptedPayloadText(configuration.snapshotUrl),
      fetchEncryptedPayloadText(configuration.snapshotIndexUrl)
    ]);
    const basePayload = parseEncryptedPayload(encryptedSnapshot);
    const indexPayload = parseEncryptedPayload(encryptedIndex);
    const [bytes,indexBytes] = await Promise.all([decryptPayload(basePayload,configuration.snapshotKey),decryptPayload(indexPayload,configuration.snapshotKey)]);
    const columns = await getAvailableParquetColumns(bytes);
    if (!columns?.length) throw new Error("Downloaded production snapshot is not readable Parquet.");
    const records = normalizeIndexRecords(JSON.parse(new TextDecoder().decode(indexBytes)));
    const blob = new Blob([bytes]);
    const cachedAt = new Date().toISOString();
    snapshot = {id:SNAPSHOT_RECORD_ID,blob,meta:{version:configuration.version,cachedAt,sizeBytes:blob.size,snapshotUrl:configuration.snapshotUrl,encrypted:true,keyFingerprint,snapshotHmac:basePayload.hmac,indexHmac:indexPayload.hmac}};
    index = {id:COLLECTION_INDEX_RECORD_ID,version:configuration.version,cachedAt,records};
  }
  if (!snapshot || !index || !snapshot.meta.snapshotHmac || !snapshot.meta.indexHmac) throw new Error("No complete downloaded snapshot.");
  const overlay = await fetchProductionOverlay(configuration.version,snapshot.meta.snapshotHmac,snapshot.meta.indexHmac,old?.overlay ?? null,force);
  assertOverlay(overlay,configuration.version,snapshot.meta.snapshotHmac,snapshot.meta.indexHmac);
  const latest = await fetchSnapshotConfiguration();
  if (latest.version !== configuration.version || latest.snapshotKey !== configuration.snapshotKey ||
      latest.snapshotUrl !== configuration.snapshotUrl || latest.snapshotIndexUrl !== configuration.snapshotIndexUrl ||
      auth.currentUser?.uid !== uid) throw new Error("Production configuration or account changed during sync. Retry Sync Database.");
  const revisionBytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(stableSerialize([deltaSignature(overlay.index),overlay.registeredSites,releaseSignature(overlay.release)])));
  const dataRevision = Array.from(new Uint8Array(revisionBytes),b => b.toString(16).padStart(2,"0")).join("");
  const value: ProductionCache = {snapshot:{...snapshot,meta:{...snapshot.meta,dataRevision,publishedCheckedAt:overlay.checkedAt}},index,overlay};
  await commitProduction(value);
  const workspace = await mirrorProduction(value,configuration.snapshotKey,encryptedSnapshot,encryptedIndex);
  const helperSynced=workspace.confirmed;
  const rows = overlay.index.activeDeltas.reduce((sum,d)=>sum+d.rowCount,0);
  return {
    state:"updated",version:configuration.version,sizeMB:formatMegabytes(snapshot.blob.size),helperSynced,
    message:`Synchronized snapshot ${configuration.version} and ${rows.toLocaleString()} published survey rows; ${overlay.release ? releaseSnapshotRows(overlay.release).length.toLocaleString() : "0"} release snapshot rows (${overlay.release?.baseVersion ?? "not loaded"}; ${overlay.release?.hostedFingerprint ? "hosted base" : "bundled migration base"}). ${helperSynced ? (workspace.legacyFilesSynced ? "Workspace copy and compatibility files confirmed." : "Workspace bundle confirmed; legacy snapshot files need a refresh.") : "Browser copy confirmed; workspace copy not confirmed (helper may be unavailable or outdated)."}`
  };
}
function runSync(force: boolean, configuration?: SnapshotConfiguration): Promise<SnapshotSyncStatus> {
  if (syncInFlight) {
    if(force && !syncIsForced) return syncInFlight.catch(()=>undefined).then(()=>runSync(true,configuration));
    return syncInFlight;
  }
  const task = performSync(force, configuration);
  syncInFlight = task; syncIsForced=force;
  void task.then(() => { if (syncInFlight === task) syncInFlight = null; }, () => { if (syncInFlight === task) syncInFlight = null; });
  return task;
}
export async function syncSnapshotIfNeeded(): Promise<SnapshotSyncStatus> { if (!getCachedSnapshotMetadata() && !syncInFlight) await restoreSnapshotFromHelper(); return runSync(false); }
export async function forceSyncSnapshot(supplied?: SnapshotConfiguration): Promise<SnapshotSyncStatus> { if (!getCachedSnapshotMetadata() && !syncInFlight) await restoreSnapshotFromHelper(); return runSync(true,supplied); }
// A publish can complete while another sync is already reading the old index.
export async function refreshPublishedDataAfterPublication(): Promise<SnapshotSyncStatus> {
  if(syncInFlight) await syncInFlight.catch(()=>undefined);
  return runSync(false);
}


export async function readSnapshotRows(
  options: SnapshotReadOptions = {},
): Promise<DataRow[]> {
  const cached = await getCachedSnapshot();
  return readBaseRows(cached, options);
}

async function readBaseRows(cached: CachedSnapshot | null, options: SnapshotReadOptions = {}): Promise<DataRow[]> {
  if (!cached?.blob) {
    throw new Error("No cached NAIADD snapshot is available.");
  }

  const file = await cached.blob.arrayBuffer();
  const hyparquet: typeof import("hyparquet") = await import("hyparquet");
  const compressorModule: typeof import("hyparquet-compressors") =
    await import("hyparquet-compressors");

  const availableColumns = await getAvailableParquetColumns(file);

  const requestedColumns =
    options.columns && options.columns.length > 0
      ? [...new Set(options.columns)]
      : undefined;

  const columns =
    requestedColumns && availableColumns
      ? requestedColumns.filter((column) =>
          availableColumns.includes(column),
        )
      : requestedColumns;

  const rows = (await hyparquet.parquetReadObjects({
    file,
    columns,
    rowStart: options.rowStart,
    rowEnd: options.rowEnd,
    compressors: compressorModule.compressors,
  })) as DataRow[];

  return rows.map(coerceParquetRow);
}

async function readBaseCollection(value: ProductionCache, id: string): Promise<DataRow[]> {
  if (!value.index) throw new Error("The matching cached collection index is missing. Sync Database.");
  const matches=value.index.records.filter(r=>r.CollectionID===id);
  const rows:DataRow[]=[];
  for(const match of matches) {
    const part=await readBaseRows(value.snapshot,{rowStart:Math.max(0,match.rowStart-1),rowEnd:match.rowEnd});
    if(part.length!==match.rowCount || part.some(row=>collectionId(row)!==id))
      throw new Error(`Cached collection index does not match ${id}. Use Sync Database; no mismatched rows were returned.`);
    for(const row of part)rows.push(row);
  }
  return rows;
}
export async function readSnapshotCollectionRows(collectionID: string): Promise<DataRow[]> {
  const value = await getProductionCache();
  if (!value) throw new Error("No cached NAIADD snapshot.");
  const rows = await readBaseCollection(value, collectionID.trim());
  if (!rows.length) throw new Error(`CollectionID ${collectionID} was not found in the collection index.`);
  return rows;
}
// All production readers use the same atomic base + published overlay. Never
// include drafts, pending submissions, or registered-site-only rows in statistics.
export async function readProductionDataset(options: Pick<SnapshotReadOptions,"columns"> = {}) {
  const value=await getProductionCache();
  if(!value)throw new Error("No cached NAIADD production database. Sync Database while online.");
  const base=await readBaseRows(value.snapshot,options);
  const delta=projectRows(activeRows(value.overlay),options.columns);
  return {rows:base.concat(delta),meta:value.snapshot.meta,overlay:value.overlay,baseRowCount:base.length,deltaRowCount:delta.length};
}
// Read the rows and their metadata from one committed release snapshot.
export async function readReleaseSnapshotDataset() {
  const value = await getProductionCache();
  const release = value?.overlay?.release;
  return release ? {rows:releaseSnapshotRows(release),baseVersion:release.baseVersion,
    hosted:!!release.hostedFingerprint,checkedAt:release.checkedAt,productionRevision:productionRevisionFromMetadata(value!.snapshot.meta),
    publishedRowCount:release.deltas.reduce((sum,d)=>sum+d.rows.length,0)} : null;
}
// null means this workstation has not yet synchronized the release snapshot.
export async function readReleaseSnapshotRows(): Promise<DataRow[] | null> {
  return (await readReleaseSnapshotDataset())?.rows ?? null;
}
export async function readProductionRows(options: Pick<SnapshotReadOptions,"columns"> = {}): Promise<DataRow[]> {
  return (await readProductionDataset(options)).rows;
}
export async function readProductionCollection(id:string) {
  const value=await getProductionCache();
  if(!value)throw new Error("No cached NAIADD production database.");
  const base=await readBaseCollection(value,id.trim());
  const delta=activeRows(value.overlay).filter(row=>collectionId(row)===id.trim());
  return {rows:base.concat(delta),baseRowCount:base.length,deltaRowCount:delta.length};
}
export async function readProductionCollectionRows(id: string): Promise<DataRow[]> {
  return (await readProductionCollection(id)).rows;
}
export async function getProductionCatalog() {
  const value=await getProductionCache();
  return value?.index?{collectionIndex:combineCollectionIndex(value.index.records,activeRows(value.overlay)),overlay:value.overlay,meta:value.snapshot.meta}:null;
}
export async function getProductionCollectionIndex(): Promise<CollectionIndexRecord[] | null> {
  return (await getProductionCatalog())?.collectionIndex??null;
}
export async function readProductionColumnNames(): Promise<string[]> {
  const value = await getProductionCache();
  if (!value) throw new Error("No cached NAIADD production database.");
  const columns = new Set(await getAvailableParquetColumns(await value.snapshot.blob.arrayBuffer()) ?? []);
  for (const row of activeRows(value.overlay)) for (const name of Object.keys(row)) columns.add(name);
  return [...columns];
}

export async function readSnapshotColumnNames(): Promise<string[]> {
  const cached = await getCachedSnapshot();

  if (!cached?.blob) {
    throw new Error("No cached NAIADD snapshot is available.");
  }

  const columns = await getAvailableParquetColumns(
    await cached.blob.arrayBuffer(),
  );

  return columns ?? [];
}

export async function clearSnapshotCache(): Promise<void> {
  if (syncInFlight) throw new Error("Wait for the active database synchronization.");
  const database = await openSnapshotDatabase();
  try {
    await new Promise<void>((resolve,reject)=>{
      const tx=database.transaction(SNAPSHOT_STORE_NAME,"readwrite");
      tx.objectStore(SNAPSHOT_STORE_NAME).clear();
      tx.oncomplete=()=>resolve();
      tx.onabort=tx.onerror=()=>reject(tx.error);
    });
  } finally {database.close();}
  cachedProduction=null; productionRead=null;
  publishMetadata(null);
}

// ---------------------------------------------------------------------
// Backwards compatibility aliases (temporary)
// ---------------------------------------------------------------------

export function getCachedVadmaSnapshotMeta() {
  return getCachedSnapshotMetadata();
}

export async function readCachedVadmaSnapshotRows(
  options?: SnapshotReadOptions,
) {
  return readProductionRows(options);
}


export async function getCachedVadmaCollectionIndex() {
  return getProductionCollectionIndex();
}


export async function readCachedVadmaSnapshotCollectionRows(
  collectionID: string,
) {
  return readProductionCollectionRows(collectionID);
}


export async function readCachedVadmaSnapshotColumnNames() {
  return readProductionColumnNames();
}
