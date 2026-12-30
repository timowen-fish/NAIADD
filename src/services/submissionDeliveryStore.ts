import type { SurveySubmission } from "../types/submission";
import { advanceDelivery, isDeliveryRecord, mergeDelivery, sameSurvey, type DeliveryRecord } from "./submissionDeliveryModel";

const HELPER = "http://127.0.0.1:43128/submission-delivery";
export const DELIVERY_CHANGED = "naiadd-submission-delivery-changed";
let database: Promise<IDBDatabase> | undefined;
const mirrored = new Map<string, string>();
function open(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const req = indexedDB.open("naiadd-submission-delivery-v1", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("deliveries", { keyPath: ["uid", "id"] }).createIndex("uid", "uid");
        req.result.createObjectStore("history");
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("Close other NAIADD tabs to open submission storage."));
    });
    void database.catch(() => { database = undefined; });
  }
  return database;
}
function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function listLocalDeliveries(uid: string): Promise<DeliveryRecord[]> {
  const db = await open();
  const records = await result(db.transaction("deliveries").objectStore("deliveries").index("uid").getAll(uid));
  if (records.some(r => !isDeliveryRecord(r, uid))) throw new Error("A saved delivery record is invalid. Preserve browser and workspace backups and contact NAIADD support.");
  return (records as DeliveryRecord[]).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export async function putDelivery(record: DeliveryRecord): Promise<DeliveryRecord> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("deliveries", "readwrite");
    const store = tx.objectStore("deliveries");
    const read = store.get([record.uid, record.id]);
    let saved = record;
    let problem: unknown;
    let changed = false;
    read.onsuccess = () => {
      try {
        saved = mergeDelivery(read.result, record);
        if (saved !== read.result) { store.put(saved); changed = true; }
      } catch (e) { problem = e; tx.abort(); }
    };
    tx.oncomplete = () => {
      if (changed) window.dispatchEvent(new CustomEvent(DELIVERY_CHANGED, { detail: { uid: record.uid, state: saved.state } }));
      resolve(saved);
    };
    tx.onabort = tx.onerror = () => reject(problem ?? tx.error ?? new Error("Submission queue storage failed."));
  });
}
export async function writeHistory(uid: string, records: SurveySubmission[]): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("history", "readwrite");
    tx.objectStore("history").put({ records, checkedAt: new Date().toISOString() }, uid);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
export async function readHistory(uid: string): Promise<{ records: SurveySubmission[]; checkedAt: string } | undefined> {
  const db = await open();
  return result(db.transaction("history").objectStore("history").get(uid));
}

// Update just the verified revision without disturbing unrelated cached history.
export async function cacheVerifiedRevision(uid: string, submission: SurveySubmission): Promise<void> {
  if (submission.metadata.ownerUid !== uid) throw new Error("Submission receipt owner mismatch.");
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("history", "readwrite");
    const store = tx.objectStore("history");
    const read = store.get(uid);
    read.onsuccess = () => {
      const cache = read.result as { records: SurveySubmission[]; checkedAt: string } | undefined;
      const records = new Map((cache?.records ?? []).map(item => [item.metadata.submissionId, item]));
      const previous = records.get(submission.metadata.submissionId);
      if (!previous || (previous.metadata.revision ?? 1) <= (submission.metadata.revision ?? 1)) {
        records.set(submission.metadata.submissionId, submission);
        store.put({ records: [...records.values()], checkedAt: cache?.checkedAt ?? "" }, uid);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Could not cache revision receipt."));
  });
}

// The helper is the bridge between localhost and the hosted app. Never
// claim the bridge works unless the new endpoint explicitly acknowledges it.
export async function restoreHelperDeliveries(uid: string): Promise<boolean> {
  for (const key of mirrored.keys()) if (key.startsWith(uid + ":")) mirrored.delete(key);
  try {
    const response = await fetch(HELPER + "?uid=" + encodeURIComponent(uid), { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!response.ok) return false;
    const body = await response.json();
    if (body?.version !== 1 || body.uid !== uid || !Array.isArray(body.records)) return false;
    const local = new Map((await listLocalDeliveries(uid)).map(r => [r.id, r]));
    for (const record of body.records) {
      if (!isDeliveryRecord(record, uid)) return false;
      const previous = local.get(record.id);
      if (previous && !sameSurvey(previous.submission, record.submission)) {
        const reason = "A different frozen copy exists in the workstation delivery queue. Both copies are preserved; contact the DBA before retrying.";
        if (previous.state !== "confirmed" && previous.lastError !== reason) {
          await putDelivery(advanceDelivery(previous, { state: "blocked", lastError: reason }));
        }
        continue;
      }
      const saved = await putDelivery(record);
      if (saved.updatedAt === record.updatedAt && saved.state === record.state) {
        mirrored.set(uid + ":" + record.id, record.updatedAt);
      }
    }
    return true;
  } catch (e) { console.warn("Workspace delivery recovery pending:", e); return false; }
}
export async function mirrorDelivery(record: DeliveryRecord): Promise<boolean> {
  const key = record.uid + ":" + record.id;
  if (mirrored.get(key) === record.updatedAt) return true;
  try {
    const response = await fetch(HELPER, {
      method: "PUT", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify(record), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const ack = await response.json();
    if (ack?.version !== 1 || !isDeliveryRecord(ack.record, record.uid)) return false;
    const saved = await putDelivery(ack.record);
    if (saved.updatedAt !== ack.record.updatedAt || saved.state !== ack.record.state) return false;
    mirrored.set(key, ack.record.updatedAt);
    return true;
  } catch (e) { console.warn("Workspace delivery backup pending:", e); return false; }
}
