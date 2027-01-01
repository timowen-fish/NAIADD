import { useEffect, useMemo, useRef, useState } from "react";
import type { UserProfile } from "../../types/user";
import { isReleaseDraft } from "../../services/releaseEntryModel";
import { submitSurvey, submitRelease } from "../../services/submissionService";
import {
  saveSurveySession, flushLocalSurveyStorage, flushSurveyStateBackup,
} from "../../services/surveySessionService";
import { downloadSurveyFile } from "../../services/surveyFileService";
import type {
  SubmissionValidationIssue,
  SurveySubmission,
} from "../../types/submission";
import type { SurveySession } from "../../types/surveySession";
import "../../styles/SubmitStep.css";

type Props = {
  session: SurveySession;
  profile: UserProfile;
  onBack: () => void;
  onStartNewSurvey: (confirmed: boolean) => void;
};

type AnyRecord = Record<string, unknown>;

type ScreenState =
  | "ready"
  | "saving"
  | "saved"
  | "submitting"
  | "success"
  | "offline"
  | "failed";

type Stage = "package" | "validate" | "queue";

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object"
    ? (value as AnyRecord)
    : {};
}

function firstValue(
  record: AnyRecord,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    const value = record[key];

    if (
      value !== undefined &&
      value !== null &&
      String(value).trim() !== ""
    ) {
      return value;
    }
  }

  return null;
}

function display(value: unknown, fallback = "—"): string {
  if (
    value === undefined ||
    value === null ||
    String(value).trim() === ""
  ) {
    return fallback;
  }

  if (Array.isArray(value)) {
    return value.map(String).filter(Boolean).join(", ") || fallback;
  }

  return String(value);
}

function numeric(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) =>
    window.setTimeout(resolve, milliseconds),
  );
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function specimenTypeLabel(
  type: SurveySession["specimenFormType"],
): string {
  if (type === "standard_mussel") {
    return "Standard Mussel Processing";
  }

  if (type === "release_batch") return "Release Batches";
  if (type === "quads") return "Quads";
  if (type === "musselrama") return "Musselrama";

  return "Not selected";
}

function validationMessage(
  issues: SubmissionValidationIssue[],
): string {
  if (issues.length === 0) {
    return "The survey could not be submitted.";
  }

  return issues.map((issue) => issue.message).join(" ");
}

export default function SubmitStep({
  session,
  profile,
  onBack,
  onStartNewSurvey,
}: Props) {
  const [screenState, setScreenState] =
    useState<ScreenState>("ready");
  const [stage, setStage] = useState<Stage>("package");
  const [message, setMessage] = useState("");
  const [failureCode, setFailureCode] = useState("");
  const failureDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (screenState === "failed" && failureDialog.current && !failureDialog.current.open) {
      failureDialog.current.showModal();
    }
  }, [screenState]);
  const [draftVerified, setDraftVerified] = useState(false);
  const [physicalBackupPending, setPhysicalBackupPending] = useState(false);
  const [fileMessage, setFileMessage] = useState("");
  const inFlight = useRef(false);
  const [submission, setSubmission] =
    useState<SurveySubmission | null>(null);
  const [warnings, setWarnings] = useState<
    SubmissionValidationIssue[]
  >([]);

  const release = isReleaseDraft(session);
  const label = release ? "Release" : "Survey";
  const location = asRecord(session.location);
  const survey = asRecord(session.survey);

  const rows = useMemo(
    () =>
      Array.isArray(session.specimens)
        ? session.specimens.map(asRecord)
        : [],
    [session.specimens],
  );

  const realRows = useMemo(
    () =>
      rows.filter((row) => {
        const scientificName = display(
          firstValue(row, [
            "ScientificName", "Scientific Name",
            "scientificName",
          ]),
          "",
        );

        return (
          scientificName !== "" &&
          scientificName !== "No Specimen"
        );
      }),
    [rows],
  );

  const totalSpecimens = useMemo(
    () =>
      realRows.reduce(
        (sum, row) =>
          sum +
          (numeric(
            firstValue(row, ["Quantity", "quantity", "Release Count"]),
          ) ?? 1),
        0,
      ),
    [realRows],
  );

  const speciesCount = useMemo(
    () =>
      new Set(
        realRows
          .map((row) =>
            display(
              firstValue(row, [
                "ScientificName", "Scientific Name",
                "scientificName",
              ]),
              "",
            ),
          )
          .filter(Boolean),
      ).size,
    [realRows],
  );

  const waterbody = display(
    firstValue(location, ["Waterbody", "waterbody"]),
  );

  const siteName = display(
    firstValue(location, ["SiteName", "siteName"]),
  );

  const collectionId = session.collectionId || display(
    firstValue(survey, [
      "CollectionID",
      "CollectionId",
      "collectionID",
      "collectionId",
    ]),
    session.id,
  );

  const surveyType = display(
    firstValue(survey, [
      "Survey_Type", "Release Method",
      "SurveyType",
      "surveyType",
      "Geartype",
    ]),
  );

  function exportSurvey(): void {
    try {
      downloadSurveyFile(session);
      setFileMessage("Survey file download requested. Check your Downloads folder.");
    } catch (error) {
      setFileMessage(error instanceof Error ? error.message : "Unable to export survey file.");
    }
  }

  async function saveDraft(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setScreenState("saving");
    setFailureCode("");
    setMessage("");
    setWarnings([]);
    setDraftVerified(false);
    try {
      saveSurveySession({ ...session, currentStep: "submit" });
      await flushLocalSurveyStorage(session.ownerUid);
      setDraftVerified(true);
      const archived = await flushSurveyStateBackup(session.ownerUid);
      setPhysicalBackupPending(!archived);
      setMessage(archived
        ? `Draft saved locally and archived by the Offline Helper at ${formatDateTime(new Date().toISOString())}.`
        : "Draft saved in this browser. Permanent JSON backup is pending; start or update the Offline Helper, or download a survey file.");
      setScreenState("saved");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The draft could not be saved.");
      setScreenState("failed");
    } finally { inFlight.current = false; }
  }

  async function submitToDba(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setMessage("");
    setFailureCode("");
    setWarnings([]);
    setDraftVerified(false);
    setPhysicalBackupPending(false);
    setScreenState("submitting");
    setStage("package");

    try {
      const saved = saveSurveySession({ ...session, currentStep: "submit" });
      await flushLocalSurveyStorage(session.ownerUid);
      setDraftVerified(true);

      await delay(100);
      setStage("validate");
      await delay(100);
      setStage("queue");
      const result = await (release ? submitRelease : submitSurvey)({
        session: saved,
        submitter: {
          uid: profile.uid,
          email: profile.email,
          displayName: profile.displayName,
        },
      });
      setPhysicalBackupPending(result.physicalBackupPending ?? false);

      if (!result.ok) {
        setFailureCode(result.code);
        if (result.code === "offline" && !session.returnedSubmission) {
          setScreenState("offline");
          return;
        }
        setWarnings(result.warnings);
        const technical = result.cause instanceof Error ? result.cause.message : "";
        setMessage(result.code === "validation-failed" && result.errors.length
          ? validationMessage(result.errors)
          : `${result.message}${technical ? " Details: " + technical : ""}`);
        setScreenState("failed");
        return;
      }

      setSubmission(result.submission);
      setWarnings(result.warnings);
      setMessage(result.deliveryMessage);
      setScreenState(result.delivery === "confirmed" ? "success" : "offline");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The submission could not be added to the DBA queue.");
      setScreenState("failed");
    } finally { inFlight.current = false; }
  }

  const backupNotice = physicalBackupPending && (
    <p role="status" className="submitAuditNote">
      Permanent workspace backup or delivery-queue transfer is pending. Keep this browser’s data; start the updated Offline Helper before switching between online and offline apps, or download the survey file.
    </p>
  );
  const fileAction = (
    <>
      <button type="button" className="submitSecondaryButton" onClick={exportSurvey}>Save {label} Locally</button>
      {fileMessage && <p role="status" className="submitAuditNote">{fileMessage}</p>}
    </>
  );

  if (screenState === "submitting") {
    const progress =
      stage === "package"
        ? 34
        : stage === "validate"
          ? 68
          : 100;

    return (
      <main className="submitStep submitCenteredState">
        <section className="submitProgressCard">
          <div className="submitStateIcon uploading">⇧</div>
          <p className="submitKicker">Submit to DBA</p>
          <h2>Preparing {label.toLowerCase()} submission</h2>
          <p>
            Keep this page open while NAIADD validates the {label.toLowerCase()} and
            saves it locally and verifies delivery to Firestore when online.
          </p>

          <div
            className="submitProgressTrack"
            aria-label={`${progress}% complete`}
          >
            <span style={{ width: `${progress}%` }} />
          </div>

          <div className="submitStageList">
            <StageRow
              complete={stage !== "package"}
              active={stage === "package"}
              text="Building submission package"
            />
            <StageRow
              complete={stage === "queue"}
              active={stage === "validate"}
              text="Validating survey data"
            />
            <StageRow
              complete={false}
              active={stage === "queue"}
              text="Saving and verifying delivery"
            />
          </div>
        </section>
      </main>
    );
  }

  if (screenState === "success" && submission) {
    const queuedAt =
      submission.processing?.queuedAt ??
      submission.metadata.queuedAt ??
      submission.metadata.createdAt;

    return (
      <main className="submitStep submitCenteredState">
        <section className="submitResultCard success">
          <div className="submitStateIcon">✓</div>
          <p className="submitKicker">{session.returnedSubmission ? "Correction Complete" : "Submission Complete"}</p>
          <h2>{session.returnedSubmission ? "Corrected revision confirmed" : label + " delivery confirmed"}</h2>
          <p>
            The matching {label.toLowerCase()} has been read back from NAIADD&apos;s secure Firestore submission system. Its latest DBA status is shown below.
          </p>

          <div className="submitResultSummary">
            <ResultRow
              label="Submission ID"
              value={submission.metadata.submissionId}
              mono
            />
            <ResultRow
              label="Collection ID"
              value={submission.metadata.collectionId}
              mono
            />
            {session.returnedSubmission && <ResultRow label="Revision" value={String(submission.metadata.revision ?? 1)} />}
            <ResultRow label="Waterbody" value={waterbody} />
            <ResultRow label="Site" value={siteName} />
            <ResultRow label={release ? "Mussels Released" : "Specimens"} value={String(totalSpecimens)} />
            <ResultRow
              label="Species"
              value={String(speciesCount)}
            />
            <ResultRow
              label="Queue Status"
              value={
                submission.processing?.businessStatus ??
                "Queued"
              }
            />
            <ResultRow
              label="Queued"
              value={formatDateTime(queuedAt)}
            />
          </div>

          {warnings.length > 0 && (
            <div className="submitInlineMessage success">
              <span>!</span>
              Submitted with {warnings.length} validation{" "}
              {warnings.length === 1 ? "warning" : "warnings"}.
            </div>
          )}

          <div className="submitResultActions">
            <button
              type="button"
              className="submitPrimaryButton"
              onClick={() => onStartNewSurvey(true)}
            >
              + Start New {label}
            </button>

            <button
              type="button"
              className="submitSecondaryButton"
              onClick={onBack}
            >
              View {label} Review
            </button>
          </div>

          <p className="submitAuditNote">
            Firestore returned the matching {label.toLowerCase()} from the server. Starting a new survey removes the draft from the active list, not the permanent archives.
          </p>
          {backupNotice}
          {fileAction}
        </section>
      </main>
    );
  }

  if (screenState === "offline") {
    return (
      <main className="submitStep submitCenteredState">
        <section className="submitResultCard warning">
          <div className="submitStateIcon">⌁</div>
          <p className="submitKicker">Local Submission Queue</p>
          <h2>Saved for delivery — not yet received by the DBA</h2>
          <p>Your complete {label.toLowerCase()} is saved locally. NAIADD will retry automatically in an online session with your account. The draft is retained.</p>
          {message && <div className="submitInlineMessage">{message}</div>}
          <p className="submitAuditNote">Check Submission History for delivery progress. The queued {label.toLowerCase()} is a frozen copy; edits to the draft do not change that copy.</p>
          <div className="submitResultActions">
            <button type="button" className="submitPrimaryButton" onClick={() => onStartNewSurvey(false)}>+ Start New {label}</button>
            <button type="button" className="submitSecondaryButton" onClick={submitToDba}>Check / Retry Delivery</button>
            <button type="button" className="submitSecondaryButton" onClick={onBack}>Return to Review</button>
          </div>
          {backupNotice}
          {fileAction}
        </section>
      </main>
    );
  }

  if (screenState === "failed") {
    return (
      <main className="submitStep submitCenteredState">
        <dialog ref={failureDialog} className="submitFailureDialog" aria-labelledby="submissionFailureTitle">
          <h2 id="submissionFailureTitle">Delivery could not be completed</h2>
          <p>{draftVerified ? "Your survey draft remains saved locally." : "Local storage could not be verified. Download the survey file before leaving."}</p>
          {failureCode && <p><strong>Error code:</strong> {failureCode}</p>}
          {message && <p className="submitFailureDetail">{message}</p>}
          {physicalBackupPending && <p>The physical workspace backup or queue transfer is still pending.</p>}
          <button type="button" className="submitSecondaryButton" onClick={() => failureDialog.current?.close()}>Close Details</button>
        </dialog>
        <section className="submitResultCard danger">
          <div className="submitStateIcon">!</div>
          <p className="submitKicker">
            Submission Not Completed
          </p>
          <h2>{draftVerified ? "Your draft is saved" : "Local backup could not be verified"}</h2>
          <p>
            {draftVerified
              ? "The draft was verified in browser storage before the attempt. Correct any listed issues or retry."
              : "Keep this page open. Download a survey JSON file before leaving or retrying."}
          </p>

          {message && (
            <div className="submitInlineMessage danger">
              {message}
            </div>
          )}

          {warnings.length > 0 && (
            <div className="submitInlineMessage danger">
              {warnings
                .map((warning) => warning.message)
                .join(" ")}
            </div>
          )}

          <div className="submitResultActions">
            <button
              type="button"
              className="submitPrimaryButton"
              onClick={submitToDba}
            >
              Retry
            </button>

            <button
              type="button"
              className="submitSecondaryButton"
              onClick={onBack}
            >
              Return to Review
            </button>
          </div>
          {backupNotice}
          {fileAction}
        </section>
      </main>
    );
  }

  return (
    <main className="submitStep">
      <button
        type="button"
        className="submitBackButton"
        onClick={onBack}
      >
        ← Back to Review
      </button>

      <section className="submitHero">
        <div>
          <p className="submitKicker">Final Step</p>
          <h2>Save or submit this {label.toLowerCase()}</h2>
          <p>
            Everything has been reviewed. Choose whether to keep
            working later or submit the completed {label.toLowerCase()} to the DBA
            queue.
          </p>
        </div>

        <div className="submitReadyBadge">
          <span>✓</span>
          <div>
            <strong>Ready</strong>
            <small>Review complete</small>
          </div>
        </div>
      </section>

      <section className="submitSummaryCard">
        <div className="submitSummaryHeading">
          <div>
            <p className="submitKicker">Submission Summary</p>
            <h3>{waterbody}</h3>
            <span>{siteName}</span>
          </div>

          <span className="submitMethodBadge">
            {specimenTypeLabel(session.specimenFormType)}
          </span>
        </div>

        <div className="submitSummaryGrid">
          <SummaryItem
            label="Collection ID"
            value={collectionId}
            mono
          />
          <SummaryItem
            label={release ? "Release Method" : "Survey Type"}
            value={surveyType}
          />
          <SummaryItem
            label={release ? "Mussels Released" : "Specimens"}
            value={String(totalSpecimens)}
          />
          <SummaryItem
            label="Species"
            value={String(speciesCount)}
          />
          <SummaryItem
            label="Last Saved"
            value={formatDateTime(session.updatedAt)}
          />
        </div>
      </section>

      {(screenState === "saved" || message) && (
        <div className="submitInlineMessage success">
          <span>✓</span>
          {message}
        </div>
      )}

      <div className="submitChoiceGrid">
        <section className="submitChoiceCard draft">
          <div className="submitChoiceIcon">▣</div>
          <p className="submitKicker">Keep Working Later</p>
          <h3>Save Draft</h3>
          <p>
            Keep the entire {label.toLowerCase()} on this device and return to it
            without losing your place.
          </p>

          <ul>
            <li>Preserves all entered fields</li>
            <li>Available without internet</li>
            <li>Can be reopened from Drafts</li>
          </ul>

          <button
            type="button"
            className="submitSecondaryAction"
            disabled={screenState === "saving"}
            onClick={saveDraft}
          >
            {screenState === "saving"
              ? "Saving…"
              : "Save Draft"}
          </button>
        </section>

        <section className="submitChoiceCard">
          <div className="submitChoiceIcon">↓</div>
          <p className="submitKicker">Portable backup</p>
          <h3>Save {label} Locally</h3>
          <p>Download a single JSON file with the complete {label.toLowerCase()}. Import it from the Review step to resume.</p>
          <ul>
            <li>Includes location, survey information, and specimen rows</li>
            <li>Works without the Offline Helper</li>
          </ul>
          <button type="button" className="submitSecondaryAction" onClick={exportSurvey}>Save {label} Locally</button>
          {fileMessage && <p role="status">{fileMessage}</p>}
        </section>

        <section className="submitChoiceCard primary">
          <div className="submitChoiceIcon">⇧</div>
          <p className="submitKicker">Completed {label} · {label} Database</p>
          <h3>{session.returnedSubmission ? "Resubmit to DBA" : "Submit to DBA"}</h3>
          <p>
            {session.returnedSubmission ? "Save the corrected revision and send it to the same DBA record. An online session is required; if unavailable, your correction remains saved as a draft." : "Validate the finished survey, save a permanent submission copy, and send it to the DBA. If offline, delivery resumes in an online session."}
          </p>

          <ul>
            <li>Builds an immutable survey package</li>
            <li>Runs final validation</li>
            <li>{session.returnedSubmission ? "Preserves Submission ID and Collection ID; adds an audited revision" : "Creates an auditable submission record"}</li>
          </ul>

          <button
            type="button"
            className="submitPrimaryAction"
            disabled={screenState === "saving"}
            onClick={submitToDba}
          >
            {session.returnedSubmission ? "Resubmit " + label : "Submit " + label}
          </button>
        </section>
      </div>

      <section className="submitSafetyNote">
        <span>◆</span>
        <div>
          <strong>Your {label.toLowerCase()} is automatically saved</strong>
          <p>
            Saved workflow sections stay in browser storage. The updated Offline Helper also maintains permanent workspace archives. Download a survey file for an independent copy.
          </p>
        </div>
      </section>
    </main>
  );
}

function StageRow({
  complete,
  active,
  text,
}: {
  complete: boolean;
  active: boolean;
  text: string;
}) {
  return (
    <div
      className={
        active ? "active" : complete ? "complete" : ""
      }
    >
      <span>{complete ? "✓" : active ? "•" : "○"}</span>
      <strong>{text}</strong>
    </div>
  );
}

function SummaryItem({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="submitSummaryItem">
      <span>{label}</span>
      <strong className={mono ? "mono" : ""}>
        {value}
      </strong>
    </div>
  );
}

function ResultRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div>
      <span>{label}</span>
      <strong className={mono ? "mono" : ""}>
        {value}
      </strong>
    </div>
  );
}
