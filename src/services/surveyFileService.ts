import type { SurveySession } from "../types/surveySession";
import { assertReturnedLink } from "./returnedSubmissionModel.ts";

import { isReleaseDraft, validRecordKind, assertSurveyDeliveryRoute } from "./releaseEntryModel.ts";
const FORMAT = "NAIADD_SURVEY_FILE";
const RELEASE_FORMAT = "NAIADD_RELEASE_FILE";
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function createSurveyFile(session: SurveySession) {
  return { format: isReleaseDraft(session) ? RELEASE_FORMAT : FORMAT, version: 1, exportedAt: new Date().toISOString(),
    session: { ...session, currentStep: "review" as const } };
}

export function parseSurveyFile(input: unknown, uid: string): SurveySession {
  // The helper's physical Drafts archive contains a raw SurveySession,
  // while Save Survey Locally exports a versioned portable envelope.
  if (!record(input)) throw new Error("Invalid NAIADD survey JSON.");
  const source = (input.format === FORMAT || input.format === RELEASE_FORMAT) && input.version === 1 ? input.session
    : input.format === undefined ? input : null;
  if (!record(source) || source.version !== 1 ||
      typeof source.id !== "string" || !source.id.trim() ||
      typeof source.collectionId !== "string" || !source.collectionId.trim() ||
      typeof source.createdAt !== "string" || !Number.isFinite(Date.parse(source.createdAt)) ||
      typeof source.updatedAt !== "string" || !Number.isFinite(Date.parse(source.updatedAt)) ||
      !(source.location === null || record(source.location)) ||
      !(source.survey === null || record(source.survey)) ||
      ![null, "standard_mussel", "quads", "musselrama", "release_batch"].includes(source.specimenFormType as string | null) ||
      !Array.isArray(source.specimens) || !source.specimens.every(record)) {
    throw new Error("Invalid or unsupported NAIADD survey file.");
  }
  if (source.ownerUid !== uid) throw new Error("This survey belongs to another account. Sign in with its original account to restore it.");
  const session = { ...(source as unknown as SurveySession), currentStep: "review" as const, version: 1 as const };
  assertReturnedLink(session);
  if (!validRecordKind(session) ||
      (input.format === RELEASE_FORMAT && session.recordKind !== "release") ||
      (input.format === FORMAT && isReleaseDraft(session))) {
    throw new Error("Invalid NAIADD file: the database type and file format do not match.");
  }
  if (!isReleaseDraft(session)) assertSurveyDeliveryRoute(session);
  else if (session.specimens.some(row => "ScientificName" in row || "Quantity" in row))
    throw new Error("Invalid NAIADD release file: survey specimen rows cannot be imported as release batches.");
  return session;
}

export function downloadSurveyFile(session: SurveySession): void {
  const blob = new Blob([JSON.stringify(createSurveyFile(session), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `NAIADD_${isReleaseDraft(session) ? "RELEASE_" : ""}${(session.collectionId || session.id).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
