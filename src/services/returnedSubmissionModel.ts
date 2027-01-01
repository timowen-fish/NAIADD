import { submissionKind } from "./submissionRoute.ts";
import { recordKindOf } from "./releaseEntryModel.ts";
// Shared, deterministic revision logic. No Firestore or browser state here.
import type { ReturnedSubmissionLink, SurveySession } from "../types/surveySession";
import type { SubmissionHistoryEvent, SubmissionStatus, SurveySubmission, SubmissionValidationIssue } from "../types/submission";
import { cleanJson, sameSurvey } from "./submissionDeliveryModel.ts";

export const RETURNED_DRAFT_PREFIX = "RETURNED_";
export function submissionRevision(submission: SurveySubmission): number {
  const n = submission.metadata.revision ?? 1;
  if (!Number.isSafeInteger(n) || n < 1 || n >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid submission revision.");
  return n;
}
export function businessStatus(submission: SurveySubmission): SubmissionStatus {
  return submission.processing?.businessStatus ?? submission.metadata.status ?? "Queued";
}
function validId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && !id.includes("/") && id !== "." && id !== ".." && id.length <= 400;
}
function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
export function returnedDraftId(link: Pick<ReturnedSubmissionLink, "submissionId" | "revision">): string {
  return RETURNED_DRAFT_PREFIX + link.submissionId + "_R" + link.revision;
}
export function assertReturnedLink(session: SurveySession): ReturnedSubmissionLink | undefined {
  const link = session.returnedSubmission;
  if (link === undefined && !session.id.startsWith(RETURNED_DRAFT_PREFIX)) return undefined;
  if (!link || !validId(link.submissionId) || !Number.isSafeInteger(link.revision) || link.revision < 1 ||
      link.revision >= Number.MAX_SAFE_INTEGER || !validDate(link.returnedAt) ||
      typeof link.reason !== "string" || typeof link.returnedBy !== "string" ||
      session.id !== returnedDraftId(link)) {
    throw new Error("The correction draft's original submission link is missing or invalid. Open the survey from Returned for Edits.");
  }
  return link;
}
export function verifyReturnReason(reason: string): string {
  const cleaned = reason.trim();
  if (!cleaned || cleaned.length > 2000) throw new Error("Enter correction instructions (1–2,000 characters).");
  return cleaned;
}
export function canReturnForEdits(submission: SurveySubmission): boolean {
  return ["Queued", "Approved"].includes(businessStatus(submission)) && submission.processing?.processingState !== "Running";
}
export function markReturned(
  original: SurveySubmission, reason: string, reviewer: { uid: string; displayName: string; role: string },
  expectedRevision: number, now = new Date().toISOString(),
): SurveySubmission {
  if (reviewer.role !== "admin" || !reviewer.uid) throw new Error("Only an administrator can return a submission.");
  if (!canReturnForEdits(original) || submissionRevision(original) !== expectedRevision)
    throw new Error("The submission changed or is not eligible for return. Refresh the DBA queue.");
  const returnReason = verifyReturnReason(reason);
  const fields = { returnedAt: now, returnReason, returnedByUid: reviewer.uid, returnedByDisplayName: reviewer.displayName };
  const event: SubmissionHistoryEvent = {
    id: original.metadata.submissionId + "_RETURNED_R" + expectedRevision,
    type: "Returned", occurredAt: now, actorType: "admin", actorUid: reviewer.uid, actorDisplayName: reviewer.displayName,
    message: "Returned for edits: " + returnReason,
    fromBusinessStatus: businessStatus(original), toBusinessStatus: "Returned",
    fromProcessingState: original.processing.processingState, toProcessingState: "Cancelled",
    details: { revision: expectedRevision, reason: returnReason },
  };
  return {
    ...original,
    metadata: { ...original.metadata, ...fields, revision: expectedRevision, status: "Returned", approvedAt: null },
    processing: { ...original.processing, ...fields, businessStatus: "Returned", processingState: "Cancelled",
      approvedAt: null, approvedByUid: null, approvedByDisplayName: null },
    history: [...(original.history ?? []), event],
  };
}
export function createReturnedDraft(submission: SurveySubmission, uid: string, now = new Date().toISOString()): SurveySession {
  if (businessStatus(submission) !== "Returned" || submission.metadata.ownerUid !== uid ||
      submission.metadata.submittedByUid !== uid || !validId(submission.metadata.submissionId) ||
      typeof submission.metadata.collectionId !== "string" || !submission.metadata.collectionId.trim())
    throw new Error("This submission is not a returned survey belonging to your account.");
  const returnedAt = submission.processing.returnedAt ?? submission.metadata.returnedAt;
  if (!validDate(returnedAt)) throw new Error("The DBA return has no valid revision timestamp. Ask the DBA to review this record.");
  if (!submission.payload?.location || !submission.payload?.survey || !Array.isArray(submission.payload.specimens) ||
      !["standard_mussel", "quads", "musselrama", "release_batch"].includes(submission.metadata.specimenFormType ?? ""))
    throw new Error("The returned submission does not contain a complete editable NAIADD survey.");
  const link: ReturnedSubmissionLink = {
    submissionId: submission.metadata.submissionId, revision: submissionRevision(submission), returnedAt,
    reason: submission.processing.returnReason ?? submission.metadata.returnReason ?? "",
    returnedBy: submission.processing.returnedByDisplayName ?? submission.metadata.returnedByDisplayName ?? "DBA",
  };
  return cleanJson({
    id: returnedDraftId(link), collectionId: submission.metadata.collectionId, ownerUid: uid,
    currentStep: "review", specimenFormType: submission.metadata.specimenFormType,
    ...(submissionKind(submission) === "release" ? {recordKind:"release"} : {}),
    location: submission.payload.location, survey: submission.payload.survey, specimens: submission.payload.specimens,
    createdAt: now, updatedAt: now, version: 1, returnedSubmission: link,
  }) as SurveySession;
}
export function matchesReturnedSource(original: SurveySubmission, draft: SurveySession): boolean {
  const link = assertReturnedLink(draft);
  return !!link && submissionKind(original) === recordKindOf(draft) && original.schemaVersion === 1 && original.metadata.ownerUid === draft.ownerUid &&
    original.metadata.submittedByUid === draft.ownerUid && original.metadata.submissionId === link.submissionId &&
    original.metadata.collectionId === draft.collectionId && businessStatus(original) === "Returned" &&
    submissionRevision(original) === link.revision &&
    (original.processing.returnedAt ?? original.metadata.returnedAt) === link.returnedAt;
}
export function makeResubmission(
  original: SurveySubmission, draft: SurveySession, warnings: SubmissionValidationIssue[],
  now = new Date().toISOString(),
): SurveySubmission {
  if (!matchesReturnedSource(original, draft)) throw new Error("This returned revision is no longer open. Refresh Returned for Edits; the local draft is retained.");
  const link = assertReturnedLink(draft)!;
  const revision = link.revision + 1;
  const event: SubmissionHistoryEvent = {
    id: link.submissionId + "_RESUBMITTED_R" + revision, type: "Resubmitted", occurredAt: now,
    actorType: "user", actorUid: draft.ownerUid, actorDisplayName: original.metadata.submittedByDisplayName || null,
    message: "Corrected survey resubmitted for DBA review as revision " + revision + ".",
    fromBusinessStatus: "Returned", toBusinessStatus: "Queued",
    fromProcessingState: original.processing.processingState, toProcessingState: "Pending",
    details: { revision, priorReturnReason: original.processing.returnReason ?? original.metadata.returnReason ?? null },
  };
  return cleanJson({
    ...original,
    metadata: { ...original.metadata, revision, status: "Queued", queuedAt: now, lastResubmittedAt: now,
      specimenFormType: draft.specimenFormType, approvedAt: null, rejectedAt: null, rejectionReason: null },
    payload: { location: draft.location, survey: draft.survey, specimens: draft.specimens },
    processing: { ...original.processing, businessStatus: "Queued", processingState: "Pending", queuedAt: now,
      processingStartedAt: null, processingCompletedAt: null, approvedAt: null, approvedByUid: null, approvedByDisplayName: null,
      archivedAt: null, mergedAt: null, mergedByUid: null, mergedByDisplayName: null,
      rejectedAt: null, rejectionReason: null, driveFileId: null, driveFileName: null, driveWebViewUrl: null,
      lastAttemptAt: null, lastErrorCode: null, lastErrorMessage: null, retryCount: 0, validationIssues: warnings },
    history: [...(original.history ?? []), event],
  }) as SurveySubmission;
}
export function confirmedResubmission(remote: SurveySubmission, draft: SurveySession): boolean {
  const link = assertReturnedLink(draft);
  if (!link || submissionKind(remote) !== recordKindOf(draft) || remote.metadata.submissionId !== link.submissionId ||
      submissionRevision(remote) !== link.revision + 1 ||
      !["Queued","Approved","Merged","Archived","Rejected","Returned"].includes(businessStatus(remote))) return false;
  const candidate = {
    ...remote,
    metadata: { ...remote.metadata, ownerUid: draft.ownerUid, submittedByUid: draft.ownerUid,
      collectionId: draft.collectionId, specimenFormType: draft.specimenFormType },
    payload: { location: draft.location, survey: draft.survey, specimens: draft.specimens },
  };
  return sameSurvey(remote, candidate) && (remote.history ?? []).some(event =>
    event.type === "Resubmitted" && event.id === link.submissionId + "_RESUBMITTED_R" + (link.revision + 1) &&
    event.actorUid === draft.ownerUid && event.fromBusinessStatus === "Returned" && event.toBusinessStatus === "Queued");
}
