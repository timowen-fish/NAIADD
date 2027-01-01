import type {
  DataEntryStep,
  SurveySession,
} from "../types/surveySession";
import { collection, getDocsFromServer } from "firebase/firestore";
import { auth, db } from "../firebase";
import type { SurveySubmission } from "../types/submission";
import { isReleaseDraft, releaseTotal, releaseSpeciesCount, validateReleaseDetails, validateReleaseBatch, validateReleaseDraft } from "./releaseEntryModel";
import { assertReturnedLink, createReturnedDraft } from "./returnedSubmissionModel";
import {
  commitBrowserSurveyState,
  commitSubmissionAttempt,
  flushHelperArchives,
  readBrowserSurveyState,
  readHelperSurveyState,
  type LocalSurveyState,
} from "./surveyDurability";
import {
  emptySurveyState, isOwnedSession, mergeSurveyStates,
  nextSurveyTimestamp, normalizeDeletionMarkers,
} from "./surveyStateMerge";

const ACTIVE_SESSION_PREFIX = "naiadd.surveySession";
const DRAFTS_PREFIX = "naiadd.surveyDrafts";

export const WORKFLOW_STEP_EVENT = "naiadd-workflow-step";
export const WORKFLOW_SESSION_EVENT = "naiadd-workflow-session";
export const SURVEY_STORAGE_FAILED_EVENT = "naiadd-survey-storage-failed";

type AnyRecord = Record<string, unknown>;

const USER_DRAFTS_COLLECTION = "drafts";
const USER_DELETED_DRAFTS_COLLECTION = "deletedDrafts";

export type SurveyDraftStatus =
  | "not-started"
  | "in-progress"
  | "ready-to-submit";

export type SurveyDraftMetadata = {
  id: string;
  collectionId: string;
  ownerUid: string;
  waterbody: string;
  siteName: string;
  surveyDate: string;
  specimenFormType: SurveySession["specimenFormType"];
  specimenCount: number;
  speciesCount: number;
  progressPercent: number;
  completedSteps: number;
  totalSteps: number;
  currentStep: DataEntryStep;
  status: SurveyDraftStatus;
  createdAt: string;
  updatedAt: string;
  searchableText: string;
};

export type SurveyDraftRecord = {
  session: SurveySession;
  metadata: SurveyDraftMetadata;
};


// Hydrate before the authenticated UI mounts. The localStorage keys are
// migration inputs only and are intentionally left intact for rollback.
const states = new Map<string, LocalSurveyState>();
const writes = new Map<string, Promise<void>>();
const failures = new Map<string, unknown>();
const pendingCounts = new Map<string, number>();
const initialization = new Map<string, Promise<void>>();

function stateFor(uid: string): LocalSurveyState {
  const state = states.get(uid);
  if (!state) throw new Error("Survey storage is not initialized. Reload NAIADD before editing.");
  return state;
}

function normalizeState(raw: Partial<LocalSurveyState> | null | undefined, uid: string): LocalSurveyState {
  const drafts = Array.isArray(raw?.drafts)
    ? raw.drafts.filter((item) => isSurveySession(item, uid)).map(normalizeSession) : [];
  const activeSession = isSurveySession(raw?.activeSession, uid) ? normalizeSession(raw.activeSession) : null;
  return mergeSurveyStates(uid, emptySurveyState(), {
    drafts, activeSession,
    deletedDrafts: normalizeDeletionMarkers(raw?.deletedDrafts),
    activeUpdatedAt: typeof raw?.activeUpdatedAt === "string"
      ? raw.activeUpdatedAt : activeSession?.updatedAt ?? "",
  });
}

function legacyState(uid: string): LocalSurveyState {
  // Do not silently treat invalid legacy storage as a new empty survey.
  const read = (key: string): unknown => {
    const raw = localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  };
  const drafts = read(draftsKey(uid));
  const activeSession = read(activeSessionKey(uid));
  if (drafts !== null && !Array.isArray(drafts)) throw new Error("Legacy draft storage is invalid.");
  if (activeSession !== null && !isSurveySession(activeSession, uid)) throw new Error("Legacy active survey storage is invalid.");
  return normalizeState({
    drafts: (drafts ?? []) as SurveySession[],
    activeSession: activeSession as SurveySession | null,
  }, uid);
}

function readActiveSession(uid: string): SurveySession | null {
  return stateFor(uid).activeSession;
}

function reportStorageFailure(uid: string, error: unknown): void {
  failures.set(uid, error);
  console.error("NAIADD survey storage failed.", error);
  window.dispatchEvent(new Event(SURVEY_STORAGE_FAILED_EVENT));
}

function queueStateBackup(uid: string): Promise<void> {
  // A snapshot is captured at the save, not at completion of an older request.
  let state: LocalSurveyState;
  try { state = structuredClone(stateFor(uid)); }
  catch (error) { reportStorageFailure(uid, error); return Promise.resolve(); }
  const previous = writes.get(uid) ?? Promise.resolve();
  pendingCounts.set(uid, (pendingCounts.get(uid) ?? 0) + 1);
  const next = previous.then(async () => {
    const committed = await commitBrowserSurveyState(uid, state);
    states.set(uid, mergeSurveyStates(uid, stateFor(uid), committed));
  })
    .catch((error) => reportStorageFailure(uid, error))
    .finally(() => { pendingCounts.set(uid, Math.max(0, (pendingCounts.get(uid) ?? 1) - 1)); });
  writes.set(uid, next);
  void next.then(() => flushHelperArchives(uid)).catch((error) => {
    console.warn("Unable to flush physical survey backup.", error);
  });
  return next;
}

export function initializeSurveyStorage(uid: string): Promise<void> {
  const previous = initialization.get(uid);
  if (previous) return previous;
  const task: Promise<void> = (async () => {
    await writes.get(uid);
    const stored = await readBrowserSurveyState(uid);
    const local = stored === undefined ? legacyState(uid) : normalizeState(stored, uid);
    const external = await readHelperSurveyState(uid);
    const merged = external ? mergeSurveyStates(uid, local, normalizeState(external, uid)) : local;
    // Persist the migration/restore before opening the UI.
    const committed = await commitBrowserSurveyState(uid, merged);
    states.set(uid, committed);
    failures.delete(uid);
    // Browsers may still deny this, so the physical archive remains essential.
    void navigator.storage?.persist?.().catch(() => false);
    void flushHelperArchives(uid).catch((error) => console.warn("Physical survey backup pending.", error));
  })().catch((error) => {
    reportStorageFailure(uid, error);
    throw Object.assign(new Error("Unable to initialize durable survey storage."), {
      code: "naiadd/survey-storage", cause: error,
    });
  })
    .finally(() => { if (initialization.get(uid) === task) initialization.delete(uid); });
  initialization.set(uid, task);
  return task;
}

export function hasUnsavedSurveyStorage(uid: string): boolean {
  return (pendingCounts.get(uid) ?? 0) > 0 || failures.has(uid);
}

export async function flushLocalSurveyStorage(uid: string): Promise<void> {
  await writes.get(uid);
  if (failures.has(uid)) {
    throw new Error("Survey storage failed. Keep this survey open and use Save Survey Locally to export a JSON copy.");
  }
}

export async function flushSurveyStateBackup(uid: string): Promise<boolean> {
  await flushLocalSurveyStorage(uid);
  return flushHelperArchives(uid);
}

export async function archiveSubmissionLocally(submission: SurveySubmission): Promise<boolean> {
  // Commit the immutable attempt and pending helper backup before any online write.
  await commitSubmissionAttempt(submission);
  return flushHelperArchives(submission.metadata.ownerUid);
}

function backupSurveyStateExternally(uid: string): void {
  void queueStateBackup(uid);
}

function activeSessionKey(uid: string): string {
  return `${ACTIVE_SESSION_PREFIX}.${uid}`;
}

function draftsKey(uid: string): string {
  return `${DRAFTS_PREFIX}.${uid}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function timestampCode(date: Date): string {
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

function submitterCode(uid: string): string {
  return (
    uid
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase()
      .slice(0, 8) || "USER"
  );
}

function randomCode(length = 4): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const values = new Uint32Array(length);
  crypto.getRandomValues(values);

  return Array.from(
    values,
    (value) => alphabet[value % alphabet.length],
  ).join("");
}

function createCollectionId(uid: string): string {
  return `COLL_${submitterCode(uid)}_${timestampCode(
    new Date(),
  )}_${randomCode()}`;
}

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

function textValue(
  record: AnyRecord,
  keys: readonly string[],
  fallback = "",
): string {
  const value = firstValue(record, keys);

  if (value === null) {
    return fallback;
  }

  if (Array.isArray(value)) {
    const joined = value.map(String).filter(Boolean).join(", ");
    return joined || fallback;
  }

  return String(value).trim() || fallback;
}

function numericValue(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeStep(value: unknown): DataEntryStep {
  if (
    value === "location" ||
    value === "survey" ||
    value === "specimens" ||
    value === "review" ||
    value === "submit"
  ) {
    return value;
  }

  return "location";
}

function isSurveySession(value: unknown, ownerUid: string): value is SurveySession {
  return isOwnedSession(value, ownerUid);
}

function normalizeSession(
  session: SurveySession,
): SurveySession {
  const now = new Date().toISOString();

  return {
    ...session,
    collectionId:
      session.collectionId || createCollectionId(session.ownerUid),
    currentStep: normalizeStep(session.currentStep),
    location: session.location ?? null,
    survey: session.survey ?? null,
    specimenFormType: session.specimenFormType ?? null,
    specimens: Array.isArray(session.specimens)
      ? session.specimens
      : [],
    createdAt: typeof session.createdAt === "string" && Number.isFinite(Date.parse(session.createdAt)) ? session.createdAt : now,
    updatedAt: typeof session.updatedAt === "string" && Number.isFinite(Date.parse(session.updatedAt)) ? session.updatedAt : now,
    version: 1,
  };
}

function readDrafts(uid: string): SurveySession[] {
  return [...stateFor(uid).drafts];
}

function writeDrafts(uid: string, sessions: SurveySession[]): SurveySession[] {
  const state = stateFor(uid);
  const merged = mergeSurveyStates(uid, emptySurveyState(), {
    drafts: sessions.filter((item) => isSurveySession(item, uid)).map(normalizeSession),
    activeSession: null,
    activeUpdatedAt: "",
    deletedDrafts: state.deletedDrafts,
  }).drafts;
  states.set(uid, { ...state, drafts: merged });
  return merged;
}

function upsertDraft(session: SurveySession): SurveySession[] {
  const drafts = readDrafts(session.ownerUid);
  const existingIndex = drafts.findIndex(
    (draft) => draft.id === session.id,
  );

  if (existingIndex >= 0) {
    drafts[existingIndex] = session;
  } else {
    drafts.push(session);
  }

  return writeDrafts(session.ownerUid, drafts);
}

function writeActiveSession(session: SurveySession): void {
  const state = stateFor(session.ownerUid);
  states.set(session.ownerUid, {
    ...state,
    activeSession: session,
    activeUpdatedAt: nextSurveyTimestamp(state.activeUpdatedAt),
  });
}

function dispatchSessionEvent(
  session?: SurveySession,
): void {
  window.dispatchEvent(
    new CustomEvent(WORKFLOW_SESSION_EVENT, {
      detail: session,
    }),
  );
}

function countSpecimens(session: SurveySession): number {
  if (isReleaseDraft(session)) return releaseTotal(session.specimens);
  return session.specimens.reduce((total, specimen) => {
    const row = asRecord(specimen);
    const speciesName = textValue(
      row,
      ["ScientificName", "scientificName", "Species", "species"],
      "",
    );

    if (
      !speciesName ||
      speciesName === "NoSpecimen" ||
      speciesName === "No Specimen"
    ) {
      return total;
    }

    return (
      total +
      (numericValue(
        firstValue(row, ["Quantity", "quantity"]),
      ) ?? 1)
    );
  }, 0);
}

function countSpecies(session: SurveySession): number {
  if (isReleaseDraft(session)) return releaseSpeciesCount(session.specimens);
  const species = new Set<string>();

  for (const specimen of session.specimens) {
    const row = asRecord(specimen);
    const speciesName = textValue(
      row,
      ["ScientificName", "scientificName", "Species", "species"],
      "",
    );

    if (
      speciesName &&
      speciesName !== "NoSpecimen" &&
      speciesName !== "No Specimen"
    ) {
      species.add(speciesName.toLowerCase());
    }
  }

  return species.size;
}

function completedStepCount(session: SurveySession): number {
  if (isReleaseDraft(session)) {
    return Number(!!session.location) + Number(validateReleaseDetails(session.survey).length===0) +
      Number(session.specimens.length > 0 && session.specimens.every((row,i)=>validateReleaseBatch(row,i).length===0)) +
      Number(validateReleaseDraft(session).length===0);
  }
  let completed = 0;

  if (session.location) {
    completed += 1;
  }

  if (session.survey) {
    completed += 1;
  }

  if (
    session.specimenFormType &&
    session.specimens.length > 0
  ) {
    completed += 1;
  }

  if (
    session.location &&
    session.survey &&
    session.specimenFormType &&
    session.specimens.length > 0
  ) {
    completed += 1;
  }

  return completed;
}

export function getSurveyDraftMetadata(
  session: SurveySession,
): SurveyDraftMetadata {
  const normalized = normalizeSession(session);
  const location = asRecord(normalized.location);
  const survey = asRecord(normalized.survey);

  const waterbody = textValue(
    location,
    ["Waterbody", "waterbody"],
    "Unnamed Waterbody",
  );

  const siteName = textValue(
    location,
    ["SiteName", "siteName"],
    "Unnamed Site",
  );

  const surveyDate = textValue(
    survey,
    [
      "Release Date",
      "Survey_Date",
      "SurveyDate",
      "surveyDate",
      "Date",
      "date",
    ],
    "",
  );

  const specimenCount = countSpecimens(normalized);
  const speciesCount = countSpecies(normalized);
  const completedSteps = completedStepCount(normalized);
  const totalSteps = 4;
  const progressPercent = Math.round(
    (completedSteps / totalSteps) * 100,
  );

  const status: SurveyDraftStatus =
    completedSteps === 0
      ? "not-started"
      : completedSteps === totalSteps
        ? "ready-to-submit"
        : "in-progress";

  const searchableText = [
    normalized.id,
    normalized.collectionId,
    waterbody,
    siteName,
    surveyDate,
    normalized.specimenFormType ?? "",
    isReleaseDraft(normalized) ? "Release Data" : "Survey Data",
    ...normalized.specimens.map((specimen) =>
      textValue(
        asRecord(specimen),
        ["Scientific Name", "ScientificName", "scientificName", "Species", "species"],
        "",
      ),
    ),
  ]
    .join(" ")
    .toLowerCase();

  return {
    id: normalized.id,
    collectionId: normalized.collectionId,
    ownerUid: normalized.ownerUid,
    waterbody,
    siteName,
    surveyDate,
    specimenFormType: normalized.specimenFormType,
    specimenCount,
    speciesCount,
    progressPercent,
    completedSteps,
    totalSteps,
    currentStep: normalized.currentStep,
    status,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    searchableText,
  };
}

export function createSurveySession(
  uid: string,
): SurveySession {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    collectionId: createCollectionId(uid),
    ownerUid: uid,
    currentStep: "location",
    location: null,
    survey: null,
    specimenFormType: null,
    specimens: [],
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
}

/**
 * Returns every locally saved survey belonging to the user.
 *
 * The legacy single active session is automatically migrated into the draft
 * collection the first time this function is called.
 */
export function listSurveyDrafts(uid: string): SurveySession[] {
  const state = stateFor(uid);
  return mergeSurveyStates(uid, emptySurveyState(), state).drafts;
}

/**
 * Returns drafts with derived display and search metadata.
 *
 * This is optional and does not change the existing listSurveyDrafts API.
 */
export function listSurveyDraftRecords(
  uid: string,
): SurveyDraftRecord[] {
  return listSurveyDrafts(uid).map((session) => ({
    session,
    metadata: getSurveyDraftMetadata(session),
  }));
}

/**
 * Loads the current Data Entry survey.
 *
 * Existing callers continue to use this function exactly as before. The
 * active survey is also retained in the multiple-draft collection.
 */
export function loadSurveySession(uid: string): SurveySession {
  return readActiveSession(uid) ?? createSurveySession(uid);
}

/**
 * Saves the active survey and adds or updates it in the user's draft list.
 */
export function saveSurveySession(
  session: SurveySession,
): SurveySession {
  const next = normalizeSession({
    ...session,
    collectionId:
      session.collectionId ||
      createCollectionId(session.ownerUid),
    updatedAt: nextSurveyTimestamp([
      stateFor(session.ownerUid).deletedDrafts[session.id],
      getSurveyDraft(session.ownerUid, session.id)?.updatedAt,
    ].filter(Boolean).sort().at(-1)),
  });

  writeActiveSession(next);
  upsertDraft(next);
  backupSurveyStateExternally(next.ownerUid);
  dispatchSessionEvent(next);

  return next;
}

/**
 * Creates a new locally saved draft without changing the active Data Entry
 * survey until activateSurveyDraft is called.
 */
export function createSurveyDraft(
  uid: string,
): SurveySession {
  const session = createSurveySession(uid);

  upsertDraft(session);
  backupSurveyStateExternally(session.ownerUid);
  dispatchSessionEvent(session);

  return session;
}

/**
 * Makes an existing saved draft the active Data Entry survey.
 */
export function activateSurveyDraft(
  uid: string,
  sessionId: string,
): SurveySession {
  const session = readDrafts(uid).find(
    (draft) => draft.id === sessionId,
  );

  if (!session) {
    throw new Error("Survey draft not found.");
  }

  const next = normalizeSession({
    ...session,
    updatedAt: nextSurveyTimestamp([
      stateFor(session.ownerUid).deletedDrafts[session.id],
      getSurveyDraft(session.ownerUid, session.id)?.updatedAt,
    ].filter(Boolean).sort().at(-1)),
  });

  writeActiveSession(next);
  upsertDraft(next);
  backupSurveyStateExternally(next.ownerUid);
  dispatchSessionEvent(next);

  return next;
}

/**
 * Makes an existing draft active and waits until its complete state has
 * reached the durable offline helper before navigation occurs.
 */
export async function activateSurveyDraftDurably(
  uid: string,
  sessionId: string,
): Promise<SurveySession> {
  const session = activateSurveyDraft(uid, sessionId);
  await flushSurveyStateBackup(uid);
  return session;
}

/** Resume a revision-specific correction without overwriting an existing local edit. */
export async function activateReturnedSubmissionForEditing(uid: string, submission: SurveySubmission): Promise<SurveySession> {
  await flushLocalSurveyStorage(uid);
  const draft = createReturnedDraft(submission, uid);
  const existing = getSurveyDraft(uid, draft.id);
  if (existing) {
    const link = assertReturnedLink(existing);
    if (!link || link.returnedAt !== draft.returnedSubmission?.returnedAt || existing.collectionId !== draft.collectionId)
      throw new Error("The saved correction does not match this return. Preserve it and contact the DBA.");
    const resumed = activateSurveyDraft(uid, existing.id);
    await flushSurveyStateBackup(uid);
    return resumed;
  }
  const saved = saveSurveySession(draft);
  await flushSurveyStateBackup(uid);
  return saved;
}

/**
 * Creates a new editable copy of an existing draft.
 *
 * The copy receives a new session ID and Collection ID so it can eventually
 * be submitted independently.
 */
export function duplicateSurveyDraft(
  uid: string,
  sessionId: string,
): SurveySession {
  const source = readDrafts(uid).find(
    (draft) => draft.id === sessionId,
  );

  if (!source) {
    throw new Error("Survey draft not found.");
  }

  if (assertReturnedLink(source)) throw new Error("Returned survey corrections cannot be duplicated as new submissions.");

  const now = new Date().toISOString();

  const duplicate: SurveySession = normalizeSession({
    ...source,
    id: crypto.randomUUID(),
    collectionId: createCollectionId(uid),
    ownerUid: uid,
    currentStep:
      source.currentStep === "submit"
        ? "review"
        : source.currentStep,
    createdAt: now,
    updatedAt: now,
    version: 1,
  });

  upsertDraft(duplicate);
  backupSurveyStateExternally(duplicate.ownerUid);
  dispatchSessionEvent(duplicate);

  return duplicate;
}

/**
 * Deletes a locally saved draft.
 *
 * When the deleted draft is currently active, the active-session pointer is
 * cleared. The next Data Entry visit will begin with a new unsaved survey.
 */
export function deleteSurveyDraft(uid: string, sessionId: string): void {
  const state = stateFor(uid);
  const deletedAt = nextSurveyTimestamp([
    state.deletedDrafts[sessionId],
    state.drafts.find((draft) => draft.id === sessionId)?.updatedAt,
    state.activeUpdatedAt,
  ].filter(Boolean).sort().at(-1));
  const clearActive = state.activeSession?.id === sessionId;
  states.set(uid, {
    ...state,
    drafts: state.drafts.filter((draft) => draft.id !== sessionId),
    deletedDrafts: { ...state.deletedDrafts, [sessionId]: deletedAt },
    activeSession: clearActive ? null : state.activeSession,
    activeUpdatedAt: clearActive ? deletedAt : state.activeUpdatedAt,
  });
  backupSurveyStateExternally(uid);
  dispatchSessionEvent();
}

export async function syncSurveyDrafts(uid: string): Promise<SurveySession[]> {
  // Legacy Firebase drafts are read-only migration inputs. Never upload an
  // autosave or rewrite the entire collection on startup.
  if (!navigator.onLine || auth.currentUser?.uid !== uid) return listSurveyDrafts(uid);
  try {
    const [cloudSnapshot, deletedSnapshot] = await Promise.all([
      getDocsFromServer(collection(db, "users", uid, USER_DRAFTS_COLLECTION)),
      getDocsFromServer(collection(db, "users", uid, USER_DELETED_DRAFTS_COLLECTION)),
    ]);
    const deletedDrafts: Record<string, string> = Object.create(null);
    for (const item of deletedSnapshot.docs) {
      const deletedAt = item.data().deletedAt;
      if (typeof deletedAt === "string") deletedDrafts[item.id] = deletedAt;
    }
    const cloud = normalizeState({
      drafts: cloudSnapshot.docs.map((item) => item.data().session)
        .filter((item): item is SurveySession => isSurveySession(item, uid)),
      deletedDrafts,
    }, uid);
    const local = stateFor(uid);
    const result = mergeSurveyStates(uid, local, cloud);
    states.set(uid, result);
    backupSurveyStateExternally(uid);
    dispatchSessionEvent();
    return result.drafts;
  } catch (error) {
    console.warn("Unable to read legacy cloud survey drafts.", error);
    return listSurveyDrafts(uid);
  }
}

/**
 * Returns one saved draft by its session ID.
 */
export function getSurveyDraft(
  uid: string,
  sessionId: string,
): SurveySession | null {
  return (
    readDrafts(uid).find((draft) => draft.id === sessionId) ??
    null
  );
}

/**
 * Returns the derived metadata for one saved draft.
 */
export function getSurveyDraftRecord(
  uid: string,
  sessionId: string,
): SurveyDraftRecord | null {
  const session = getSurveyDraft(uid, sessionId);

  if (!session) {
    return null;
  }

  return {
    session,
    metadata: getSurveyDraftMetadata(session),
  };
}

/**
 * Clears only the active Data Entry pointer.
 *
 * Saved draft records remain available on the Drafts page.
 */
export function clearSurveySession(uid: string): void {
  const state = stateFor(uid);
  states.set(uid, { ...state, activeSession: null, activeUpdatedAt: nextSurveyTimestamp(state.activeUpdatedAt) });
  backupSurveyStateExternally(uid);
  dispatchSessionEvent();
}

export function requestWorkflowStep(
  step: DataEntryStep,
): void {
  window.dispatchEvent(
    new CustomEvent(WORKFLOW_STEP_EVENT, {
      detail: step,
    }),
  );
}
