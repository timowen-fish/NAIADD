import { useEffect, useMemo, useRef, useState } from "react";
import MusselModalStandard from "./MusselModal_Standard";
import MusselBulkImport from "./MusselBulkImport";
import {
  hydrateMusselRuns, serializeMusselRuns, resizeMusselRuns, mergeImportedRuns,
  rowFromDraft, isRealMussel, hasPassData, hasRunData, incompleteRows, pageBounds, PREVIEW_PAGE_SIZE,
  type RunData, type MusselObservationTable, type MusselStandardRow,
} from "../../services/musselEntryModel";
import type { SurveySpecimenFormType } from "../../types/surveySession";
import { specimenDetailsSummary, measurementSummary } from "../../services/specimenDetailsModel";
import "../../styles/SpecimenStandardStep.css";
import "../../styles/SpecimenDetailsEditor.css";

export type { MusselObservationTable } from "../../services/musselEntryModel";
export type SpecimenStepProps = {
  processingType?: SurveySpecimenFormType;
  siteID?: string;
  onBack: () => void;
  onContinueToSaveDraft: (rows: MusselObservationTable[]) => Promise<void>;
  onSpecimensChanged: (rows: MusselObservationTable[]) => Promise<void>;
  draftMusselRows?: MusselObservationTable[];
};

type ProcessingConfiguration = {
  title: string;
  icon: string;
  sampleGroupLabel: string;
  subsampleLabel: string;
  intro: string;
};

const PROCESSING_CONFIG: Record<
  SurveySpecimenFormType,
  ProcessingConfiguration
> = {
  standard_mussel: {
    title: "Standard Mussel Processing",
    icon: "◒",
    sampleGroupLabel: "Sample Group",
    subsampleLabel: "Pass",
    intro:
      "Enter standard NAIADD mussel observations by sample group and pass.",
  },
  quads: {
    title: "Quads",
    icon: "▦",
    sampleGroupLabel: "Quad",
    subsampleLabel: "Replicate",
    intro:
      "Enter quadrat observations using the standard mussel fields.",
  },
  musselrama: {
    title: "Musselrama",
    icon: "◉",
    sampleGroupLabel: "Station",
    subsampleLabel: "Pass",
    intro:
      "Enter Musselrama observations using the standard mussel fields.",
  },
};

export default function SpecimenStandardStep({
  processingType = "standard_mussel",
  siteID,
  onBack,
  onContinueToSaveDraft,
  onSpecimensChanged,
  draftMusselRows = [],
}: SpecimenStepProps) {
  const processingConfig = PROCESSING_CONFIG[processingType];
  // Workflow keys this editor by survey ID and processing method.
  // Hydrate once instead of re-parsing / stringifying our own autosaves.
  const [runs, setRuns] = useState<RunData[]>(() => hydrateMusselRuns(draftMusselRows));
  const runsRef = useRef(runs);
  const restoredDraft = useRef(draftMusselRows.length > 0);
  const [modal, setModal] = useState<{ run: number; pass: number } | null>(null);
  const [previewPage, setPreviewPage] = useState(0);
  const [saveState, setSaveState] = useState("Saved passes and imported rows are retained in the draft.");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [applying, setApplying] = useState(false);
  const pending = useRef(0);
  const metadataDirty = useRef(false);
  const persistRef = useRef(onSpecimensChanged);
  persistRef.current = onSpecimensChanged;
  const metadataTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runsCount = runs.length;
  const passesCount = runs.reduce((max, run) => Math.max(max, run.passes.length), 1);

  function updateRuns(next: RunData[]) {
    runsRef.current = next;
    setRuns(next);
  }
  async function checkpoint(next: RunData[]) {
    if (metadataTimer.current) { clearTimeout(metadataTimer.current); metadataTimer.current = null; }
    const token = ++pending.current;
    metadataDirty.current = false;
    setSaving(true);
    setSaveError("");
    setSaveState("Saving specimen draft…");
    try {
      await persistRef.current(serializeMusselRuns(next, siteID));
      if (token === pending.current && !metadataDirty.current) setSaveState("Specimen draft saved on this device.");
    } catch (error) {
      if (token === pending.current) {
        metadataDirty.current = true;
        setSaveError(error instanceof Error ? error.message : "Unable to verify specimen draft storage.");
        setSaveState("Draft save not verified.");
      }
      throw error;
    } finally { if (token === pending.current) setSaving(false); }
  }
  function saveCurrent() { void checkpoint(runsRef.current).catch(() => undefined); }
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (metadataDirty.current) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      if (metadataTimer.current) clearTimeout(metadataTimer.current);
    };
  }, []);

  function editMetadata(next: RunData[]) {
    updateRuns(next);
    metadataDirty.current = true;
    setSaveState("Unsaved sample details…");
    if (metadataTimer.current) clearTimeout(metadataTimer.current);
    metadataTimer.current = setTimeout(saveCurrent, 450);
  }
  function flushMetadata() {
    if (metadataDirty.current) saveCurrent();
  }

  function syncStructure(newRuns: number, newPasses: number) {
    const safeRuns = Math.max(1, Math.min(Math.max(20, runsCount), newRuns));
    const safePasses = Math.max(1, Math.min(Math.max(20, passesCount), newPasses));
    const current = runsRef.current;
    const reducePasses = safePasses < passesCount;
    if (current.some((run, index) => (
      index >= safeRuns ? run.passes.some(hasPassData) || run.customRunName !== String(run.runNumber)
      : reducePasses && run.passes.slice(safePasses).some(hasPassData)
    )) && !window.confirm("Reducing the number of groups or passes removes their saved observations and effort. Continue? Earlier saved drafts remain archived.")) return;
    const next = resizeMusselRuns(current, safeRuns, safePasses, safePasses !== passesCount);
    updateRuns(next);
    saveCurrent();
  }

  function openModal(runIndex: number, passIndex: number) {
    flushMetadata();
    setModal({ run: runIndex, pass: passIndex });
  }

  async function saveModal(rows: MusselStandardRow[]) {
    if (!modal) return;
    const next = runsRef.current.map((run, runIndex) => runIndex !== modal.run ? run : ({
      ...run,
      passes: run.passes.map((pass, passIndex) => passIndex === modal.pass ? { ...pass, mussels: rows } : pass),
    }));
    // Do not close or replace the saved editor copy until IndexedDB commits.
    await checkpoint(next);
    updateRuns(next);
    setModal(null);
  }

  async function applyImport(rows: MusselObservationTable[], mode: "append" | "replace") {
    const imported = hydrateMusselRuns(rows);
    const next = mode === "replace" ? imported : mergeImportedRuns(runsRef.current, imported);
    if (next.length > 20 || next.some(run => run.passes.length > 20)) {
      throw new Error("Import exceeds the current NAIADD limit of 20 sample groups or 20 passes per group.");
    }
    // Imported packages are committed once, atomically from the workflow's
    // point of view. A failed save retains the import preview for retry.
    setApplying(true);
    try {
      await checkpoint(next);
      updateRuns(next);
      setPreviewPage(0);
    } finally { setApplying(false); }
  }

  async function continueToReview() {
    if (metadataTimer.current) { clearTimeout(metadataTimer.current); metadataTimer.current = null; }
    try {
      setSaveError("");
      setSaving(true);
      await onContinueToSaveDraft(serializeMusselRuns(runsRef.current, siteID));
      metadataDirty.current = false;
    } catch (error) {
      metadataDirty.current = true;
      setSaveError(error instanceof Error ? error.message : "Unable to save specimen draft.");
    } finally { setSaving(false); }
  }

  async function backToMethods() {
    try {
      if (metadataDirty.current || hasRunData(runsRef.current)) await checkpoint(runsRef.current);
      onBack();
    } catch { /* keep the editor open; checkpoint displays storage errors */ }
  }

  const finalRows = useMemo(() => serializeMusselRuns(runs, siteID), [runs, siteID]);
  const realRows = useMemo(() => finalRows.filter(row => isRealMussel(rowFromDraft(row))), [finalRows]);
  const missingNames = useMemo(() => incompleteRows(finalRows.map(rowFromDraft)), [finalRows]);
  const totalQuantity = useMemo(() => realRows.reduce((sum, row) => sum + Number(row.Quantity || 0), 0), [realRows]);
  const speciesSummary = useMemo(() => {
    const summary = new Map<string, number>();
    for (const row of realRows) {
      const name = row.ScientificName ?? "";
      summary.set(name, (summary.get(name) ?? 0) + Number(row.Quantity || 0));
    }
    return [...summary.entries()].map(([ScientificName, Quantity]) => ({ ScientificName, Quantity })).sort((a,b) => b.Quantity - a.Quantity);
  }, [realRows]);
  const preview = pageBounds(finalRows.length, previewPage, PREVIEW_PAGE_SIZE);

  return (
    <main className="app specimenStandardStep">
      <button
        type="button"
        className="backButton"
        disabled={saving}
        onClick={() => void backToMethods()}
      >
        ← Back
      </button>

      <section className="standardHero">
        <div className="standardHeroIcon">
          {processingConfig.icon}
        </div>
        <div className="standardHeroText">
          <p className="stepKicker">
            Step 3 — Biological Observations
          </p>
          <h1>{processingConfig.title}</h1>
          <p>{processingConfig.intro}</p>
        </div>
      </section>

      <section className="sampleControlCard">
        {restoredDraft.current && (
          <div className="importedDraftNotice">
            <strong>Draft mussel data loaded.</strong>{" "}
            Existing observations were imported from the
            active draft.
          </div>
        )}

        <div className="sampleControlHeader">
          <h2>Sample Details</h2>
          <p>
            Set the number of sample groups and
            subsamples for this survey event.
          </p>
        </div>

        <div className="counterGrid">
          <div className="counterBox">
            <span>
              Number of{" "}
              {processingConfig.sampleGroupLabel}s
            </span>
            <div className="counterControls">
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  syncStructure(
                    runsCount - 1,
                    passesCount,
                  )
                }
              >
                ↓
              </button>
              <strong>{runsCount}</strong>
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  syncStructure(
                    runsCount + 1,
                    passesCount,
                  )
                }
              >
                ↑
              </button>
            </div>
          </div>

          <div className="counterBox">
            <span>
              Number of{" "}
              {processingConfig.subsampleLabel}s
            </span>
            <div className="counterControls">
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  syncStructure(
                    runsCount,
                    passesCount - 1,
                  )
                }
              >
                ↓
              </button>
              <strong>{passesCount}</strong>
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  syncStructure(
                    runsCount,
                    passesCount + 1,
                  )
                }
              >
                ↑
              </button>
            </div>
          </div>
        </div>
      </section>

      <div className="musselDraftStatus" role="status">
        <span>{saveState}</span>
        <button type="button" className="musselImportButton" disabled={saving} onClick={saveCurrent}>Save Specimen Draft</button>
      </div>
      {saveError && <p role="alert" className="musselEntryError">{saveError}</p>}
      <MusselBulkImport siteID={siteID} onApply={applyImport} disabled={saving || !!modal} />
      <section className="runsShell">
        <div className="sectionTitleBlock">
          <h2>
            {processingConfig.sampleGroupLabel}s &amp;{" "}
            {processingConfig.subsampleLabel}s
          </h2>
          <p>
            Open each{" "}
            {processingConfig.subsampleLabel.toLowerCase()}{" "}
            to enter mussel observations.
          </p>
        </div>

        <div className="runsStack">
          {runs.map((run, runIndex) => (
            <section
              key={runIndex}
              className="runGroup"
            >
              <div className="runGroupHeader">
                <div className="runGroupTitle">
                  <span className="runBadge">
                    {processingConfig.sampleGroupLabel}{" "}
                    {run.runNumber}
                  </span>
                </div>

                <label className="runNBox">
                  {processingConfig.sampleGroupLabel} Name
                  <input
                    value={run.customRunName}
                    disabled={applying}
                    onChange={event => {
                      const value = event.target.value;
                      editMetadata(runsRef.current.map((existing, index) => index === runIndex ? { ...existing, customRunName: value } : existing));
                    }}
                    onBlur={flushMetadata}
                  />
                </label>
              </div>

              <div className="passesGrouped">
                {run.passes.map(
                  (pass, passIndex) => (
                    <article
                      key={passIndex}
                      className="passPanel"
                    >
                      <div className="passPanelHeader">
                        <h3>
                          {
                            processingConfig.subsampleLabel
                          }{" "}
                          {pass.passNumber}
                        </h3>
                        <span
                          className={
                            pass.mussels.length
                              ? "savedPill"
                              : "emptyPill"
                          }
                        >
                          {pass.mussels.length
                            ? `${pass.mussels.length} saved`
                            : "No data"}
                        </span>
                      </div>

                      <label className="passEffortBox">
                        Run Effort
                        <input
                          className="input"
                          type="number"
                          inputMode="decimal"
                          placeholder="Optional"
                          value={pass.effort ?? ""}
                          disabled={applying}
                          onChange={event => {
                            const parsed = Number(event.target.value);
                            const value = event.target.value === "" || !Number.isFinite(parsed) ? null : parsed;
                            editMetadata(runsRef.current.map((existing, index) => index !== runIndex ? existing : {
                              ...existing,
                              passes: existing.passes.map((p, i) => i === passIndex ? { ...p, effort: value } : p),
                            }));
                          }}
                          onBlur={flushMetadata}
                        />
                      </label>

                      <button
                        type="button"
                        className="modernAddMusselButton"
                        disabled={saving}
                        onClick={() =>
                          openModal(runIndex, passIndex)
                        }
                      >
                        <span>◒</span>
                        Add Mussels
                      </button>
                    </article>
                  ),
                )}
              </div>
            </section>
          ))}
        </div>
      </section>

      <section className="finalSpecimenCard">
        <h2>Final Mussel Datasheet</h2>

        <div className="specimenSummaryGrid">
          <div className="summaryCard">
            <span>Number of Mussel Species</span>
            <strong>{speciesSummary.length}</strong>
          </div>

          <div className="summaryCard">
            <span>Total Quantity</span>
            <strong>
              {totalQuantity}
            </strong>
          </div>

          <div className="summaryCard">
            <span>Observation Records</span>
            <strong>{realRows.length}</strong>
          </div>
        </div>

        <div className="speciesQuantitySummary">
          <h3>Mussel Quantity by Scientific Name</h3>

          {!speciesSummary.length ? (
            <p>No mussels entered yet.</p>
          ) : (
            <div className="speciesSummaryPills">
              {speciesSummary.map((species) => (
                <span key={species.ScientificName}>
                  <em>{species.ScientificName}</em>:{" "}
                  <strong>{species.Quantity}</strong>
                </span>
              ))}
            </div>
          )}
        </div>

        {missingNames > 0 && <p role="alert" className="musselEntryWarning">{missingNames} row(s) are missing a Scientific Name. They remain in the saved draft; complete these before submitting.</p>}
        <div className="musselPreviewPager">
          <span>Rows {preview.end ? preview.start + 1 : 0}–{preview.end} of {finalRows.length.toLocaleString()}</span>
          <button type="button" className="musselImportButton" disabled={preview.page === 0} onClick={() => setPreviewPage(preview.page - 1)}>Previous</button>
          <button type="button" className="musselImportButton" disabled={preview.page + 1 >= preview.pageCount} onClick={() => setPreviewPage(preview.page + 1)}>Next</button>
        </div>
        <div className="finalTableWrap">
          <table>
            <thead>
              <tr>
                <th>SiteID</th>
                <th>CustomRunName</th>
                <th>Pass</th>
                <th>BOVA</th>
                <th>ScientificName</th>
                <th>Condition</th>
                <th>Quantity</th>
                <th>Measurements</th>
                <th>SexMaturity</th>
                <th>QualAbundance</th>
                <th>SpecimenNotes</th>
                <th>Additional details</th>
              </tr>
            </thead>

            <tbody>
              {finalRows.slice(preview.start, preview.end).map((row, index) => (
                <tr key={preview.start + index}>
                  <td>{siteID || ""}</td>
                  <td>{row.CustomRunName}</td>
                  <td>{row.SamplePass}</td>
                  <td>{row.BOVA}</td>
                  <td>
                    <em>{row.ScientificName}</em>
                  </td>
                  <td>{row.Condition}</td>
                  <td>{row.Quantity ?? ""}</td>
                  <td>{measurementSummary(row)||"—"}</td>
                  <td>{row.SexMaturity}</td>
                  <td>{row.QualAbundance}</td>
                  <td>{row.SpecimenNotes}</td>
                  <td className="specimen-detail-summary">{specimenDetailsSummary(row, false)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <button
          type="button"
          className="modernAddMusselButton"
          disabled={saving}
          onClick={() => void continueToReview()}
        >
          Continue to Save Draft
        </button>
      </section>

      {modal && (
        <MusselModalStandard
          key={`${modal.run}:${modal.pass}`}
          runNumber={runs[modal.run].runNumber}
          passNumber={runs[modal.run].passes[modal.pass].passNumber}
          groupLabel={processingConfig.sampleGroupLabel}
          passLabel={processingConfig.subsampleLabel}
          initialRows={runs[modal.run].passes[modal.pass].mussels}
          onSave={saveModal}
          onClose={() => setModal(null)}
        />
      )}
    </main>
  );
}
