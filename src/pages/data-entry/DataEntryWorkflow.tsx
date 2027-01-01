import { useEffect, useMemo, useRef, useState } from "react";
import type { UserProfile } from "../../types/user";
import type {
  DataEntryStep,
  SurveySpecimenFormType,
  RecordKind,
  SurveySession,
} from "../../types/surveySession";
import LocationStep from "./LocationStep";
import type { LocationRecord } from "../../types/location";
import type { SurveyInfoRecord } from "../../types/survey";
import type { SpecimenRecord } from "../../types/surveySession";
import { ReleaseInformationStep, ReleaseBatchesStep, ReleaseReviewStep } from "./ReleaseWorkflowSteps";
import { recordKindOf, isReleaseDraft, validRecordKind, surveyForm, hasDraftContent, applySelectedLocation, validateReleaseDetails, validateReleaseDraft, validateReleaseBatch } from "../../services/releaseEntryModel";
import SurveyInfoStep from "./SurveyInfoStep";
import SpecimenTypeSelector from "./SpecimenTypeSelector";
import type { MusselObservationTable } from "./SpecimenStandardStep";
import StandardMusselProcessingStep from "./StandardMusselProcessingStep";
import QuadsStep from "./QuadsStep";
import MusselramaStep from "./MusselramaStep";
import ReviewStep from "./ReviewStep";
import SubmitStep from "./SubmitStep";
import {
  clearSurveySession,
  createSurveySession,
  deleteSurveyDraft,
  loadSurveySession,
  getSurveyDraft,
  flushLocalSurveyStorage,
  saveSurveySession,
  WORKFLOW_SESSION_EVENT,
  WORKFLOW_STEP_EVENT,
} from "../../services/surveySessionService";
import { parseSurveyFile } from "../../services/surveyFileService";
import { prepareDraftLocation } from "../../services/siteIndexModel";
import "../../styles/DataEntryWorkflow.css";

const steps: Array<{ id: DataEntryStep; label: string }> = [
  { id: "location", label: "Location" },
  { id: "survey", label: "Survey Information" },
  { id: "specimens", label: "Specimens" },
  { id: "review", label: "Review" },
  { id: "submit", label: "Submit" },
];

function loadNormalizedSession(ownerUid: string): SurveySession {
  const loaded = loadSurveySession(ownerUid);

  return {
    ...loaded,
    specimenFormType: loaded.specimenFormType ?? null,
    specimens: Array.isArray(loaded.specimens) ? loaded.specimens : [],
  };
}

export default function DataEntryWorkflow({
  profile,
}: {
  profile: UserProfile;
}) {
  const [session, setSession] = useState<SurveySession>(() =>
    loadNormalizedSession(profile.uid),
  );
  const activeSessionIdRef = useRef(session.id);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const alreadySavedRef = useRef<SurveySession | null>(null);
  const [step, setStep] = useState<DataEntryStep>(
    () => session.currentStep,
  );
  const [showSpecimenSelector, setShowSpecimenSelector] = useState(
    () => !session.specimenFormType,
  );
  const [pendingSpecimenType, setPendingSpecimenType] =
    useState<SurveySpecimenFormType | null>(
      () => surveyForm(session.specimenFormType),
    );

  const [importBusy, setImportBusy] = useState(false);
  const [importMessage, setImportMessage] = useState("");

  useEffect(() => {
    activeSessionIdRef.current = session.id;
    if (alreadySavedRef.current === session) {
      alreadySavedRef.current = null;
      return;
    }
    saveSurveySession(session);
  }, [session]);

  useEffect(() => {
    const handleActivatedSession = (event: Event): void => {
      const activated = (event as CustomEvent<SurveySession | undefined>)
        .detail;

      if (!activated || activated.ownerUid !== profile.uid) {
        return;
      }

      /*
       * saveSurveySession() broadcasts WORKFLOW_SESSION_EVENT after every
       * normal Data Entry save. DataEntryWorkflow is itself the source of
       * those saves, so re-loading the same session here creates a render /
       * save / event loop and can blank the application after advancing from
       * Location to Survey Information.
       *
       * Only react when a DIFFERENT saved draft has been activated from
       * outside this workflow (for example, Continue Editing on Drafts).
       */
      if (activated.id === activeSessionIdRef.current) {
        return;
      }

      const next = {
        ...activated,
        specimenFormType: activated.specimenFormType ?? null,
        specimens: Array.isArray(activated.specimens)
          ? activated.specimens
          : [],
      };

      activeSessionIdRef.current = next.id;
      setSession(next);
      setStep(next.currentStep);
      setPendingSpecimenType(surveyForm(next.specimenFormType));
      setShowSpecimenSelector(!next.specimenFormType);
    };

    window.addEventListener(
      WORKFLOW_SESSION_EVENT,
      handleActivatedSession,
    );

    return () => {
      window.removeEventListener(
        WORKFLOW_SESSION_EVENT,
        handleActivatedSession,
      );
    };
  }, [profile.uid]);

  function update(
    patch: Partial<SurveySession>,
    nextStep?: DataEntryStep,
  ): void {
    setSession((current) => ({
      ...current,
      ...patch,
      currentStep: nextStep ?? current.currentStep,
      specimenFormType:
        patch.specimenFormType !== undefined
          ? patch.specimenFormType
          : current.specimenFormType ?? null,
      specimens: Array.isArray(patch.specimens)
        ? patch.specimens
        : Array.isArray(current.specimens)
          ? current.specimens
          : [],
    }));

    if (nextStep) {
      setStep(nextStep);
    }
  }

  function openFreshSurvey(): void {
    const fresh = createSurveySession(profile.uid);

    setSession({
      ...fresh,
      specimenFormType: null,
      specimens: [],
    });
    setStep("location");
    setPendingSpecimenType(null);
    setShowSpecimenSelector(true);
  }

  useEffect(() => {
    const listener = (event: Event): void => {
      const requested = (event as CustomEvent<DataEntryStep>).detail;

      if (!steps.some((item) => item.id === requested)) {
        return;
      }

      setStep(requested);

      if (requested === "specimens") {
        setShowSpecimenSelector(!session.specimenFormType);
        setPendingSpecimenType(surveyForm(session.specimenFormType));
      }

      setSession((current) => ({
        ...current,
        currentStep: requested,
        specimens: Array.isArray(current.specimens)
          ? current.specimens
          : [],
      }));
    };

    window.addEventListener(WORKFLOW_STEP_EVENT, listener);

    return () => {
      window.removeEventListener(WORKFLOW_STEP_EVENT, listener);
    };
  }, [session.specimenFormType]);

  const release = isReleaseDraft(session);
  const workflowSteps = steps.map(item => release && item.id === "survey" ? {...item,label:"Release Information"} :
    release && item.id === "specimens" ? {...item,label:"Release Batches"} : item);
  const completion = useMemo(
    () => ({
      location: Boolean(session.location),
      survey: release ? validateReleaseDetails(session.survey).length === 0 : Boolean(session.survey),
      specimens: Boolean(
        session.specimenFormType && session.specimens.length > 0 &&
        (!release || session.specimens.every((batch,i)=>validateReleaseBatch(batch,i).length===0)),
      ),
      review: release ? validateReleaseDraft(session).length===0 : Boolean(
        session.location &&
          session.survey &&
          session.specimenFormType &&
          session.specimens.length > 0,
      ),
      submit: false,
    }),
    [session, release],
  );

  async function importSurveyFile(file: File): Promise<void> {
    setImportBusy(true);
    setImportMessage("");
    try {
      const imported = parseSurveyFile(JSON.parse(await file.text()), profile.uid);
      const previous = getSurveyDraft(profile.uid, imported.id) ?? (imported.id === session.id ? session : null);
      if (previous && recordKindOf(previous) !== recordKindOf(imported))
        throw new Error("The imported record has the same draft ID but a different database type. Neither draft was overwritten.");
      if (previous &&
          !window.confirm("A record with this ID already exists. Replace its contents with the imported file? Existing archived versions will be retained.")) return;
      if (imported.id !== session.id && !window.confirm("Open this imported record? The current draft will remain in Drafts.")) return;
      await flushLocalSurveyStorage(profile.uid);
      activeSessionIdRef.current = imported.id;
      let saved: SurveySession;
      try {
        saved = saveSurveySession(imported);
        await flushLocalSurveyStorage(profile.uid);
      } catch (error) {
        activeSessionIdRef.current = session.id;
        throw error;
      }
      setSession(saved);
      setStep("review");
      setPendingSpecimenType(surveyForm(saved.specimenFormType));
      setShowSpecimenSelector(!saved.specimenFormType);
      setImportMessage("NAIADD record imported and saved on this device. Review its contents before continuing.");
    } catch (error) {
      setImportMessage(error instanceof Error ? error.message : "Unable to import this survey file.");
    } finally { setImportBusy(false); }
  }

  function newSurvey(): void {
    const confirmed = window.confirm(
      "Start a new record? Your current draft will remain available on the Drafts page.",
    );

    if (!confirmed) {
      return;
    }

    clearSurveySession(profile.uid);
    openFreshSurvey();
  }

  function goToStep(nextStep: DataEntryStep): void {
    if (nextStep === "specimens") {
      setPendingSpecimenType(surveyForm(session.specimenFormType));
      setShowSpecimenSelector(!session.specimenFormType);
    }

    update({}, nextStep);
  }

  function continueFromSpecimenSelector(): void {
    if (!pendingSpecimenType) {
      return;
    }

    const changingType =
      Boolean(session.specimenFormType) &&
      session.specimenFormType !== pendingSpecimenType;

    if (changingType && session.specimens.length > 0) {
      const confirmed = window.confirm(
        "Changing specimen entry methods will clear the specimen rows already entered for this survey. Continue?",
      );

      if (!confirmed) {
        return;
      }
    }

    update({
      specimenFormType: pendingSpecimenType,
      specimens: changingType ? [] : session.specimens,
    });
    setShowSpecimenSelector(false);
  }

  function returnToSpecimenSelector(): void {
    setPendingSpecimenType(surveyForm(session.specimenFormType));
    setShowSpecimenSelector(true);
  }

  async function checkpointSpecimens(rows: MusselObservationTable[]): Promise<void> {
    const current = sessionRef.current;
    if (current.id !== session.id || current.currentStep !== "specimens") {
      throw new Error("The active survey or workflow step changed. Return to the specimen grid before saving.");
    }
    // Write the complete committed pass/grid before navigation. Skip the
    // normal state-effect save for this exact object to avoid double archives.
    const saved = saveSurveySession({ ...current, specimens: rows });
    alreadySavedRef.current = saved;
    sessionRef.current = saved;
    setSession(saved);
    await flushLocalSurveyStorage(profile.uid);
  }

  async function saveSpecimens(rows: MusselObservationTable[]): Promise<void> {
    await checkpointSpecimens(rows);
    if (sessionRef.current.id === session.id && sessionRef.current.currentStep === "specimens") {
      update({}, "review");
    }
  }

  function handleSubmittedSurvey(confirmed: boolean): void {
    if (confirmed) deleteSurveyDraft(profile.uid, session.id);
    clearSurveySession(profile.uid);
    openFreshSurvey();
  }

  async function locationSaved(location: LocationRecord, kind: RecordKind): Promise<void> {
    const current = sessionRef.current;
    const next = applySelectedLocation(current, () => createSurveySession(profile.uid), kind, prepareDraftLocation(location));
    if (next.id !== current.id) saveSurveySession(current);
    activeSessionIdRef.current = next.id;
    const saved = saveSurveySession(next);
    alreadySavedRef.current = saved;
    sessionRef.current = saved;
    setSession(saved);
    setPendingSpecimenType(surveyForm(saved.specimenFormType));
    setShowSpecimenSelector(!saved.specimenFormType);
    // Wait for the IndexedDB transaction and its physical-backup outbox
    // entry. The Offline Helper writes its permanent JSON copy independently
    // (and retries when available); an internet connection is not required.
    await flushLocalSurveyStorage(profile.uid);
    if (sessionRef.current.id === saved.id && sessionRef.current.currentStep === "survey") {
      setStep("survey");
    }
  }

  // Release inputs are committed to the active durable draft on change so
  // sidebar navigation, page reload and offline transitions retain all fields.
  function saveReleaseChange(patch: { survey?: SurveyInfoRecord; specimens?: SpecimenRecord[] }, nextStep?: DataEntryStep) {
    const current = sessionRef.current;
    if (!isReleaseDraft(current) || current.id !== session.id || !validRecordKind(current)) return;
    const saved = saveSurveySession({ ...current, ...patch, currentStep: nextStep ?? current.currentStep });
    alreadySavedRef.current = saved;
    sessionRef.current = saved;
    setSession(saved);
    if (nextStep) setStep(nextStep);
  }

  const specimenProps = {
    siteID: session.location?.SiteID,
    draftMusselRows: session.specimens as MusselObservationTable[],
    onBack: returnToSpecimenSelector,
    onContinueToSaveDraft: saveSpecimens,
    onSpecimensChanged: checkpointSpecimens,
  };

  return (
    <div className="data-entry-workflow">
      <header className="workflow-header">
        <div>
          <p>Data Entry{release ? " · Release Data" : session.location ? " · Survey Data" : ""}</p>
          <h1>{workflowSteps.find((item) => item.id === step)?.label}</h1>
          <span>Completed workflow sections saved on this device</span>
        </div>

        <button type="button" onClick={newSurvey}>
          Start New Record
        </button>
      </header>
      {session.returnedSubmission && (
        <section className="workflow-returned-note" aria-label="DBA correction instructions">
          <strong>Returned for Edits · Revision {session.returnedSubmission.revision}</strong>
          <p>{session.returnedSubmission.reason || "Please contact the DBA for correction instructions."}</p>
          <span>Returned by {session.returnedSubmission.returnedBy} · Collection ID {session.collectionId} · Resubmit online to the original record.</span>
        </section>
      )}

      {!validRecordKind(session) && <section className="workflow-returned-note" role="alert">
        <strong>Invalid data-entry type</strong><p>Export the draft or restore its original file. It cannot be submitted to the Survey Database.</p>
      </section>}
      <div className="workflow-step-strip">
        {workflowSteps.map((item) => (
          <button
            key={item.id}
            type="button"
            className={step === item.id ? "active" : ""}
            onClick={() => goToStep(item.id)}
          >
            <span>{completion[item.id] ? "✓" : "○"}</span>
            {item.label}
          </button>
        ))}
      </div>

      {step === "location" && (
        <LocationStep
          profile={profile}
          savedLocation={session.location}
          recordKind={recordKindOf(session)}
          hasWork={hasDraftContent(session)}
          correctionLocked={!!session.returnedSubmission}
          onLocationSaved={locationSaved}
        />
      )}

      {step === "survey" && !release && session.location && (
        <SurveyInfoStep
          location={session.location}
          initialSurvey={session.survey}
          onBack={() => goToStep("location")}
          onSurveySaved={(survey) => {
            update({ survey }, "specimens");
            setPendingSpecimenType(
              surveyForm(session.specimenFormType),
            );
            setShowSpecimenSelector(!session.specimenFormType);
          }}
        />
      )}

      {step === "survey" && release && session.location && validRecordKind(session) && (
        <ReleaseInformationStep session={session}
          onChange={(survey)=>saveReleaseChange({survey})}
          onBack={()=>goToStep("location")}
          onContinue={()=>saveReleaseChange({},"specimens")} />
      )}

      {step === "survey" && !session.location && (
        <Placeholder
          title="Location required"
          text="Complete the Location step before entering survey information."
          action={() => goToStep("location")}
        />
      )}

      {step === "specimens" &&
        !release &&
        session.location &&
        session.survey &&
        showSpecimenSelector && (
          <SpecimenTypeSelector
            selectedType={pendingSpecimenType}
            onSelect={setPendingSpecimenType}
            onContinue={continueFromSpecimenSelector}
            onBack={() => goToStep("survey")}
          />
        )}

      {step === "specimens" &&
        !release &&
        session.location &&
        session.survey &&
        !showSpecimenSelector &&
        session.specimenFormType === "standard_mussel" && (
          <StandardMusselProcessingStep key={session.id} {...specimenProps} />
        )}

      {step === "specimens" &&
        !release &&
        session.location &&
        session.survey &&
        !showSpecimenSelector &&
        session.specimenFormType === "quads" && (
          <QuadsStep key={session.id} {...specimenProps} />
        )}

      {step === "specimens" &&
        !release &&
        session.location &&
        session.survey &&
        !showSpecimenSelector &&
        session.specimenFormType === "musselrama" && (
          <MusselramaStep key={session.id} {...specimenProps} />
        )}

      {step === "specimens" && release && session.location && session.survey && validRecordKind(session) && (
        <ReleaseBatchesStep key={session.id} session={session}
          onChange={(specimens)=>saveReleaseChange({specimens})}
          onBack={()=>goToStep("survey")}
          onContinue={()=>saveReleaseChange({},"review")} />
      )}

      {step === "specimens" &&
        (!session.location || !session.survey) && (
          <Placeholder
            title="Survey information required"
            text="Complete Location and Survey Information before entering specimens."
            action={() =>
              goToStep(
                session.location ? "survey" : "location",
              )
            }
          />
        )}

      {step === "review" && !release && (
        <ReviewStep
          key={`${session.id}:${session.updatedAt}`}
          session={session}
          onEditLocation={() => goToStep("location")}
          onEditSurvey={() => goToStep("survey")}
          onEditSpecimens={() => goToStep("specimens")}
          onContinue={() => goToStep("submit")}
        />
      )}

      {step === "review" && release && (
        <ReleaseReviewStep session={session}
          onEditLocation={()=>goToStep("location")} onEditInfo={()=>goToStep("survey")}
          onEditBatches={()=>goToStep("specimens")} onContinue={()=>goToStep("submit")} />
      )}

      {step === "review" && (
        <section className="workflow-import">
          <h2>Import Survey or Release File</h2>
          <p>Restore a NAIADD survey or release JSON downloaded from Submit or the permanent Drafts archive.</p>
          <label className="workflow-import-button">
            Choose NAIADD File
            <input type="file" accept=".json,application/json" disabled={importBusy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void importSurveyFile(file);
              }} />
          </label>
          <p role="status">{importBusy ? "Importing survey…" : importMessage}</p>
        </section>
      )}

      {step === "submit" && (
        <SubmitStep
          profile={profile}
          session={session}
          onBack={() => goToStep("review")}
          onStartNewSurvey={handleSubmittedSurvey}
        />
      )}
    </div>
  );
}

function Placeholder({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  action?: () => void;
}) {
  return (
    <section className="workflow-placeholder">
      <span>◇</span>
      <h2>{title}</h2>
      <p>{text}</p>

      {action && (
        <button type="button" onClick={action}>
          Continue
        </button>
      )}
    </section>
  );
}
