import { useEffect, useMemo, useRef, useState } from "react";
import type { UserProfile } from "../types/user";
import type { SurveySubmission } from "../types/submission";
import { loadSubmissionHistory } from "../services/submissionService";
import { activateReturnedSubmissionForEditing, getSurveyDraft } from "../services/surveySessionService";
import { businessStatus, returnedDraftId, submissionRevision } from "../services/returnedSubmissionModel";
import { hasPermission } from "../utils/permissions";
import "../styles/SubmissionHistoryPage.css";

function displayDate(value?: string | null): string {
  if (!value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

export default function ReturnedForEditsPage({ profile }: { profile: UserProfile }) {
  const [records, setRecords] = useState<SurveySubmission[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const request = useRef(0);
  const mounted = useRef(false);
  const currentOwner = useRef(profile.uid);
  currentOwner.current = profile.uid;

  async function refresh(): Promise<void> {
    const generation = ++request.current;
    setLoading(true); setError("");
    try {
      const result = await loadSubmissionHistory(profile.uid);
      if (generation !== request.current || currentOwner.current !== profile.uid) return;
      setRecords(result.records.filter(item => item.metadata.ownerUid === profile.uid && businessStatus(item) === "Returned"));
      setNote(result.cached
        ? "Offline / unverified history. Saved corrections can be edited, but the latest DBA status must be confirmed online before resubmission."
        : "Verified with Firestore at " + displayDate(result.checkedAt) + ".");
    } catch (e) {
      if (generation === request.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }
  useEffect(() => {
    mounted.current = true; setRecords([]); setNote(""); void refresh();
    const update = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("online", update); window.addEventListener("focus", update);
    const timer = window.setInterval(update, 60_000);
    return () => { mounted.current = false; ++request.current; window.removeEventListener("online", update); window.removeEventListener("focus", update); window.clearInterval(timer); };
  }, [profile.uid]);

  const visible = useMemo(() => records.filter(item => [
    item.metadata.collectionId, item.metadata.submissionId, item.payload?.location?.Waterbody,
    item.payload?.location?.SiteName, item.processing?.returnReason ?? item.metadata.returnReason,
  ].join(" ").toLowerCase().includes(search.trim().toLowerCase())), [records, search]);

  async function edit(record: SurveySubmission): Promise<void> {
    if (busy || !profile.active || !hasPermission(profile.role, "editOwnDrafts")) return;
    setBusy(record.metadata.submissionId); setError("");
    try {
      await activateReturnedSubmissionForEditing(profile.uid, record);
      if (currentOwner.current === profile.uid && mounted.current)
        window.dispatchEvent(new CustomEvent("naiadd-app-route", { detail: { routeId: "data-entry" } }));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  }

  return (
    <main className="submission-history-page">
      <header className="submission-history-header">
        <div>
          <p className="submission-history-eyebrow">My Working Data</p>
          <h1>Returned for Edits</h1>
          <span>Review DBA comments, correct your survey, and resubmit the same record.</span>
        </div>
        <button type="button" className="submission-history-refresh" disabled={loading || !!busy} onClick={() => void refresh()}>
          {loading ? "Checking…" : "↻ Refresh"}
        </button>
      </header>
      <p role="status" className="submission-history-verification">{note}</p>
      <section className="submission-history-metrics">
        <article className="submission-history-metric-card"><span>Needs Changes</span><strong>{records.length}</strong></article>
      </section>
      <section className="submission-history-controls">
        <label className="submission-history-search">
          <span>Search</span>
          <input type="search" placeholder="Waterbody, site, Collection ID, or DBA comment…" value={search} onChange={event => setSearch(event.target.value)} />
        </label>
      </section>
      {error && <div role="alert" className="submission-history-message"><strong>Unable to complete request</strong><span>{error}</span></div>}
      {loading && records.length === 0 ? (
        <section className="submission-history-empty"><span className="submission-history-empty-icon">↻</span><h2>Checking returned submissions</h2></section>
      ) : visible.length === 0 ? (
        <section className="submission-history-empty">
          <span className="submission-history-empty-icon">✓</span>
          <h2>{records.length ? "No matching returns" : error ? "Returned submissions could not be checked" : "No returned submissions available"}</h2>
          <p>{records.length ? "Clear the search to see other returned surveys." : "When the DBA sends a survey back, it appears here after the next successful refresh."}</p>
        </section>
      ) : (
        <section className="submission-history-list">
          {visible.map(record => {
            const location = record.payload?.location;
            let draftExists = false;
            let revision = "—";
            try {
              const number = submissionRevision(record);
              draftExists = Boolean(getSurveyDraft(profile.uid, returnedDraftId({ submissionId: record.metadata.submissionId, revision: number })));
              revision = String(number);
            } catch { /* malformed legacy returns are explained on open */ }
            return (
              <article key={record.metadata.submissionId} className="submission-history-card">
                <div className="submission-history-card-top">
                  <div><p className="submission-history-card-eyebrow">{record.metadata.recordKind === "release" ? "Release Data" : "Survey Data"} · Returned {displayDate(record.processing?.returnedAt ?? record.metadata.returnedAt)}</p>
                    <h2>{location?.Waterbody || "Waterbody not entered"}</h2><span>{location?.SiteName || "Site not entered"}</span></div>
                  <span className="submission-status returned">Needs Changes</span>
                </div>
                <div className="submission-history-card-grid">
                  <Value label="Collection ID" value={record.metadata.collectionId} mono />
                  <Value label="Submission ID" value={record.metadata.submissionId} mono />
                  <Value label="Revision" value={revision} />
                  <Value label="Returned By" value={record.processing?.returnedByDisplayName ?? record.metadata.returnedByDisplayName ?? "DBA"} />
                </div>
                <div className="submission-history-message" role="note">
                  <strong>DBA requested changes</strong>
                  <span className="returned-comment">{record.processing?.returnReason ?? record.metadata.returnReason ?? "No instructions recorded. Contact the DBA."}</span>
                </div>
                <div className="submission-history-card-footer">
                  <span>Collection ID and Submission ID are preserved. Resubmit online.</span>
                  <button type="button" disabled={!!busy || !profile.active} onClick={() => void edit(record)}>
                    {busy === record.metadata.submissionId ? "Opening…" : draftExists ? "Continue Correction" : "Edit Submission"}
                  </button>
                </div>
              </article>
            );
          })}
        </section>
      )}
    </main>
  );
}
function Value({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return <div className="submission-history-card-value"><span>{label}</span><strong className={mono ? "mono" : ""}>{value}</strong></div>;
}
