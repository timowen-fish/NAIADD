import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  runTransaction,
  serverTimestamp,
  query,
  where,
  type DocumentData,
} from "firebase/firestore";
import { auth, db } from "../firebase";
import type { SurveySession } from "../types/surveySession";
import { validateSpecimenDetails } from "./specimenDetailsModel";
import { assertSubmissionRoute, databaseRoute, submissionKind } from "./submissionRoute";
import type { RecordKind } from "../types/surveySession";
import { assertSurveyDeliveryRoute, validateReleaseDraft } from "./releaseEntryModel";
import { commitSubmissionAttempt, flushHelperArchives } from "./surveyDurability";
import {
  advanceDelivery, cleanJson, createCommitBody, deliveryId, permanentDeliveryError,
  retryDelay, sameSurvey, verifyDelivery, type DeliveryRecord,
} from "./submissionDeliveryModel";
import {
  cacheVerifiedRevision, listLocalDeliveries, mirrorDelivery, putDelivery, readHistory, restoreHelperDeliveries, writeHistory,
} from "./submissionDeliveryStore";
import { assertReturnedLink, confirmedResubmission, makeResubmission, matchesReturnedSource } from "./returnedSubmissionModel";
import type { UserProfile, UserRole } from "../types/user";
import { hasPermission } from "../utils/permissions";
import {
  SUBMISSION_SCHEMA_VERSION,
  type SubmissionBuildInput,
  type SubmissionBuildResult,
  type SubmissionDeviceMetadata,
  type SubmissionHistoryEvent,
  type SubmissionMetadata,
  type SubmissionPayload,
  type SubmissionProcessing,
  type SubmissionStatus,
  type SubmissionValidationIssue,
  type SubmitSurveyFailureCode,
  type SubmitSurveyInput,
  type SubmitSurveyResult,
  type SurveySubmission,
} from "../types/submission";

type UnknownRecord = Record<string, unknown>;

const DEFAULT_APP_VERSION = "0.0.0";
const DEFAULT_LIST_LIMIT = Number.MAX_SAFE_INTEGER;

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === "object"
    ? (value as UnknownRecord)
    : {};
}


function cleanText(value: unknown): string {
  return value === undefined || value === null
    ? ""
    : String(value).trim();
}

function positiveQuantity(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function specimenRows(session: SurveySession): Array<{ row: UnknownRecord; index: number }> {
  return Array.isArray(session.specimens)
    ? session.specimens.map((value, index) => ({ row: asRecord(value), index }))
      .filter(({ row }) => !["no specimen", "nofish"].includes(cleanText(row.ScientificName ?? row.scientificName).toLowerCase()))
    : [];
}

function collectionIdFromSession(session: SurveySession): string {
  return cleanText(session.collectionId);
}

function makeSubmitterCode(
  displayName: string,
  email: string,
  uid: string,
): string {
  const emailPrefix = email.split("@")[0] ?? "";
  const source = displayName || emailPrefix || uid.slice(0, 8);

  const words = source
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);

  let code = "";

  if (words.length >= 2) {
    code = `${words[0][0] ?? ""}${words.at(-1) ?? ""}`;
  } else {
    code = words[0] ?? "";
  }

  return (
    code
      .replace(/[^a-z0-9]/gi, "")
      .toUpperCase()
      .slice(0, 12) || "USER"
  );
}

function timestampCode(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");

  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "_",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function stableCode(source: string, length = 4): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let hash = 2166136261;

  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  let value = hash >>> 0;
  let result = "";

  for (let index = 0; index < length; index += 1) {
    result += alphabet[value % alphabet.length];
    value = Math.floor(value / alphabet.length);
  }

  return result;
}

function validDate(value: string): Date | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function submissionDateFromSession(session: SurveySession): Date {
  return (
    validDate(session.createdAt) ??
    validDate(session.updatedAt) ??
    new Date()
  );
}

export function createSubmissionId(
  submitter: SubmissionBuildInput["submitter"],
  date = new Date(),
  stableKey?: string,
): string {
  const submitterCode = makeSubmitterCode(
    submitter.displayName,
    submitter.email,
    submitter.uid,
  );

  const suffix = stableCode(
    stableKey ??
      `${submitter.uid}|${date.toISOString()}`,
  );

  return `SUB_${submitterCode}_${timestampCode(date)}_${suffix}`;
}

export function getSubmissionDeviceMetadata(): SubmissionDeviceMetadata {
  if (typeof navigator === "undefined") {
    return {
      userAgent: "unknown",
      platform: "unknown",
      language: "unknown",
      online: true,
    };
  }

  return {
    userAgent: navigator.userAgent || "unknown",
    platform: navigator.platform || "unknown",
    language: navigator.language || "unknown",
    online: navigator.onLine,
  };
}

export function validateSubmissionSession(
  session: SurveySession,
): SubmissionValidationIssue[] {
  const issues: SubmissionValidationIssue[] = [];
  try { assertSurveyDeliveryRoute(session); }
  catch (error) {
    return [{code:"wrong-database-route",message:error instanceof Error?error.message:"Invalid survey data route.",severity:"error",field:"recordKind"}];
  }

  if (!session.ownerUid.trim()) {
    issues.push({
      code: "missing-owner",
      message: "The survey session does not have an owner.",
      severity: "error",
      field: "ownerUid",
    });
  }

  if (!session.location) {
    issues.push({
      code: "missing-location",
      message: "Location information is required before submission.",
      severity: "error",
      field: "location",
    });
  }

  if (!session.survey) {
    issues.push({
      code: "missing-survey",
      message: "Survey information is required before submission.",
      severity: "error",
      field: "survey",
    });
  }

  if (!session.specimenFormType) {
    issues.push({
      code: "missing-specimen-form-type",
      message: "A specimen entry method must be selected.",
      severity: "error",
      field: "specimenFormType",
    });
  }

  if (!Array.isArray(session.specimens)) {
    issues.push({
      code: "invalid-specimens",
      message: "The specimen collection is not valid.",
      severity: "error",
      field: "specimens",
    });
  } else {
    const rows = specimenRows(session);

    if (rows.length === 0) {
      issues.push({
        code: "no-specimens",
        message:
          "No mussel specimen records are present. Confirm that this survey intentionally contains no specimens.",
        severity: "warning",
        field: "specimens",
      });
    }

    rows.forEach(({ row, index }) => {
      const rowNumber = index + 1;
      const scientificName = cleanText(
        row.ScientificName ?? row.scientificName,
      );

      if (!scientificName) {
        issues.push({
          code: "missing-scientific-name",
          message: `Specimen row ${rowNumber} is missing a Scientific Name.`,
          severity: "error",
          field: `specimens.${index}.ScientificName`,
        });
      }

      if (
        row.Quantity !== undefined &&
        row.Quantity !== null &&
        row.Quantity !== "" &&
        positiveQuantity(row.Quantity) === null
      ) {
        issues.push({
          code: "invalid-quantity",
          message: `Specimen row ${rowNumber} has an invalid Quantity.`,
          severity: "error",
          field: `specimens.${index}.Quantity`,
        });
      }

      const detailError = validateSpecimenDetails(row);
      if (detailError) issues.push({code:"invalid-specimen-details",message:`Specimen row ${rowNumber}: ${detailError}`,severity:"error",field:`specimens.${index}.SpecimenSurveyScore`});

      if (!cleanText(row.Condition)) {
        issues.push({
          code: "missing-condition",
          message: `Specimen row ${rowNumber} does not include Condition.`,
          severity: "warning",
          field: `specimens.${index}.Condition`,
        });
      }

      if (!cleanText(row.SexMaturity)) {
        issues.push({
          code: "missing-sex-maturity",
          message: `Specimen row ${rowNumber} does not include Sex/Maturity.`,
          severity: "warning",
          field: `specimens.${index}.SexMaturity`,
        });
      }
    });
  }

  if (!collectionIdFromSession(session)) {
    issues.push({
      code: "missing-collection-id",
      message:
        "The survey does not contain a valid Collection ID.",
      severity: "error",
      field: "survey.CollectionID",
    });
  }

  return issues;
}

function createHistoryEvent(
  input: {
    id: string;
    type: SubmissionHistoryEvent["type"];
    occurredAt: string;
    actorType: SubmissionHistoryEvent["actorType"];
    actorUid: string | null;
    actorDisplayName: string | null;
    message: string;
    fromBusinessStatus: SubmissionHistoryEvent["fromBusinessStatus"];
    toBusinessStatus: SubmissionHistoryEvent["toBusinessStatus"];
    fromProcessingState: SubmissionHistoryEvent["fromProcessingState"];
    toProcessingState: SubmissionHistoryEvent["toProcessingState"];
    details?: Record<string, unknown>;
  },
): SubmissionHistoryEvent {
  return {
    id: input.id,
    type: input.type,
    occurredAt: input.occurredAt,
    actorType: input.actorType,
    actorUid: input.actorUid,
    actorDisplayName: input.actorDisplayName,
    message: input.message,
    fromBusinessStatus: input.fromBusinessStatus,
    toBusinessStatus: input.toBusinessStatus,
    fromProcessingState: input.fromProcessingState,
    toProcessingState: input.toProcessingState,
    ...(input.details ? { details: input.details } : {}),
  };
}

function createInitialProcessing(
  queuedAt: string,
  warnings: SubmissionValidationIssue[],
): SubmissionProcessing {
  return {
    businessStatus: "Queued",
    processingState: "Pending",

    queuedAt,
    processingStartedAt: null,
    processingCompletedAt: null,
    archivedAt: null,
    mergedAt: null,
    rejectedAt: null,

    rejectionReason: null,

    driveFileId: null,
    driveFileName: null,
    driveWebViewUrl: null,

    mergedByUid: null,
    mergedByDisplayName: null,

    retryCount: 0,
    lastAttemptAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,

    validationIssues: warnings,
  };
}

export function buildSurveySubmission(
  input: SubmissionBuildInput,
  kind: RecordKind = "survey",
): SubmissionBuildResult {
  const { session, submitter } = input;
  const issues = kind === "release" ? validateReleaseDraft(session) : validateSubmissionSession(session);

  const errors = issues.filter(
    (issue) => issue.severity === "error",
  );
  const warnings = issues.filter(
    (issue) => issue.severity === "warning",
  );

  if (!submitter.uid.trim()) {
    errors.push({
      code: "missing-submitter-uid",
      message: "The submitting user does not have a valid UID.",
      severity: "error",
      field: "submitter.uid",
    });
  }

  if (!submitter.email.trim()) {
    warnings.push({
      code: "missing-submitter-email",
      message:
        "The submitting user's email address is not available.",
      severity: "warning",
      field: "submitter.email",
    });
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
    };
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const status: SubmissionStatus = input.status ?? "Queued";
  const submissionId = input.submissionId ?? createSubmissionId(
    submitter,
    submissionDateFromSession(session),
    session.id,
  );

  const metadata: SubmissionMetadata = {
    submissionId,
    collectionId: collectionIdFromSession(session),

    submittedByUid: submitter.uid.trim(),
    submittedByEmail: submitter.email.trim(),
    submittedByDisplayName: submitter.displayName.trim(),
    ownerUid: session.ownerUid.trim(),

    appVersion: input.appVersion ?? DEFAULT_APP_VERSION,
    schemaVersion: SUBMISSION_SCHEMA_VERSION,
    revision: 1,
    specimenFormType: session.specimenFormType ?? null,
    ...(kind === "release" ? { recordKind: "release" as const } : {}),

    createdAt: nowIso,
    device: getSubmissionDeviceMetadata(),
  };

  const payload: SubmissionPayload = {
    location: session.location,
    survey: session.survey,
    specimens: session.specimens,
  };

  const processing = createInitialProcessing(nowIso, warnings);
  processing.businessStatus = status;

  const history: SubmissionHistoryEvent[] = [
    createHistoryEvent({
      id: `${submissionId}_CREATED`,
      type: "Created",
      occurredAt: nowIso,
      actorType: "user",
      actorUid: submitter.uid,
      actorDisplayName: submitter.displayName || null,
      message: kind === "release" ? "Release submission package created." : "Survey submission package created.",
      fromBusinessStatus: null,
      toBusinessStatus: "Draft",
      fromProcessingState: null,
      toProcessingState: "Pending",
    }),
    createHistoryEvent({
      id: `${submissionId}_QUEUED`,
      type: "Queued",
      occurredAt: nowIso,
      actorType: "user",
      actorUid: submitter.uid,
      actorDisplayName: submitter.displayName || null,
      message: kind === "release" ? "Release submitted for DBA review." : "Survey submitted for DBA review.",
      fromBusinessStatus: "Draft",
      toBusinessStatus: status,
      fromProcessingState: "Pending",
      toProcessingState: "Pending",
      details: {
        warningCount: warnings.length,
      },
    }),
  ];

  const submission: SurveySubmission = {
    schemaVersion: SUBMISSION_SCHEMA_VERSION,
    metadata,
    payload,
    processing,
    history,
  };

  return {
    ok: true,
    submission,
    warnings,
  };
}

function failure(
  code: SubmitSurveyFailureCode,
  message: string,
  options?: {
    errors?: SubmissionValidationIssue[];
    warnings?: SubmissionValidationIssue[];
    cause?: unknown;
    physicalBackupPending?: boolean;
  },
): SubmitSurveyResult {
  return {
    ok: false,
    code,
    message,
    errors: options?.errors ?? [],
    warnings: options?.warnings ?? [],
    physicalBackupPending: options?.physicalBackupPending,
    ...(options?.cause !== undefined
      ? { cause: options.cause }
      : {}),
  };
}

function documentSubmission(
  data: DocumentData,
): SurveySubmission | null {
  if (
    !data ||
    typeof data !== "object" ||
    typeof data.schemaVersion !== "number" ||
    !data.metadata ||
    !data.processing
  ) {
    return null;
  }

  // Do not persist Firestore Timestamp objects or other SDK-specific fields.
  return {
    schemaVersion: data.schemaVersion,
    metadata: data.metadata,
    payload: data.payload,
    processing: data.processing,
    history: data.history ?? [],
  } as SurveySubmission;
}

function canDeliver(uid: string): boolean {
  return navigator.onLine && auth.currentUser?.uid === uid &&
    !(["localhost", "127.0.0.1"].includes(location.hostname) &&
      new URLSearchParams(location.search).get("session") === "offline");
}

function bounded<T>(promise: Promise<T>, ms = 12000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Server confirmation timed out; delivery will be checked again.")), ms);
  })]).finally(() => clearTimeout(timer));
}

class DeliveryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

async function existingSubmission(record: DeliveryRecord): Promise<SurveySubmission | null> {
  if (!canDeliver(record.uid)) throw new Error("Waiting for the matching online account.");
  // Also reconcile submissions made by earlier NAIADD versions, whose document
  // IDs used the submitter name and local timestamp instead of a stable hash.
  const snapshot = await bounded(getDocsFromServer(query(
    collection(db, databaseRoute(submissionKind(record.submission)).submissions),
    where("metadata.ownerUid", "==", record.uid),
    where("metadata.collectionId", "==", record.submission.metadata.collectionId),
  )));
  if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
    throw new Error("Firestore did not return an authoritative submission result.");
  }
  if (!canDeliver(record.uid)) throw new Error("The online session changed; confirmation will be retried.");
  const found = snapshot.docs.map(item => documentSubmission(item.data()));
  if (!found.length) return null;
  if (found.length === 1 && found[0] && sameSurvey(record.submission, found[0])) return found[0];
  throw new DeliveryError("conflict", "The DBA queue already contains a different or duplicate survey with this Collection ID. No existing submission was changed. Contact the DBA before retrying.");
}

async function createRemoteSubmission(record: DeliveryRecord): Promise<void> {
  const user = auth.currentUser;
  if (!user || !canDeliver(record.uid)) throw new Error("Waiting for the matching online account.");
  const serverProfile = await bounded(getDocFromServer(doc(db, "users", record.uid)));
  const role = serverProfile.data()?.role as UserRole | undefined;
  if (serverProfile.metadata.hasPendingWrites || !serverProfile.exists() ||
      serverProfile.data()?.active !== true || !role || !["admin", "power_user", "biologist", "technician"].includes(role)) {
    throw new DeliveryError("PERMISSION_DENIED", "The current account does not have active survey submission permission.");
  }
  const projectId = db.app.options.projectId;
  if (!projectId) throw new Error("Firestore project is not configured.");
  const token = await bounded(user.getIdToken());
  if (!canDeliver(record.uid)) throw new Error("The online account changed; delivery paused.");
  // The normal Firebase user token applies the very same Firestore rules.
  // An exists:false precondition prevents any overwrite, even by an admin.
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(createCommitBody(projectId, record.submission, submissionKind(record.submission))),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  if (!response.ok) throw new DeliveryError(String(body?.error?.status ?? response.status),
    `Firestore ${body?.error?.status ?? response.status}: ${body?.error?.message ?? "Submission write failed."}`);
  if (!body?.commitTime || !Array.isArray(body.writeResults) || body.writeResults.length !== 1) {
    throw new Error("Firestore did not return a valid commit acknowledgement.");
  }
}

const attempts = new Map<string, Promise<DeliveryRecord>>();
function deliver(record: DeliveryRecord): Promise<DeliveryRecord> {
  const key = record.uid + ":" + record.id;
  const running = attempts.get(key);
  if (running) return running;
  const task = (async () => {
    // Read latest local state before each attempt, including cross-tab receipts.
    const latest = (await listLocalDeliveries(record.uid)).find(r => r.id === record.id) ?? record;
    if (latest.state === "confirmed" || !canDeliver(latest.uid)) return latest;
    let current = await putDelivery(advanceDelivery(latest, {
      state: "pending", attempts: latest.attempts + 1, nextAttemptAt: Date.now() + retryDelay(latest.attempts + 1),
    }));
    if (current.state === "confirmed") return current;
    try {
      const remote = await verifyDelivery(() => existingSubmission(current), () => createRemoteSubmission(current));
      current = await putDelivery(advanceDelivery(current, {
        state: "confirmed", confirmedAt: new Date().toISOString(), remoteSubmission: remote,
        lastError: null, nextAttemptAt: 0,
      }));
    } catch (error) {
      const code = String(asRecord(error).code ?? "");
      current = await putDelivery(advanceDelivery(current, {
        state: permanentDeliveryError(code) ? "blocked" : "pending",
        lastError: error instanceof Error ? error.message : "Delivery could not be verified.",
      }));
    }
    await mirrorDelivery(current);
    return current;
  })().finally(() => attempts.delete(key));
  attempts.set(key, task);
  return task;
}

const syncing = new Map<string, Promise<void>>();
export function syncSubmissionDelivery(profile: UserProfile): Promise<void> {
  if (!profile.active) return Promise.resolve();
  const uid = profile.uid;
  const existing = syncing.get(uid);
  if (existing) return existing;
  const task = (async () => {
    const helperAvailable = await restoreHelperDeliveries(uid);
    for (const record of await listLocalDeliveries(uid)) {
      if (helperAvailable) await mirrorDelivery(record);
      if (hasPermission(profile.role, "submitDrafts") && record.state === "pending" && record.nextAttemptAt <= Date.now() && canDeliver(uid)) {
        await deliver(record);
      }
    }
  })().finally(() => syncing.delete(uid));
  syncing.set(uid, task);
  return task;
}

export async function retrySubmissionDelivery(profile: UserProfile, id: string): Promise<void> {
  if (!profile.active || !hasPermission(profile.role, "submitDrafts") || !canDeliver(profile.uid)) throw new Error("Sign in online with the original active account to retry.");
  const record = (await listLocalDeliveries(profile.uid)).find(r => r.id === id);
  if (!record || record.state === "confirmed") return;
  await deliver(record);
}

// Corrections use the original document and an optimistic revision check, not
// the create-only delivery queue. A local draft/attempt is retained on failure.
async function resubmitReturnedSurvey(input: SubmitSurveyInput, kind: RecordKind): Promise<SubmitSurveyResult> {
  const draft = input.session;
  const uid = input.submitter.uid;
  const link = assertReturnedLink(draft)!;
  const built = buildSurveySubmission({ ...input, submissionId: link.submissionId, status: "Queued" }, kind);
  if (!built.ok) return failure("validation-failed", "The correction contains validation errors.", { errors: built.errors, warnings: built.warnings });
  const warnings = built.warnings;
  try {
    await commitSubmissionAttempt(cleanJson({
      ...built.submission,
      metadata: { ...built.submission.metadata, revision: link.revision + 1, returnedAt: link.returnedAt, returnReason: link.reason },
    }) as SurveySubmission);
  } catch (error) {
    return failure("local-backup-failed", "The correction was not sent because its local archive could not be saved.", { warnings, cause: error });
  }
  if (!canDeliver(uid)) {
    const archived = await flushHelperArchives(uid).catch(() => false);
    return failure("offline", "Correction saved locally. Open NAIADD online with the original account, then resubmit this draft. Corrections are not sent automatically.", { warnings, physicalBackupPending: !archived });
  }
  const ref = doc(db, databaseRoute(kind).submissions, link.submissionId);
  async function readBack(): Promise<SurveySubmission | null> {
    if (!canDeliver(uid)) throw new Error("The matching online session is required.");
    const snapshot = await bounded(getDocFromServer(ref));
    if (!canDeliver(uid) || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) throw new Error("Server revision could not be verified.");
    return snapshot.exists() ? documentSubmission(snapshot.data()) : null;
  }
  async function success(remote: SurveySubmission): Promise<SubmitSurveyResult> {
    // Refresh the cached record in place; the original create-only queue
    // receipt remains immutable and can never overwrite the newer server revision.
    try { await cacheVerifiedRevision(uid, remote); } catch (error) { console.warn("Revision receipt cache pending:", error); }
    let archived = false;
    try { archived = await flushHelperArchives(uid); } catch (error) { console.warn(error); }
    return { ok: true, delivery: "confirmed", deliveryMessage: "Corrected revision verified with Firestore.",
      submission: remote, submissionId: link.submissionId, warnings, physicalBackupPending: !archived };
  }
  try {
    const prior = await readBack();
    if (!prior) throw new Error("The original submission no longer exists.");
    if (confirmedResubmission(prior, draft)) return await success(prior);
    if (!matchesReturnedSource(prior, draft)) throw new Error("This revision is no longer returned for edits. Refresh the list; your correction is retained.");
    const next = makeResubmission(prior, draft, warnings);
    // Preserve both the server's prior biological payload and corrected
    // revision in durable archives before allowing the transaction to write.
    await commitSubmissionAttempt(prior);
    await commitSubmissionAttempt(next);
    void flushHelperArchives(uid).catch(console.warn);
    try {
      await bounded(runTransaction(db, async transaction => {
        const profile = await transaction.get(doc(db, "users", uid));
        const snapshot = await transaction.get(ref);
        if (!canDeliver(uid) || !profile.exists() || profile.data()?.active !== true ||
            !["admin", "power_user", "biologist", "technician"].includes(String(profile.data()?.role))) {
          throw new DeliveryError("permission-denied", "An active account with survey submission permission is required.");
        }
        if (!snapshot.exists()) throw new Error("The original submission no longer exists.");
        const current = documentSubmission(snapshot.data());
        if (current && confirmedResubmission(current, draft)) return;
        if (!current || !matchesReturnedSource(current, draft) ||
            JSON.stringify(cleanJson(current)) !== JSON.stringify(cleanJson(prior))) {
          throw new DeliveryError("conflict", "The DBA record changed since you opened it. Refresh Returned for Edits; no data was overwritten.");
        }
        transaction.update(ref, {
          metadata: next.metadata, payload: next.payload, processing: next.processing, history: next.history,
          "serverTimestamps.queuedAt": serverTimestamp(), "serverTimestamps.lastResubmittedAt": serverTimestamp(),
        });
      }, { maxAttempts: 3 }), 30000);
    } catch (error) {
      // An interrupted acknowledgement can still be a successful write.
      const remote = await readBack().catch(() => null);
      if (remote && confirmedResubmission(remote, draft)) return await success(remote);
      throw error;
    }
    const confirmed = await readBack();
    if (!confirmed || !confirmedResubmission(confirmed, draft))
      throw new Error("The corrected revision was not confirmed. Retry the same draft to reconcile it safely.");
    return await success(confirmed);
  } catch (error) {
    const archived = await flushHelperArchives(uid).catch(() => false);
    const code = String(asRecord(error).code ?? "");
    return failure(code === "permission-denied" ? "permission-denied" : "firestore-write-failed",
      "The correction was not confirmed. Your local draft and submission attempts are retained.", { warnings, cause: error, physicalBackupPending: !archived });
  }
}

export async function submitSurvey(input: SubmitSurveyInput): Promise<SubmitSurveyResult> { return submitToDatabase(input, "survey"); }
export async function submitRelease(input: SubmitSurveyInput): Promise<SubmitSurveyResult> { return submitToDatabase(input, "release"); }
async function submitToDatabase(input: SubmitSurveyInput, kind: RecordKind): Promise<SubmitSurveyResult> {
  const uid = input.submitter.uid;
  if (auth.currentUser && auth.currentUser.uid !== uid) {
    return failure("authentication-required", "The signed-in account does not match the submitting user.");
  }
  if (!uid || input.session.ownerUid !== uid) {
    return failure("owner-mismatch", "This survey belongs to a different user and cannot be submitted from this account.");
  }
  try {
    if (kind === "survey") assertSurveyDeliveryRoute(input.session);
    else { const errors = validateReleaseDraft(input.session); if (errors.length) return failure("validation-failed", "Release validation failed.", { errors }); }
    if (assertReturnedLink(input.session)) return await resubmitReturnedSurvey(input, kind);
  } catch (error) {
    return failure("validation-failed", error instanceof Error ? error.message : "Invalid correction link.", { cause: error });
  }
  const id = await deliveryId(uid, collectionIdFromSession(input.session), kind);
  const built = buildSurveySubmission({ ...input, submissionId: id, status: "Queued" }, kind);
  if (!built.ok) return failure("validation-failed", "The survey contains validation errors and was not submitted.", { errors: built.errors, warnings: built.warnings });
  const { warnings } = built;
  let record: DeliveryRecord;
  try {
    const submission = cleanJson(built.submission) as SurveySubmission;
    assertSubmissionRoute(submission, kind);
    // Record every attempted survey package, even if it conflicts with an
    // existing queued revision. The original draft is never removed here.
    await commitSubmissionAttempt(submission);
    void flushHelperArchives(uid).catch(console.warn);
    await restoreHelperDeliveries(uid);
    const previous = (await listLocalDeliveries(uid)).find(r => r.id === id);
    if (previous && !sameSurvey(previous.submission, submission)) {
      throw new Error("A different survey revision is already queued for this Collection ID. Use Submission History to check the saved version; the edited draft is retained.");
    }
    record = previous ?? await putDelivery({
      id, uid, sessionId: input.session.id, submission, state: "pending",
      updatedAt: new Date().toISOString(), attempts: 0, nextAttemptAt: 0,
      lastError: null, confirmedAt: null, remoteSubmission: null,
    });
  } catch (error) {
    return failure("local-backup-failed", "The survey was not sent. Local queue storage failed or a different revision already uses this Collection ID.", { warnings, cause: error });
  }
  // Attempt a physical workspace backup before sending, but an unavailable
  // helper does not prevent a transactionally saved browser queue from working.
  let workspaceSaved = await mirrorDelivery(record);
  if (canDeliver(uid) && !record.lastError?.startsWith("A different frozen copy exists")) {
    record = await deliver(record);
    workspaceSaved = await mirrorDelivery(record);
  }
  if (record.state === "blocked") {
    return failure("firestore-write-failed", "Delivery requires attention. The original submission is retained in Submission History. " + (record.lastError ?? ""), { warnings, physicalBackupPending: !workspaceSaved });
  }
  return {
    ok: true, delivery: record.state === "confirmed" ? "confirmed" : "pending",
    deliveryMessage: record.lastError ?? (record.state === "pending" ? "Waiting for an online session with the original account." : ""),
    submission: record.remoteSubmission ?? record.submission,
    submissionId: (record.remoteSubmission ?? record.submission).metadata.submissionId,
    physicalBackupPending: !workspaceSaved, warnings,
  };
}

export async function getSubmission(submissionId: string, kind: RecordKind = "survey"): Promise<SurveySubmission | null> {
  if (!submissionId.trim()) return null;
  const snapshot = await bounded(getDocFromServer(doc(db, databaseRoute(kind).submissions, submissionId.trim())));
  if (!snapshot.exists() || snapshot.metadata.hasPendingWrites) return null;
  return documentSubmission(snapshot.data());
}

export async function listMySubmissions(ownerUid: string, maximumResults = DEFAULT_LIST_LIMIT): Promise<SurveySubmission[]> {
  if (!ownerUid.trim()) return [];
  if (!canDeliver(ownerUid)) throw new Error("An online session with the original account is required.");
  const snapshots = await Promise.all((["survey", "release"] as const).map(kind => bounded(getDocsFromServer(query(collection(db, databaseRoute(kind).submissions), where("metadata.ownerUid", "==", ownerUid))))));
  if (snapshots.some(snapshot => snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) || !canDeliver(ownerUid)) throw new Error("Server history could not be verified.");
  const records = snapshots.flatMap((snapshot,index) => snapshot.docs.map(item => {
    const record = documentSubmission(item.data());
    if (record) assertSubmissionRoute(record,index===0?"survey":"release");
    return record;
  }))
    .filter((item): item is SurveySubmission => item !== null && item.metadata.ownerUid === ownerUid)
    .sort((left, right) => right.metadata.createdAt.localeCompare(left.metadata.createdAt));
  return records.slice(0, Math.max(1, maximumResults));
}

export async function loadSubmissionHistory(uid: string): Promise<{ records: SurveySubmission[]; checkedAt: string; cached: boolean }> {
  try {
    const records = await listMySubmissions(uid, Number.MAX_SAFE_INTEGER);
    try { await writeHistory(uid, records); } catch (error) { console.warn("History cache unavailable:", error); }
    return { records, checkedAt: new Date().toISOString(), cached: false };
  } catch {
    const cache = await readHistory(uid);
    const records = new Map((cache?.records ?? []).map(r => [r.metadata.submissionId, r]));
    for (const delivery of await listLocalDeliveries(uid)) {
      const receipt = delivery.remoteSubmission;
      if (delivery.state === "confirmed" && receipt && !records.has(receipt.metadata.submissionId)) {
        records.set(receipt.metadata.submissionId, receipt);
      }
    }
    return { records: [...records.values()].sort((a,b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt)), checkedAt: cache?.checkedAt ?? "", cached: true };
  }
}
