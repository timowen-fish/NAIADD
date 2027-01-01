import { assertSubmissionRoute, databaseRoute } from "./submissionRoute.ts";
import type { RecordKind } from "../types/surveySession.ts";
import type { SurveySubmission } from "../types/submission";

export type DeliveryRecord = {
  id: string;
  uid: string;
  sessionId: string;
  submission: SurveySubmission;
  state: "pending" | "blocked" | "confirmed";
  updatedAt: string;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  confirmedAt: string | null;
  remoteSubmission: SurveySubmission | null;
};

export function cleanJson(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : cleanJson(item));
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, cleanJson(item)]));
  }
  throw new Error("Survey contains a value that cannot be stored as JSON.");
}

export async function deliveryId(uid: string, collectionId: string, kind: RecordKind = "survey"): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(kind === "release" ? [uid, collectionId, kind] : [uid, collectionId])));
  return "SUB_NAIADD_" + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export function sameSurvey(a: SurveySubmission, b: SurveySubmission): boolean {
  try { return !!a?.metadata && !!b?.metadata && !!a.payload && !!b.payload &&
    a.metadata.ownerUid === b.metadata.ownerUid &&
    a.metadata.submittedByUid === b.metadata.submittedByUid &&
    a.metadata.collectionId === b.metadata.collectionId &&
    a.metadata.specimenFormType === b.metadata.specimenFormType &&
    (a.metadata.recordKind ?? "survey") === (b.metadata.recordKind ?? "survey") &&
    JSON.stringify(cleanJson(a.payload)) === JSON.stringify(cleanJson(b.payload));
  } catch { return false; }
}

export function isDeliveryRecord(value: unknown, uid: string): value is DeliveryRecord {
  const r = value as DeliveryRecord | null;
  return !!r && r.uid === uid && /^SUB_NAIADD_[a-f0-9]{64}$/.test(r.id) &&
    typeof r.sessionId === "string" && r.submission?.schemaVersion === 1 &&
    r.submission.metadata?.submissionId === r.id &&
    r.submission.metadata.ownerUid === uid && r.submission.metadata.submittedByUid === uid &&
    typeof r.submission.metadata.collectionId === "string" && !!r.submission.payload &&
    Array.isArray(r.submission.payload.specimens) &&
    ["pending", "blocked", "confirmed"].includes(r.state) &&
    Number.isFinite(Date.parse(r.updatedAt)) && Number.isFinite(r.nextAttemptAt) &&
    Number.isInteger(r.attempts) && r.attempts >= 0 &&
    (r.state !== "confirmed" || (!!r.remoteSubmission && typeof r.confirmedAt === "string" &&
      sameSurvey(r.submission, r.remoteSubmission)));
}

export function mergeDelivery(old: DeliveryRecord | undefined, incoming: DeliveryRecord): DeliveryRecord {
  if (!isDeliveryRecord(incoming, incoming.uid)) throw new Error("Invalid local delivery record.");
  if (!old) return incoming;
  if (old.uid !== incoming.uid || old.id !== incoming.id || !sameSurvey(old.submission, incoming.submission)) {
    throw new Error("A different survey is already queued for this Collection ID. The saved submission was not replaced.");
  }
  if (old.state === "confirmed") return old;
  if (incoming.state === "confirmed" || incoming.updatedAt > old.updatedAt) {
    return { ...incoming, submission: old.submission, sessionId: old.sessionId };
  }
  return old;
}

export function advanceDelivery(record: DeliveryRecord, change: Partial<DeliveryRecord>): DeliveryRecord {
  return { ...record, ...change, updatedAt: new Date(Math.max(Date.now(), Date.parse(record.updatedAt) + 1)).toISOString() };
}

export function retryDelay(attempts: number): number {
  return Math.min(300_000, 5_000 * 2 ** Math.min(attempts, 6));
}

export function permanentDeliveryError(code: string): boolean {
  return ["PERMISSION_DENIED", "INVALID_ARGUMENT", "FAILED_PRECONDITION", "ALREADY_EXISTS",
    "permission-denied", "invalid-argument", "failed-precondition", "already-exists", "conflict", "local-backup-failed"].includes(code);
}

function firestoreValue(value: unknown): Record<string, unknown> {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isSafeInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(firestoreValue) } };
  return { mapValue: { fields: firestoreFields(value as Record<string, unknown>) } };
}
function firestoreFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, firestoreValue(v)]));
}

export function createCommitBody(projectId: string, submission: SurveySubmission, kind: RecordKind = "survey") {
  assertSubmissionRoute(submission, kind);
  if (!/^SUB_NAIADD_[a-f0-9]{64}$/.test(submission.metadata.submissionId)) throw new Error("Invalid submission ID.");
  return { writes: [{
    update: {
      name: `projects/${projectId}/databases/(default)/documents/${databaseRoute(kind).submissions}/${submission.metadata.submissionId}`,
      fields: firestoreFields(cleanJson(submission) as Record<string, unknown>),
    },
    currentDocument: { exists: false },
    updateTransforms: [
      { fieldPath: "serverTimestamps.createdAt", setToServerValue: "REQUEST_TIME" },
      { fieldPath: "serverTimestamps.queuedAt", setToServerValue: "REQUEST_TIME" },
    ],
  }] };
}

// Used by the real transport and tests: a successful write alone is not a
// receipt. A lost ACK must reconcile the server before an error is returned.
export async function verifyDelivery(
  findExisting: () => Promise<SurveySubmission | null>,
  create: () => Promise<void>,
): Promise<SurveySubmission> {
  let remote = await findExisting();
  if (!remote) {
    try { await create(); }
    catch (error) {
      remote = await findExisting();
      if (!remote) throw error;
    }
    if (!remote) remote = await findExisting();
  }
  if (!remote) throw new Error("Write acknowledged, but the authoritative survey could not yet be read back.");
  return remote;
}
