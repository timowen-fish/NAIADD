// Database identity is explicit for releases. Legacy survey records retain
// their original IDs and metadata; a release cannot enter a survey collection.
import type { SurveySubmission } from "../types/submission.ts";
import type { RecordKind } from "../types/surveySession.ts";
export const databaseRoute = (kind: RecordKind) => kind === "release"
  ? { submissions: "releaseSubmissions", deltas: "publishedReleaseDeltas", index: "releaseDeltaIndex" }
  : { submissions: "submissions", deltas: "publishedDeltas", index: "deltaIndex" };
export function submissionKind(submission: SurveySubmission): RecordKind {
  const m = submission.metadata;
  if (m.recordKind === "release" && m.specimenFormType === "release_batch") return "release";
  if ((m.recordKind === undefined || m.recordKind === "survey") && m.specimenFormType !== "release_batch") return "survey";
  throw new Error("Release data requires a separate Release Database route; this submission has an invalid database route.");
}
export function assertSubmissionRoute(submission: SurveySubmission, kind: RecordKind): void {
  if (submissionKind(submission) !== kind) throw new Error("Release data requires a separate Release Database route; survey and release submissions cannot be mixed.");
  const releaseShape = "Release Date" in (submission.payload.survey ?? {}) ||
    submission.payload.specimens.some(row => "Release Count" in row || "ReleaseBatchID" in row || "Release Type" in row);
  if (kind === "survey" && releaseShape) throw new Error("Release data requires a separate Release Database route; it cannot enter the Survey Database.");
  if (kind === "release" && (!("Release Date" in (submission.payload.survey ?? {})) ||
    !submission.payload.specimens.length || submission.payload.specimens.some(row => !("ReleaseBatchID" in row) || !("Release Count" in row))))
    throw new Error("Invalid release batch payload.");
}
