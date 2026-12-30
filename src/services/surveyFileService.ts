import type { SurveySession } from "../types/surveySession";
import { assertReturnedLink } from "./returnedSubmissionModel.ts";

const FORMAT = "NAIADD_SURVEY_FILE";
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function createSurveyFile(session: SurveySession) {
  return { format: FORMAT, version: 1, exportedAt: new Date().toISOString(),
    session: { ...session, currentStep: "review" as const } };
}

export function parseSurveyFile(input: unknown, uid: string): SurveySession {
  // The helper's physical Drafts archive contains a raw SurveySession,
  // while Save Survey Locally exports a versioned portable envelope.
  if (!record(input)) throw new Error("Invalid NAIADD survey JSON.");
  const source = input.format === FORMAT && input.version === 1 ? input.session
    : input.format === undefined ? input : null;
  if (!record(source) || source.version !== 1 ||
      typeof source.id !== "string" || !source.id.trim() ||
      typeof source.collectionId !== "string" || !source.collectionId.trim() ||
      typeof source.createdAt !== "string" || !Number.isFinite(Date.parse(source.createdAt)) ||
      typeof source.updatedAt !== "string" || !Number.isFinite(Date.parse(source.updatedAt)) ||
      !(source.location === null || record(source.location)) ||
      !(source.survey === null || record(source.survey)) ||
      ![null, "standard_mussel", "quads", "musselrama"].includes(source.specimenFormType as string | null) ||
      !Array.isArray(source.specimens) || !source.specimens.every(record)) {
    throw new Error("Invalid or unsupported NAIADD survey file.");
  }
  if (source.ownerUid !== uid) throw new Error("This survey belongs to another account. Sign in with its original account to restore it.");
  const session = { ...(source as unknown as SurveySession), currentStep: "review" as const, version: 1 as const };
  assertReturnedLink(session);
  return session;
}

export function downloadSurveyFile(session: SurveySession): void {
  const blob = new Blob([JSON.stringify(createSurveyFile(session), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `NAIADD_${(session.collectionId || session.id).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
