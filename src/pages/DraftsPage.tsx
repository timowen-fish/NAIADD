import { useEffect, useMemo, useState } from "react";
import type { UserProfile } from "../types/user";
import type {
  DataEntryStep,
  SurveySession,
} from "../types/surveySession";
import type { SurveySubmission } from "../types/submission";
import {
  flushLocalSurveyStorage,
  activateSurveyDraftDurably,
  createSurveyDraft,
  deleteSurveyDraft,
  duplicateSurveyDraft,
  listSurveyDraftRecords,
  type SurveyDraftMetadata,
  WORKFLOW_SESSION_EVENT,
} from "../services/surveySessionService";
import {
  loadSubmissionHistory,
  validateSubmissionSession,
} from "../services/submissionService";
import { DELIVERY_CHANGED, listLocalDeliveries } from "../services/submissionDeliveryStore";
import { sameSurvey, type DeliveryRecord } from "../services/submissionDeliveryModel";
import { isReleaseDraft } from "../services/releaseEntryModel";
import { confirmedResubmission } from "../services/returnedSubmissionModel";
import "../styles/DraftsPage.css";

type DraftsPageProps = {
  profile: UserProfile;
};

type DraftFilter =
  | "all"
  | "in-progress"
  | "ready"
  | "submitted"
  | "queued"
  | "merged"
  | "delivery";

type DraftStatus =
  | "In Progress"
  | "Ready to Submit"
  | "Submitted"
  | "Queued"
  | "Merged"
  | "Delivery Pending"
  | "Delivery Blocked"
  | "Revision Conflict"
  | "Returned for Edits";

type DraftSummary = {
  session: SurveySession;
  metadata: SurveyDraftMetadata;
  status: DraftStatus;
  submission: SurveySubmission | null;
  surveyors: string;
  currentStepLabel: string;
};

const APP_ROUTE_EVENT = "naiadd-app-route";

const FILTERS: Array<{ id: DraftFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "in-progress", label: "In Progress" },
  { id: "ready", label: "Ready" },
  { id: "submitted", label: "Submitted" },
  { id: "queued", label: "Queued" },
  { id: "merged", label: "Merged" },
  { id: "delivery", label: "Local Delivery" },
];

const STEP_LABELS: Record<DataEntryStep, string> = {
  location: "Location",
  survey: "Survey Information",
  specimens: "Specimens",
  review: "Review",
  submit: "Submit",
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function cleanText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function firstText(
  value: unknown,
  keys: readonly string[],
  fallback = "",
): string {
  const record = asRecord(value);

  for (const key of keys) {
    const candidate = cleanText(record[key]);

    if (candidate) {
      return candidate;
    }
  }

  return fallback;
}

function sessionSurveyors(session: SurveySession): string {
  const survey = asRecord(session.survey);

  for (const key of [
    "Release Crew",
    "Surveyors",
    "surveyors",
    "LeadBiologist",
    "leadBiologist",
    "Crew",
    "crew",
  ]) {
    const value = survey[key];

    if (Array.isArray(value)) {
      const joined = value
        .map(cleanText)
        .filter(Boolean)
        .join(", ");

      if (joined) {
        return joined;
      }
    }

    const text = cleanText(value);

    if (text) {
      return text;
    }
  }

  return isReleaseDraft(session) ? "Release crew not entered" : "Surveyors not entered";
}

function formatDate(
  value: string,
  includeTime = false,
): string {
  if (!value) {
    return "Not entered";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(includeTime
      ? {
          hour: "numeric",
          minute: "2-digit",
        }
      : {}),
  }).format(date);
}

function processingStatus(
  submission: SurveySubmission,
): string {
  const processing = asRecord(submission.processing);
  const metadata = asRecord(submission.metadata);

  return (
    cleanText(processing.businessStatus) ||
    cleanText(metadata.status) ||
    "Queued"
  );
}

function submissionForSession(
  session: SurveySession,
  submissions: SurveySubmission[],
): SurveySubmission | null {
  return (
    submissions.find((submission) => {
      const metadata = asRecord(submission.metadata);

      return (
        cleanText(metadata.collectionId) ===
          session.collectionId ||
        cleanText(metadata.sessionId) === session.id
      );
    }) ?? null
  );
}

function draftStatus(
  session: SurveySession,
  submission: SurveySubmission | null,
): DraftStatus {
  if (submission) {
    const status = processingStatus(submission).toLowerCase();

    if (status === "merged" || status === "archived") {
      return "Merged";
    }

    if (status === "queued") {
      return "Queued";
    }

    return "Submitted";
  }

  const errors = validateSubmissionSession(session).filter(
    (issue) => issue.severity === "error",
  );

  return errors.length === 0
    ? "Ready to Submit"
    : "In Progress";
}

function statusTone(status: DraftStatus): string {
  switch (status) {
    case "Ready to Submit":
      return "ready";
    case "Submitted":
      return "submitted";
    case "Queued":
      return "queued";
    case "Merged":
      return "merged";
    default:
      return "in-progress";
  }
}

function matchesFilter(
  status: DraftStatus,
  filter: DraftFilter,
): boolean {
  if (filter === "all") {
    return true;
  }

  if (filter === "in-progress") {
    return status === "In Progress" || status === "Returned for Edits";
  }

  if (filter === "ready") {
    return status === "Ready to Submit";
  }

  if (filter === "submitted") {
    return status === "Submitted";
  }

  if (filter === "queued") {
    return status === "Queued";
  }
  if (filter === "delivery") return status === "Delivery Pending" || status === "Delivery Blocked" || status === "Revision Conflict";

  return status === "Merged";
}

function routeToDataEntry(): void {
  window.dispatchEvent(
    new CustomEvent(APP_ROUTE_EVENT, {
      detail: { routeId: "data-entry" },
    }),
  );
}

function DraftMetric({
  label,
  value,
  detail,
}: {
  label: string;
  value: number;
  detail: string;
}) {
  return (
    <article className="drafts-metric-card">
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </article>
  );
}

function DraftCard({
  draft,
  busy,
  onContinue,
  onDuplicate,
  onDelete,
}: {
  draft: DraftSummary;
  busy: boolean;
  onContinue: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const submissionId = draft.submission
    ? firstText(
        draft.submission.metadata,
        ["submissionId"],
      )
    : "";

  return (
    <article className={`draft-card ${isReleaseDraft(draft.session) ? "draft-card-release" : "draft-card-survey"}`}>
      <div className="draft-card-topline">
        <div className="draft-card-title">
          <span
            className="draft-card-icon"
            aria-hidden="true"
          >
            ≋
          </span>

          <div>
            <h2>{draft.metadata.siteName}</h2>
            <p>{draft.metadata.waterbody} · {isReleaseDraft(draft.session) ? "Release Data" : "Survey Data"}</p>
          </div>
        </div>

        <span
          className={`draft-status-badge ${statusTone(
            draft.status,
          )}`}
        >
          {draft.status}
        </span>
      </div>

      <div className="draft-card-identifiers">
        <div>
          <span>Collection ID</span>
          <strong>{draft.metadata.collectionId}</strong>
        </div>

        {submissionId && (
          <div>
            <span>Submission ID</span>
            <strong>{submissionId}</strong>
          </div>
        )}
      </div>

      <div className="draft-card-details">
        <div>
          <span
            className="draft-detail-icon"
            aria-hidden="true"
          >
            ◷
          </span>

          <div>
            <small>{isReleaseDraft(draft.session) ? "Release date" : "Survey date"}</small>
            <strong>
              {formatDate(draft.metadata.surveyDate)}
            </strong>
          </div>
        </div>

        <div>
          <span
            className="draft-detail-icon"
            aria-hidden="true"
          >
            ♙
          </span>

          <div>
            <small>{isReleaseDraft(draft.session) ? "Release crew" : "Surveyors"}</small>
            <strong>{draft.surveyors}</strong>
          </div>
        </div>

        <div>
          <span
            className="draft-detail-icon"
            aria-hidden="true"
          >
            ◉
          </span>

          <div>
            <small>Last edited</small>
            <strong>
              {formatDate(draft.metadata.updatedAt, true)}
            </strong>
          </div>
        </div>
      </div>

      <div className="draft-progress">
        <div className="draft-progress-heading">
          <div>
            <span>{isReleaseDraft(draft.session) ? "Release progress" : "Survey progress"}</span>
            <strong>{draft.currentStepLabel}</strong>
          </div>

          <b>{draft.metadata.progressPercent}%</b>
        </div>

        <div
          className="draft-progress-track"
          role="progressbar"
          aria-label={`${isReleaseDraft(draft.session) ? "Release" : "Survey"} progress ${draft.metadata.progressPercent}%`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={draft.metadata.progressPercent}
        >
          <span
            style={{
              width: `${draft.metadata.progressPercent}%`,
            }}
          />
        </div>

        <small>
          {draft.metadata.completedSteps} of{" "}
          {draft.metadata.totalSteps} workflow sections complete
        </small>
      </div>

      <div className="draft-card-counts">
        <div>
          <strong>{draft.metadata.specimenCount}</strong>
          <span>{isReleaseDraft(draft.session) ? "Mussels released" : "Specimens"}</span>
        </div>

        <div>
          <strong>{draft.metadata.speciesCount}</strong>
          <span>Species</span>
        </div>
      </div>

      {isReleaseDraft(draft.session) && <p>Release Data · locally saved.</p>}
      {draft.session.returnedSubmission && <p>DBA correction · revision {draft.session.returnedSubmission.revision}. Resubmit online to the original record.</p>}
      {matchesFilter(draft.status, "delivery") && <p>Check Submission History for the frozen queued copy. Editing this draft does not modify an existing submission.</p>}
      <div className="draft-card-actions">
        <button
          type="button"
          className="draft-primary-action"
          disabled={busy || Boolean(draft.submission)}
          onClick={onContinue}
        >
          {draft.submission
            ? "Submitted"
            : busy
              ? "Opening..."
              : "Continue Editing"}
        </button>

        <button
          type="button"
          className="draft-secondary-action"
          disabled={busy || !!draft.session.returnedSubmission}
          onClick={onDuplicate}
        >
          Duplicate
        </button>

        <button
          type="button"
          className="draft-delete-action"
          disabled={busy}
          onClick={onDelete}
        >
          Delete
        </button>
      </div>
    </article>
  );
}

export default function DraftsPage({
  profile,
}: DraftsPageProps) {
  const [sessions, setSessions] = useState<
    Array<{
      session: SurveySession;
      metadata: SurveyDraftMetadata;
    }>
  >([]);
  const [submissions, setSubmissions] = useState<
    SurveySubmission[]
  >([]);
  const [filter, setFilter] =
    useState<DraftFilter>("all");
  const [localDeliveries, setLocalDeliveries] = useState<DeliveryRecord[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function refresh(options?: {
    preserveMessages?: boolean;
  }): Promise<void> {
    if (!options?.preserveMessages) {
      setMessage("");
      setError("");
    }

    setSessions(listSurveyDraftRecords(profile.uid));

    try {
      const [history, deliveries] = await Promise.all([
        loadSubmissionHistory(profile.uid), listLocalDeliveries(profile.uid),
      ]);
      setSubmissions(history.records);
      setLocalDeliveries(deliveries);
      if (history.cached) setMessage("Drafts are local. Submitted statuses are from saved history and may be out of date.");
    } catch {
      setError(
        "Saved drafts are available, but submitted survey statuses could not be refreshed.",
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();

    const handleSessionChange = () => {
      setSessions(
        listSurveyDraftRecords(profile.uid),
      );
    };

    const deliveryChanged = (event: Event) => {
      if ((event as CustomEvent).detail?.uid !== profile.uid) return;
      if ((event as CustomEvent).detail?.state === "confirmed") void refresh({ preserveMessages: true });
      else void listLocalDeliveries(profile.uid).then(setLocalDeliveries).catch(console.warn);
    };
    window.addEventListener(DELIVERY_CHANGED, deliveryChanged);
    window.addEventListener(
      WORKFLOW_SESSION_EVENT,
      handleSessionChange,
    );

    return () => {
      window.removeEventListener(DELIVERY_CHANGED, deliveryChanged);
      window.removeEventListener(
        WORKFLOW_SESSION_EVENT,
        handleSessionChange,
      );
    };
  }, [profile.uid]);

  const drafts = useMemo<DraftSummary[]>(() => {
    return sessions
      .map(({ session, metadata }) => {
        if (isReleaseDraft(session)) return {
          session, metadata, status: "In Progress", submission: null,
          surveyors: sessionSurveyors(session),
          currentStepLabel: metadata.currentStep === "survey" ? "Release Information" :
            metadata.currentStep === "specimens" ? "Release Batches" : STEP_LABELS[metadata.currentStep],
        } satisfies DraftSummary;
        const remote = submissionForSession(session, submissions);
        const local = localDeliveries.find(record => record.submission.metadata.collectionId === session.collectionId);
        const matches = (candidate: SurveySubmission) => sameSurvey(candidate, {
          ...candidate,
          metadata: { ...candidate.metadata, collectionId: session.collectionId, ownerUid: session.ownerUid, specimenFormType: session.specimenFormType },
          payload: { location: session.location, survey: session.survey, specimens: session.specimens },
        });
        const candidate = remote ?? local?.remoteSubmission ?? null;
        // A correction intentionally differs from the original frozen delivery.
        // Only the verified *next* revision can close its local draft.
        const correction = !!session.returnedSubmission || session.id.startsWith("RETURNED_");
        let correctionConfirmed = false;
        try { correctionConfirmed = !!remote && confirmedResubmission(remote, session); } catch { /* invalid imported link cannot close a draft */ }
        const submission = correction
          ? (correctionConfirmed ? remote : null)
          : candidate && matches(candidate) ? candidate : null;
        const status: DraftStatus = correction ? (submission ? draftStatus(session, submission) : "Returned for Edits") : (local && !matches(local.submission)) || (candidate && !submission)
          ? "Revision Conflict"
          : local?.state === "blocked" ? "Delivery Blocked"
          : local?.state === "pending" && !submission ? "Delivery Pending"
          : draftStatus(session, submission);

        return {
          session,
          metadata,
          submission,
          status,
          surveyors: sessionSurveyors(session),
          currentStepLabel:
            STEP_LABELS[metadata.currentStep],
        };
      })
      .sort((left, right) =>
        right.metadata.updatedAt.localeCompare(
          left.metadata.updatedAt,
        ),
      );
  }, [sessions, submissions, localDeliveries]);

  const counts = useMemo(() => {
    return drafts.reduce(
      (result, draft) => {
        if (draft.status === "In Progress" || draft.status === "Returned for Edits") {
          result.inProgress += 1;
        }

        if (draft.status === "Ready to Submit") {
          result.ready += 1;
        }

        if (
          draft.status === "Submitted" ||
          draft.status === "Queued" ||
          draft.status === "Merged"
        ) {
          result.submitted += 1;
        }

        if (draft.status === "Queued") {
          result.queued += 1;
        }

        if (draft.status === "Merged") {
          result.merged += 1;
        }
        if (matchesFilter(draft.status, "delivery")) result.delivery += 1;

        return result;
      },
      {
        inProgress: 0,
        ready: 0,
        submitted: 0,
        queued: 0,
        merged: 0,
        delivery: 0,
      },
    );
  }, [drafts]);

  const visibleDrafts = useMemo(() => {
    const term = search.trim().toLowerCase();

    return drafts.filter((draft) => {
      if (!matchesFilter(draft.status, filter)) {
        return false;
      }

      if (!term) {
        return true;
      }

      const submissionId = draft.submission
        ? firstText(
            draft.submission.metadata,
            ["submissionId"],
          )
        : "";

      return [
        draft.metadata.searchableText,
        draft.surveyors,
        submissionId,
        draft.status,
      ].some((value) =>
        value.toLowerCase().includes(term),
      );
    });
  }, [drafts, filter, search]);

  async function handleContinue(
    session: SurveySession,
  ): Promise<void> {
    setBusyId(session.id);
    setError("");

    try {
      setMessage("Opening saved survey...");
      await activateSurveyDraftDurably(profile.uid, session.id);
      window.alert("Selected Draft Added to Data Entry Workflow");
      routeToDataEntry();
    } catch {
      setMessage("");
      setError("This saved survey could not be opened.");
    } finally {
      setBusyId("");
    }
  }

  async function handleDuplicate(
    session: SurveySession,
  ): Promise<void> {
    setBusyId(session.id);
    setError("");
    setMessage("");

    try {
      duplicateSurveyDraft(profile.uid, session.id);
      await flushLocalSurveyStorage(profile.uid);
      setMessage(
        "Survey duplicated. The new copy is ready to edit.",
      );
      await refresh({ preserveMessages: true });
    } catch (error) {
      setError(error instanceof Error ? error.message : "This survey could not be duplicated.");
    } finally {
      setBusyId("");
    }
  }

  async function handleDelete(
    session: SurveySession,
  ): Promise<void> {
    const record = sessions.find(
      (item) => item.session.id === session.id,
    );

    const siteName =
      record?.metadata.siteName ?? "this survey";

    const confirmed = window.confirm(
      `Delete the saved survey for ${siteName}? The draft will be removed from the active list. Permanent archived copies are retained.`,
    );

    if (!confirmed) {
      return;
    }

    setBusyId(session.id);
    setError("");
    setMessage("");

    try {
      deleteSurveyDraft(profile.uid, session.id);
      await flushLocalSurveyStorage(profile.uid);
      setMessage("Saved survey removed from the draft list.");
      await refresh({ preserveMessages: true });
    } catch {
      setError("This saved survey could not be deleted.");
    } finally {
      setBusyId("");
    }
  }

  async function handleNewSurvey(): Promise<void> {
    setBusyId("new");
    setError("");
    setMessage("");

    try {
      const session = createSurveyDraft(profile.uid);
      await activateSurveyDraftDurably(profile.uid, session.id);
      routeToDataEntry();
    } catch {
      setError("A new survey could not be created.");
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="drafts-page">
      <header className="drafts-page-header">
        <div>
          <p className="drafts-eyebrow">
            DATA WORKBENCH
          </p>
          <h1>Drafts</h1>
          <span>
            Continue saved survey and release records, review progress, and track submitted records.
          </span>
        </div>

        <button
          type="button"
          className="drafts-new-button"
          disabled={busyId === "new"}
          onClick={handleNewSurvey}
        >
          <span aria-hidden="true">＋</span>
          {busyId === "new"
            ? "Creating..."
            : "New Record"}
        </button>
      </header>

      <section
        className="drafts-metrics-grid"
        aria-label="Draft summary"
      >
        <DraftMetric
          label="In Progress"
          value={counts.inProgress}
          detail="Surveys still being entered"
        />
        <DraftMetric
          label="Ready"
          value={counts.ready}
          detail="Complete and ready to submit"
        />
        <DraftMetric
          label="Submitted"
          value={counts.submitted}
          detail="Sent to the submission system"
        />
        <DraftMetric
          label="Queued"
          value={counts.queued}
          detail="Awaiting processing"
        />
        <DraftMetric
          label="Merged"
          value={counts.merged}
          detail="Included in a published dataset"
        />
        <DraftMetric label="Local Delivery" value={counts.delivery} detail="Pending or needs attention" />
      </section>

      {(message || error) && (
        <div
          className={
            error
              ? "drafts-alert drafts-alert-error"
              : "drafts-alert"
          }
          role={error ? "alert" : "status"}
        >
          {error || message}
        </div>
      )}

      <section className="drafts-toolbar">
        <label className="drafts-search">
          <span aria-hidden="true">⌕</span>

          <input
            type="search"
            value={search}
            placeholder="Search site, waterbody, species, Collection ID, or Submission ID"
            onChange={(event) =>
              setSearch(event.target.value)
            }
          />

          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch("")}
            >
              ×
            </button>
          )}
        </label>

        <button
          type="button"
          className="drafts-refresh-button"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            void refresh();
          }}
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </section>

      <div
        className="drafts-filter-row"
        aria-label="Filter drafts"
      >
        {FILTERS.map((item) => (
          <button
            type="button"
            key={item.id}
            className={
              filter === item.id ? "active" : ""
            }
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <section className="drafts-results-heading">
        <div>
          <h2>
            {filter === "all"
              ? "All Survey Work"
              : FILTERS.find(
                  (item) => item.id === filter,
                )?.label}
          </h2>

          <span>
            {visibleDrafts.length}{" "}
            {visibleDrafts.length === 1
              ? "record"
              : "records"}
          </span>
        </div>

        <span>Sorted by most recently edited</span>
      </section>

      {loading && drafts.length === 0 ? (
        <div className="drafts-empty-state">
          <span
            className="drafts-empty-icon"
            aria-hidden="true"
          >
            ◌
          </span>
          <h2>Loading survey work...</h2>
          <p>
            Your locally saved drafts and submission
            statuses are loading.
          </p>
        </div>
      ) : visibleDrafts.length > 0 ? (
        <section className="drafts-card-grid">
          {visibleDrafts.map((draft) => (
            <DraftCard
              key={draft.session.id}
              draft={draft}
              busy={busyId === draft.session.id}
              onContinue={() =>
                handleContinue(draft.session)
              }
              onDuplicate={() =>
                handleDuplicate(draft.session)
              }
              onDelete={() =>
                handleDelete(draft.session)
              }
            />
          ))}
        </section>
      ) : (
        <div className="drafts-empty-state">
          <span
            className="drafts-empty-icon"
            aria-hidden="true"
          >
            ▤
          </span>

          <h2>
            {drafts.length === 0
              ? "No saved surveys yet"
              : "No matching surveys"}
          </h2>

          <p>
            {drafts.length === 0
              ? "Start a new survey and it will appear here automatically."
              : "Try clearing the search or selecting a different status filter."}
          </p>

          {drafts.length === 0 && (
            <button
              type="button"
              className="drafts-new-button"
              disabled={busyId === "new"}
              onClick={handleNewSurvey}
            >
              Start New Survey
            </button>
          )}
        </div>
      )}
    </div>
  );
}
