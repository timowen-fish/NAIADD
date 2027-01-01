import { assertSubmissionRoute, databaseRoute } from "./submissionRoute";
import type { RecordKind } from "../types/surveySession";
import {
  collection,
  doc,
  getDocsFromServer,
  runTransaction,
  type DocumentData,
} from "firebase/firestore";
import { db } from "../firebase";
import { markReturned, submissionRevision } from "./returnedSubmissionModel";
import type {
  SubmissionHistoryActorType,
  SubmissionHistoryEvent,
  SubmissionHistoryEventType,
  SubmissionProcessing,
  SubmissionProcessingState,
  SubmissionStatus,
  SurveySubmission,
} from "../types/submission";
import type { UserProfile } from "../types/user";


export type SubmissionQueueRecord = {
  documentId: string;
  submission: SurveySubmission;
};

type StatusUpdateOptions = {
  reason?: string;
  expectedRevision?: number;
  kind?: RecordKind;
};

function isSubmissionStatus(value: unknown): value is SubmissionStatus {
  return (
    value === "Draft" ||
    value === "Queued" ||
    value === "Approved" ||
    value === "Archived" ||
    value === "Merged" ||
    value === "Rejected" ||
    value === "Returned"
  );
}

function normalizeSubmission(
  documentId: string,
  data: DocumentData,
): SubmissionQueueRecord | null {
  if (
    !data ||
    typeof data !== "object" ||
    typeof data.schemaVersion !== "number" ||
    !data.metadata ||
    typeof data.metadata !== "object"
  ) {
    return null;
  }

  const submission = data as SurveySubmission;

  if (!submission.metadata.submissionId) {
    submission.metadata.submissionId = documentId;
  }

  return {
    documentId,
    submission,
  };
}

function historyEventId(now = new Date()): string {
  return `HIST_${now.getTime()}_${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
}

function actorType(profile: UserProfile): SubmissionHistoryActorType {
  return profile.role === "admin" ? "admin" : "dba";
}

function processingDefaults(
  submission: SurveySubmission,
): SubmissionProcessing {
  const current = submission.processing;
  const status = submissionBusinessStatus(submission);

  return {
    businessStatus: status,
    processingState: current?.processingState ?? "Pending",
    queuedAt:
      current?.queuedAt ??
      submission.metadata.queuedAt ??
      submission.metadata.createdAt,
    processingStartedAt: current?.processingStartedAt ?? null,
    processingCompletedAt: current?.processingCompletedAt ?? null,
    approvedAt: current?.approvedAt ?? null,
    archivedAt:
      current?.archivedAt ?? submission.metadata.archivedAt ?? null,
    mergedAt:
      current?.mergedAt ?? submission.metadata.mergedAt ?? null,
    rejectedAt:
      current?.rejectedAt ?? submission.metadata.rejectedAt ?? null,
    rejectionReason:
      current?.rejectionReason ??
      submission.metadata.rejectionReason ??
      null,
    returnedAt: current?.returnedAt ?? submission.metadata.returnedAt ?? null,
    returnReason: current?.returnReason ?? submission.metadata.returnReason ?? null,
    returnedByUid: current?.returnedByUid ?? submission.metadata.returnedByUid ?? null,
    returnedByDisplayName: current?.returnedByDisplayName ?? submission.metadata.returnedByDisplayName ?? null,
    driveFileId:
      current?.driveFileId ?? submission.metadata.driveFileId ?? null,
    driveFileName: current?.driveFileName ?? null,
    driveWebViewUrl: current?.driveWebViewUrl ?? null,
    approvedByUid: current?.approvedByUid ?? null,
    approvedByDisplayName:
      current?.approvedByDisplayName ?? null,
    mergedByUid: current?.mergedByUid ?? null,
    mergedByDisplayName: current?.mergedByDisplayName ?? null,
    retryCount: current?.retryCount ?? 0,
    lastAttemptAt: current?.lastAttemptAt ?? null,
    lastErrorCode: current?.lastErrorCode ?? null,
    lastErrorMessage: current?.lastErrorMessage ?? null,
    validationIssues: current?.validationIssues ?? [],
  };
}

function appendHistoryEvent(
  submission: SurveySubmission,
  type: SubmissionHistoryEventType,
  profile: UserProfile,
  message: string,
  fromBusinessStatus: SubmissionStatus | null,
  toBusinessStatus: SubmissionStatus | null,
  fromProcessingState: SubmissionProcessingState | null,
  toProcessingState: SubmissionProcessingState | null,
  details?: Record<string, unknown>,
): SubmissionHistoryEvent[] {
  const now = new Date();
  const event: SubmissionHistoryEvent = {
    id: historyEventId(now),
    type,
    occurredAt: now.toISOString(),
    actorType: actorType(profile),
    actorUid: profile.uid,
    actorDisplayName:
      profile.displayName || profile.email || profile.uid,
    message,
    fromBusinessStatus,
    toBusinessStatus,
    fromProcessingState,
    toProcessingState,
    ...(details ? { details } : {}),
  };

  return [...(submission.history ?? []), event];
}

async function updateSubmissionStatus(
  documentId: string,
  nextStatus: SubmissionStatus,
  profile: UserProfile,
  eventType: SubmissionHistoryEventType,
  message: string,
  options: StatusUpdateOptions = {},
): Promise<void> {
  const submissionRef = doc(
    db,
    databaseRoute(options.kind ?? "survey").submissions,
    documentId,
  );

  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(submissionRef);

    if (!snapshot.exists()) {
      throw new Error(`Submission ${documentId} no longer exists.`);
    }

    const submission = snapshot.data() as SurveySubmission;
    assertSubmissionRoute(submission, options.kind ?? "survey");
    if (options.expectedRevision !== undefined && submissionRevision(submission) !== options.expectedRevision)
      throw new Error("This submission has a newer revision. Refresh and review it again.");
    const currentStatus = submissionBusinessStatus(submission);
    const processing = processingDefaults(submission);
    const now = new Date().toISOString();

    if (currentStatus === "Merged") {
      throw new Error("Merged submissions cannot be changed.");
    }

    if (nextStatus === "Approved" && currentStatus !== "Queued") {
      throw new Error(
        `Only Queued submissions can be approved. This submission is ${currentStatus}.`,
      );
    }

    if (
      nextStatus === "Rejected" &&
      currentStatus !== "Queued" &&
      currentStatus !== "Approved"
    ) {
      throw new Error(
        `Only Queued or Approved submissions can be rejected. This submission is ${currentStatus}.`,
      );
    }

    const nextProcessing: SubmissionProcessing = {
      ...processing,
      businessStatus: nextStatus,
    };

    if (nextStatus === "Approved") {
      nextProcessing.approvedAt = now;
      nextProcessing.approvedByUid = profile.uid;
      nextProcessing.approvedByDisplayName =
        profile.displayName || profile.email || profile.uid;
      nextProcessing.rejectedAt = null;
      nextProcessing.rejectionReason = null;
    }

    if (nextStatus === "Rejected") {
      nextProcessing.rejectedAt = now;
      nextProcessing.rejectionReason =
        options.reason?.trim() || "Rejected by reviewer.";
    }

    if (nextStatus === "Archived") {
      nextProcessing.archivedAt = now;
    }

    const history = appendHistoryEvent(
      submission,
      eventType,
      profile,
      message,
      currentStatus,
      nextStatus,
      processing.processingState,
      processing.processingState,
      options.reason ? { reason: options.reason } : undefined,
    );

    transaction.update(submissionRef, {
      metadata: {
        ...submission.metadata,
        status: nextStatus,
        approvedAt:
          nextStatus === "Approved"
            ? now
            : submission.metadata.approvedAt ?? null,
        archivedAt:
          nextStatus === "Archived"
            ? now
            : submission.metadata.archivedAt ?? null,
        rejectedAt:
          nextStatus === "Rejected"
            ? now
            : submission.metadata.rejectedAt ?? null,
        rejectionReason:
          nextStatus === "Rejected"
            ? nextProcessing.rejectionReason
            : submission.metadata.rejectionReason ?? null,
      },
      processing: nextProcessing,
      history,
    });
  });
}

export function submissionBusinessStatus(
  submission: SurveySubmission,
): SubmissionStatus {
  const processingStatus = submission.processing?.businessStatus;

  if (isSubmissionStatus(processingStatus)) {
    return processingStatus;
  }

  if (isSubmissionStatus(submission.metadata.status)) {
    return submission.metadata.status;
  }

  return "Queued";
}

export function submissionPayload(
  submission: SurveySubmission,
) {
  return submission.payload;
}

export async function listSubmissionQueue(
  maximumResults = Number.MAX_SAFE_INTEGER,
  kind: RecordKind = "survey",
): Promise<SubmissionQueueRecord[]> {
  // Do not limit an unordered document-ID query before sorting: it can hide
  // brand-new submissions or older items still awaiting DBA review.
  const snapshot = await getDocsFromServer(collection(db, databaseRoute(kind).submissions));
  if (snapshot.metadata.hasPendingWrites) throw new Error("DBA queue is not yet server-verified.");

  return snapshot.docs
    .map((document) =>
      normalizeSubmission(document.id, document.data()),
    )
    .filter(
      (item): item is SubmissionQueueRecord => item !== null,
    )
    .map(item => { assertSubmissionRoute(item.submission, kind); return item; })
    .sort((left, right) =>
      right.submission.metadata.createdAt.localeCompare(
        left.submission.metadata.createdAt,
      ),
    ).slice(0, Math.max(1, maximumResults));
}

export async function approveSubmission(
  documentId: string,
  profile: UserProfile,
  expectedRevision?: number,
  kind: RecordKind = "survey",
): Promise<void> {
  await updateSubmissionStatus(
    documentId,
    "Approved",
    profile,
    "Approved",
    "Submission approved for publication.",
    { expectedRevision, kind },
  );
}

export async function rejectSubmission(
  documentId: string,
  reason: string,
  profile: UserProfile,
  expectedRevision?: number,
  kind: RecordKind = "survey",
): Promise<void> {
  const cleanedReason = reason.trim();

  if (!cleanedReason) {
    throw new Error("Enter a rejection reason.");
  }

  await updateSubmissionStatus(
    documentId,
    "Rejected",
    profile,
    "Rejected",
    `Submission rejected: ${cleanedReason}`,
    { reason: cleanedReason, expectedRevision, kind },
  );
}

export async function archiveSubmission(
  documentId: string,
  profile: UserProfile,
  expectedRevision?: number,
  kind: RecordKind = "survey",
): Promise<void> {
  await updateSubmissionStatus(
    documentId,
    "Archived",
    profile,
    "Archived",
    "Submission archived.",
    { expectedRevision, kind },
  );
}

export async function retrySubmission(
  documentId: string,
  profile: UserProfile,
  expectedRevision?: number,
  kind: RecordKind = "survey",
): Promise<void> {
  const submissionRef = doc(
    db,
    databaseRoute(kind).submissions,
    documentId,
  );

  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(submissionRef);

    if (!snapshot.exists()) {
      throw new Error(`Submission ${documentId} no longer exists.`);
    }

    const submission = snapshot.data() as SurveySubmission;
    assertSubmissionRoute(submission, kind);
    if (expectedRevision !== undefined && submissionRevision(submission) !== expectedRevision) throw new Error("Review the newer revision first.");
    const processing = processingDefaults(submission);

    if (processing.businessStatus === "Returned" || processing.processingState !== "Failed") {
      throw new Error(
        "Only submissions in a Failed processing state can be retried.",
      );
    }

    const now = new Date().toISOString();
    const nextProcessing: SubmissionProcessing = {
      ...processing,
      processingState: "Pending",
      retryCount: processing.retryCount + 1,
      lastAttemptAt: now,
      lastErrorCode: null,
      lastErrorMessage: null,
    };

    const history = appendHistoryEvent(
      submission,
      "Retried",
      profile,
      "Submission processing retry requested.",
      processing.businessStatus,
      processing.businessStatus,
      processing.processingState,
      "Pending",
      { retryCount: nextProcessing.retryCount },
    );

    transaction.update(submissionRef, {
      processing: nextProcessing,
      history,
    });
  });
}


export async function returnSubmissionForEdits(
  documentId: string, reason: string, profile: UserProfile, expectedRevision: number, kind: RecordKind = "survey",
): Promise<void> {
  if (!profile.active || profile.role !== "admin") throw new Error("Only an active administrator can return a submission.");
  const ref = doc(db, databaseRoute(kind).submissions, documentId);
  await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error("The submission no longer exists.");
    const current = snapshot.data() as SurveySubmission;
    assertSubmissionRoute(current, kind);
    // Metadata IDs historically match the Firestore document ID. Refuse an
    // ambiguous legacy record rather than creating another submission.
    if (current.metadata.submissionId !== documentId) throw new Error("Submission identity needs DBA attention.");
    const next = markReturned({ ...current, processing: processingDefaults(current) }, reason,
      { uid: profile.uid, displayName: profile.displayName || profile.email || profile.uid, role: profile.role },
      expectedRevision);
    transaction.update(ref, { metadata: next.metadata, processing: next.processing, history: next.history });
  });
}
