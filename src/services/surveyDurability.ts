// Browser persistence and a durable outbox for the NAIADD Offline Helper.
// The browser origin (online vs localhost) may change, but the helper's
// workspace and permanent archives do not.
import type { SurveySession } from "../types/surveySession";
import type { SurveySubmission } from "../types/submission";
import { mergeSurveyStates } from "./surveyStateMerge";

export type LocalSurveyState = {
  drafts: SurveySession[];
  activeSession: SurveySession | null;
  deletedDrafts: Record<string, string>;
  activeUpdatedAt: string;
};

type ArchiveJob = {
  id?: number;
  uid: string;
  kind: "survey-state" | "submission-archive";
  body: unknown;
};

const HELPER = "http://127.0.0.1:43128";
const DB_NAME = "naiadd-survey-storage-v1";
let database: Promise<IDBDatabase> | undefined;
const draining = new Map<string, Promise<boolean>>();

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("state");
      const outbox = db.createObjectStore("outbox", { keyPath: "id", autoIncrement: true });
      outbox.createIndex("uid", "uid");
      db.createObjectStore("submissionAttempts", { autoIncrement: true });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("Survey database could not be opened."));
    request.onblocked = () => reject(new Error("Close other NAIADD tabs to upgrade survey storage."));
  });
  database = opening;
  void opening.catch(() => { if (database === opening) database = undefined; });
  return opening;
}

function complete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Survey storage transaction failed."));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Survey storage read failed."));
  });
}

export async function readBrowserSurveyState(uid: string): Promise<LocalSurveyState | undefined> {
  const db = await openDatabase();
  return result(db.transaction("state", "readonly").objectStore("state").get(uid));
}

export async function commitBrowserSurveyState(uid: string, state: LocalSurveyState): Promise<LocalSurveyState> {
  const db = await openDatabase();
  // Read/merge/write in the same transaction. Two tabs cannot silently
  // replace each other's unrelated draft lists.
  const tx = db.transaction(["state", "outbox"], "readwrite");
  const finished = complete(tx);
  const store = tx.objectStore("state");
  let merged = state;
  const read = store.get(uid);
  read.onsuccess = () => {
    try {
      if (read.result) merged = mergeSurveyStates(uid, read.result as LocalSurveyState, state);
      store.put(merged, uid);
      // Archive the actual incoming revision, even if a newer revision from
      // another tab won the current-state merge.
      tx.objectStore("outbox").add({
        uid, kind: "survey-state",
        body: { format: "NAIADD_OFFLINE_USER_STATE_V1", uid, updatedAt: new Date().toISOString(), data: state },
      } satisfies ArchiveJob);
    } catch { tx.abort(); }
  };
  await finished;
  return merged;
}

export async function commitSubmissionAttempt(submission: SurveySubmission): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(["submissionAttempts", "outbox"], "readwrite");
  const finished = complete(tx);
  tx.objectStore("submissionAttempts").add({ submission, savedAt: new Date().toISOString() });
  tx.objectStore("outbox").add({
    uid: submission.metadata.ownerUid, kind: "submission-archive", body: submission,
  } satisfies ArchiveJob);
  await finished;
}

async function nextJob(uid: string): Promise<ArchiveJob | undefined> {
  const db = await openDatabase();
  return result(db.transaction("outbox", "readonly").objectStore("outbox").index("uid").get(uid));
}

async function acknowledgeJob(id: number): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("outbox", "readwrite");
  const done = complete(tx);
  tx.objectStore("outbox").delete(id);
  await done;
}

export async function readHelperSurveyState(uid: string): Promise<LocalSurveyState | null> {
  // Query support is new; keep the legacy unqualified endpoint readable.
  for (const url of [`${HELPER}/survey-state?uid=${encodeURIComponent(uid)}`, `${HELPER}/survey-state`]) {
    try {
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.format === "NAIADD_OFFLINE_USER_STATE_V1" && data.uid === uid && data.data) {
        return {
          ...data.data,
          activeUpdatedAt: data.data.activeUpdatedAt || data.updatedAt || "",
          deletedDrafts: data.data.deletedDrafts ?? {},
        } as LocalSurveyState;
      }
    } catch {
      // No current helper (or an older helper returned the offline app HTML).
    }
  }
  return null;
}

export function flushHelperArchives(uid: string): Promise<boolean> {
  const running = draining.get(uid);
  if (running) return running.then(async (ok) => ok && !(await nextJob(uid)));
  const task: Promise<boolean> = (async (): Promise<boolean> => {
    if (!(await nextJob(uid))) return true;
    // Do not PUT state into an older helper that would replace its only
    // recoverable copy without first making a physical archive.
    try {
      const capability = await fetch(`${HELPER}/survey-archive-capabilities`, {
        cache: "no-store", signal: AbortSignal.timeout(3000),
      });
      if (!capability.ok || (await capability.json())?.archiveVersion !== 1) return false;
    } catch { return false; }
    // Bound a single burst; remaining jobs are automatically retried.
    for (let i = 0; i < 25; i++) {
      const job = await nextJob(uid);
      if (!job) return true;
      try {
        const res = await fetch(`${HELPER}/${job.kind}`, {
          method: "PUT", headers: { "Content-Type": "application/json" },
          cache: "no-store", signal: AbortSignal.timeout(8000),
          body: JSON.stringify(job.body),
        });
        if (!res.ok) return false;
        const ack = await res.json();
        // Old helper versions can save the latest survey-state but cannot
        // guarantee a permanent archive. Never discard a job on their ACK.
        if (ack?.ok !== true || ack.archived !== true) return false;
        if (typeof job.id !== "number") throw new Error("Physical archive job has no identifier.");
        await acknowledgeJob(job.id);
      } catch (error) {
        console.warn("Physical NAIADD backup is pending; browser copy retained.", error);
        return false;
      }
    }
    return !(await nextJob(uid));
  })().finally(() => { if (draining.get(uid) === task) draining.delete(uid); });
  draining.set(uid, task);
  return task;
}
