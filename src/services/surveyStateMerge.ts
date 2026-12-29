import type { SurveySession } from "../types/surveySession";
import type { LocalSurveyState } from "./surveyDurability";

export function emptySurveyState(): LocalSurveyState {
  return { drafts: [], activeSession: null, deletedDrafts: {}, activeUpdatedAt: "" };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function isOwnedSession(value: unknown, uid: string): value is SurveySession {
  return record(value) && value.ownerUid === uid && typeof value.id === "string" && !!value.id.trim();
}

export function normalizeDeletionMarkers(value: unknown): Record<string, string> {
  const markers: Record<string, string> = Object.create(null);
  if (record(value)) {
    for (const [id, timestamp] of Object.entries(value)) {
      if (id && validTimestamp(timestamp)) markers[id] = timestamp;
    }
  }
  return markers;
}

export function nextSurveyTimestamp(previous?: string): string {
  const prior = previous ? Date.parse(previous) : NaN;
  return new Date(Math.max(Date.now(), Number.isFinite(prior) ? prior + 1 : 0)).toISOString();
}

export function mergeSurveyStates(
  uid: string, first: LocalSurveyState, second: LocalSurveyState,
): LocalSurveyState {
  const deletedDrafts = normalizeDeletionMarkers(first.deletedDrafts);
  for (const [id, date] of Object.entries(normalizeDeletionMarkers(second.deletedDrafts))) {
    if (!deletedDrafts[id] || date > deletedDrafts[id]) deletedDrafts[id] = date;
  }

  const drafts = new Map<string, SurveySession>();
  for (const state of [first, second]) {
    const candidates = [...(Array.isArray(state.drafts) ? state.drafts : []), state.activeSession];
    for (const draft of candidates) {
      if (!isOwnedSession(draft, uid)) continue;
      const date = typeof draft.updatedAt === "string" ? draft.updatedAt : "";
      if (deletedDrafts[draft.id] && deletedDrafts[draft.id] >= date) continue;
      const old = drafts.get(draft.id);
      if (!old || date > old.updatedAt) drafts.set(draft.id, draft);
    }
  }

  // An explicit "clear active" is a state change, not an absent draft.
  const pointer = second.activeUpdatedAt > first.activeUpdatedAt ? second : first;
  const active = isOwnedSession(pointer.activeSession, uid)
    ? drafts.get(pointer.activeSession.id) ?? null : null;
  return {
    drafts: [...drafts.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    activeSession: active,
    activeUpdatedAt: pointer.activeUpdatedAt || "",
    deletedDrafts,
  };
}
