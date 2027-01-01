import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
} from "react";
import "../../styles/MusselModal_Standard.css";

import {
  EDITOR_PAGE_SIZE, MUSSEL_GRID_FIELDS, MUSSEL_MEASUREMENT_FIELDS, MUSSEL_LEGACY_MEASUREMENT_FIELDS, visibleMusselFields, musselCellValue, emptyMusselRow, fillMusselColumn, nextMussel, pageBounds, rowPage,
  updateMusselField, retainMusselRows, incompleteRows,
  type MusselStandardRow, type MusselField,
} from "../../services/musselEntryModel";
export type { MusselStandardRow } from "../../services/musselEntryModel";

import { useEntryReferenceData } from "../../hooks/useEntryReferenceData";
import { getReferenceList } from "../../services/referenceDataService";
import { SPECIMEN_DETAIL_LABELS, MEASUREMENT_CLASSES, REPRODUCTION_OPTIONS, TAG_STATUS_OPTIONS, isDimensionField, hasMeasurementData, hasUnresolvedLegacyMeasurement, validateSpecimenDetails, unionChoices } from "../../services/specimenDetailsModel";
import { SpeciesReferencePicker, MultiReferenceSelect } from "../../components/data-entry/ReferenceControls";

type MusselModalStandardProps = {
  runNumber: number;
  passNumber: number;
  groupLabel: string;
  passLabel: string;
  initialRows: MusselStandardRow[];
  onSave: (rows: MusselStandardRow[]) => Promise<void>;
  onClose: () => void;
};

const FIELD_ORDER_STORAGE_KEY =
  "naiadd_mussel_standard_field_order_v2";
const MEASUREMENTS_STORAGE_KEY = "naiadd_mussel_show_measurements_v1";
const DESKTOP_ENTRY_STORAGE_KEY =
  "naiadd_mussel_standard_not_mobile_v1";

const defaultFieldOrder = MUSSEL_GRID_FIELDS;

const fieldLabels: Record<MusselField, string> = {
  ScientificName: "Scientific Name",
  BOVA: "BOVA",
  Quantity: "Quantity",
  Size: "Legacy size",
  SexMaturity: "Sex / Maturity",
  Condition: "Condition",
  QualAbundance: "Qualitative Abundance",
  SpecimenNotes: "Specimen Notes",
  ...SPECIMEN_DETAIL_LABELS,
};

function fieldClassName(field: MusselField) {
  if (field === "ScientificName") return "musselScientificNameCol";
  if (field === "Quantity") return "musselQuantityCol";
  if (field === "Size" || isDimensionField(field)) return "musselSizeCol";
  if (field === "SexMaturity") return "musselSexMaturityCol";
  if (field === "Condition") return "musselConditionCol";
  if (field === "QualAbundance") return "musselQualAbundanceCol";
  if (field === "SpecimenNotes") return "musselNotesCol";
  if (field === "BOVA") return "musselBovaCol";
  if (field === "SpecimenSurveyScore") return "musselScoreCol";
  if (field === "MeasurementNotes") return "musselNotesCol";
  if (["SpecimenHabitat","SpecimenMethod","SpecimenReproduction","SpecimenIdentifiedBy","SpecimenStorageLocation"].includes(field)) return "musselMultiCol";
  return "musselDetailCol";
}

const fallbackCondition = [
  "",
  "Live",
  "Fresh Dead",
  "Decomposing",
  "Shell Only",
  "Relic Shell",
];

const fallbackSexMaturity = [
  "",
  "Unknown",
  "Male",
  "Female",
  "Juvenile",
  "Gravid Female",
];

const fallbackQualAbundance = [
  "",
  "Present", "Few", "Rare", "Uncommon", "Common", "Abundant", "Very Abundant",
  "Patchy Rare", "Patchy Uncommon", "Patchy Common", "Patchy Abundant", "Shell Only",
];

function cleanNonNegativeInteger(value: string) {
  if (value === "") return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed);
}

function readSavedFieldOrder(): MusselField[] {
  try {
    const raw = localStorage.getItem(FIELD_ORDER_STORAGE_KEY);
    if (!raw) return defaultFieldOrder;

    const parsed = JSON.parse(raw) as string[];
    if (!Array.isArray(parsed)) return defaultFieldOrder;

    const valid = [...new Set(parsed.filter((field): field is MusselField =>
      defaultFieldOrder.includes(field as MusselField),
    ))];

    return [
      ...valid,
      ...defaultFieldOrder.filter((field) => !valid.includes(field)),
    ];
  } catch {
    return defaultFieldOrder;
  }
}

function readSavedDesktopMode() {
  try {
    return localStorage.getItem(DESKTOP_ENTRY_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export default function MusselModalStandard({
  runNumber,
  passNumber,
  groupLabel,
  passLabel,
  initialRows,
  onSave,
  onClose,
}: MusselModalStandardProps) {
  // Keep live edits inside the modal. The surrounding survey and full preview
  // do not rerender on every input event.
  const [rows, setRows] = useState(() => initialRows.length ? initialRows : [emptyMusselRow()]);
  const rowsRef = useRef(rows);
  const [page, setPage] = useState(0);
  const [jumpRow, setJumpRow] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const savingRef = useRef(false);
  const dirtyRef = useRef(false);
  const tableShell = useRef<HTMLDivElement>(null);
  const fillRef = useRef<{ source: number; target: number; field: MusselField; pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const [fillPreview, setFillPreview] = useState<{ source: number; target: number; field: MusselField } | null>(null);
  const bounds = pageBounds(rows.length, page, EDITOR_PAGE_SIZE);
  const partialCount = useMemo(() => incompleteRows(rows), [rows]);
  const invalidDetails = useMemo(()=>rows.filter(row=>validateSpecimenDetails(row)!==null).length,[rows]);
  const [showMeasurements,setShowMeasurements]=useState(()=>{
    if(initialRows.some(hasMeasurementData))return true;
    try{return localStorage.getItem(MEASUREMENTS_STORAGE_KEY)==="true";}catch{return false;}
  });
  // Exceptional old Size/type values remain accessible, even if dimensions
  // are subsequently edited. Ordinary new rows use only named dimensions.
  const [showLegacyMeasurements]=useState(()=>initialRows.some(hasUnresolvedLegacyMeasurement));
  useEffect(()=>{
    try{localStorage.setItem(MEASUREMENTS_STORAGE_KEY,String(showMeasurements));}catch{/* storage unavailable */}
  },[showMeasurements]);

  function replaceRows(next: MusselStandardRow[]) {
    if (next === rowsRef.current) return;
    rowsRef.current = next;
    dirtyRef.current = true;
    setRows(next);
  }

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current || savingRef.current) { event.preventDefault(); event.returnValue = ""; }
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape" && fillRef.current) { fillRef.current = null; setFillPreview(null); }
    };
    const stop = () => { fillRef.current = null; setFillPreview(null); };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("keydown", cancel);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("keydown", cancel);
      window.removeEventListener("blur", stop);
    };
  }, []);

  const reference = useEntryReferenceData();
  const species = reference?.species ?? [];
  const lists = reference?.generalLists;
  const [desktopEntryMode, setDesktopEntryMode] = useState(
    readSavedDesktopMode,
  );
  const [showReorderFields, setShowReorderFields] = useState(false);
  const [fieldOrder, setFieldOrder] = useState<MusselField[]>(
    readSavedFieldOrder,
  );
  const visibleFields = useMemo(()=>visibleMusselFields(fieldOrder,showMeasurements,showLegacyMeasurements),
    [fieldOrder,showMeasurements,showLegacyMeasurements]);
  const measurementFields = showMeasurements?[...MUSSEL_MEASUREMENT_FIELDS,...(showLegacyMeasurements?MUSSEL_LEGACY_MEASUREMENT_FIELDS:[])]:[];
  const groupStart = Math.min(3,fieldOrder.length);
  const [pendingFocus, setPendingFocus] = useState<{
    rowIndex: number;
    field: MusselField;
  } | null>(null);

  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    try {
      localStorage.setItem(
        DESKTOP_ENTRY_STORAGE_KEY,
        String(desktopEntryMode),
      );
    } catch {
      // Ignore restricted storage.
    }
  }, [desktopEntryMode]);

  useEffect(() => {
    try {
      localStorage.setItem(
        FIELD_ORDER_STORAGE_KEY,
        JSON.stringify(fieldOrder),
      );
    } catch {
      // Ignore restricted storage.
    }
  }, [fieldOrder]);


  useEffect(() => {
    if (tableShell.current) tableShell.current.scrollTop = 0;
  }, [bounds.page]);

  useEffect(() => {
    if (!pendingFocus) return;
    const key = `${pendingFocus.rowIndex}:${pendingFocus.field}`;
    const element = fieldRefs.current[key];
    if (element) {
      element.focus();
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
      setPendingFocus(null);
    }
  }, [pendingFocus, bounds.page, rows.length, visibleFields]);

  function setFieldRef(rowIndex: number, field: MusselField) {
    return (element: HTMLElement | null) => {
      const key = `${rowIndex}:${field}`;
      if (element) fieldRefs.current[key] = element;
      else delete fieldRefs.current[key];
    };
  }

  const {singleOptions,multiOptions} = useMemo(()=>{
    const ref=(...keys:string[])=>getReferenceList(lists??{},keys);
    const choices=(...values:(readonly string[])[])=>["",...unionChoices(...values)];
    const singleOptions:Partial<Record<MusselField,string[]>>={
      Condition:choices(ref("Condition"),fallbackCondition),
      SexMaturity:choices(ref("SexMaturity"),fallbackSexMaturity),
      QualAbundance:choices(ref("QualAbundance"),fallbackQualAbundance),
      SpecimenTagged:choices(TAG_STATUS_OPTIONS),
      MeasurementClass:choices(ref("MeasurementClass"),MEASUREMENT_CLASSES),
    };
    const multiOptions:Partial<Record<MusselField,string[]>>={
      SpecimenHabitat:unionChoices(ref("HydrologicFeature"),ref("DominantSubstrate")),
      SpecimenMethod:ref("SamplingMethod","Method"),
      SpecimenReproduction:unionChoices(ref("Reproduction"),REPRODUCTION_OPTIONS),
      SpecimenIdentifiedBy:ref("IdentifiedBy","Collectors"),
      SpecimenStorageLocation:ref("StorageLocation"),
    };
    return {singleOptions,multiOptions};
  },[lists]);

  function updateRow(rowIndex: number, field: MusselField, value: string | number | null) {
    if (savingRef.current) return;
    replaceRows(updateMusselField(rowsRef.current, rowIndex, field, value));
  }

  function focusCell(rowIndex: number, field: MusselField) {
    setPage(rowPage(rowIndex));
    setPendingFocus({ rowIndex, field });
  }

  function handleFieldKeyDown(event: ReactKeyboardEvent<HTMLElement>, rowIndex: number, field: MusselField) {
    if (!desktopEntryMode || savingRef.current || !["Enter", "Tab"].includes(event.key)) return;
    const column = visibleFields.indexOf(field);
    if (column < 0) return;
    // Allow Shift+Tab to leave the top-left cell rather than trapping keyboard focus.
    const backwards = event.shiftKey && event.key === "Tab";
    if (backwards && rowIndex === 0 && column === 0) return;
    event.preventDefault();
    let nextIndex = rowIndex;
    let nextField = column + (backwards ? -1 : 1);
    if (nextField >= visibleFields.length) { nextIndex++; nextField = 0; }
    if (nextField < 0) { nextIndex--; nextField = visibleFields.length - 1; }
    if (nextIndex >= rowsRef.current.length) replaceRows([...rowsRef.current, emptyMusselRow()]);
    focusCell(nextIndex, visibleFields[nextField]);
  }

  function addMussel(repeat: boolean) {
    const result = nextMussel(rowsRef.current, repeat);
    replaceRows(result.rows);
    focusCell(result.index, result.field);
  }
  function addRows(count: number) {
    // Preserve the current scroll position/page, even after allocating more rows.
    replaceRows([...rowsRef.current, ...Array.from({ length: count }, emptyMusselRow)]);
  }
  function clearTable() {
    if (!window.confirm("Clear this mussel table? Your last saved pass is retained until you choose Save.")) return;
    replaceRows([emptyMusselRow()]);
    setPage(0);
  }
  function promptFill(source: number, field: MusselField) {
    if (source >= rowsRef.current.length - 1 || savingRef.current) return;
    const answer = window.prompt(`Fill ${fieldLabels[field]} from row ${source + 1} down to which row (through ${rowsRef.current.length})?`, String(Math.min(source + 2, rowsRef.current.length)));
    if (answer === null) return;
    const target = Number(answer) - 1;
    if (!Number.isInteger(target) || target <= source || target >= rowsRef.current.length) {
      window.alert("Enter a row number after the source and within this table."); return;
    }
    replaceRows(fillMusselColumn(rowsRef.current, source, target, field));
  }
  function startFill(event: PointerEvent<HTMLButtonElement>, source: number, field: MusselField) {
    if (savingRef.current || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    fillRef.current = { source, target: source, field, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    setFillPreview({ source, target: source, field });
  }
  function moveFill(event: PointerEvent<HTMLButtonElement>) {
    const fill = fillRef.current;
    if (!fill || fill.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - fill.x, event.clientY - fill.y) > 5) fill.moved = true;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-mussel-row][data-mussel-field]");
    if (!target || target.dataset.musselField !== fill.field) return;
    const index = Number(target.dataset.musselRow);
    if (Number.isInteger(index) && index >= fill.source && index !== fill.target) {
      fill.target = index;
      setFillPreview({ source: fill.source, target: index, field: fill.field });
    }
  }
  function endFill(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const fill = fillRef.current;
    if (!fill || fill.pointerId !== event.pointerId) return;
    fillRef.current = null;
    setFillPreview(null);
    if (cancelled) return;
    if (fill.target > fill.source) replaceRows(fillMusselColumn(rowsRef.current, fill.source, fill.target, fill.field));
    else if (!fill.moved) promptFill(fill.source, fill.field);
  }
  function closeEditor() {
    if (savingRef.current) return;
    if (dirtyRef.current && !window.confirm("Close without saving these changes? Your last saved pass will remain in the draft.")) return;
    onClose();
  }
  async function saveEditor() {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      await onSave(retainMusselRows(rowsRef.current));
      dirtyRef.current = false;
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Pass could not be saved. Keep this table open and retry.");
      savingRef.current = false;
      setSaving(false);
    }
  }

  function moveField(field: MusselField, direction: -1 | 1) {
    setFieldOrder((current) => {
      const currentIndex = current.indexOf(field);
      const nextIndex = currentIndex + direction;

      if (
        currentIndex < 0 ||
        nextIndex < 0 ||
        nextIndex >= current.length
      ) {
        return current;
      }

      const updated = [...current];
      const [moved] = updated.splice(currentIndex, 1);
      updated.splice(nextIndex, 0, moved);
      return updated;
    });
  }

  function renderCell(
    row: MusselStandardRow,
    rowIndex: number,
    field: MusselField,
  ) {
    if (field === "ScientificName") {
      return (
        <SpeciesReferencePicker
          inputRef={setFieldRef(rowIndex, field)}
          value={row.ScientificName}
          species={species}
          onSelect={(selected)=>{
            if(savingRef.current)return;
            const bova=selected?.BOVA==null?undefined:String(selected.BOVA);
            const next=updateMusselField(rowsRef.current,rowIndex,"ScientificName",selected?.ScientificName??"",bova);
            // Explicitly choosing a table entry resolves duplicate scientific
            // names by the selected code; unedited legacy rows stay intact.
            replaceRows(bova?updateMusselField(next,rowIndex,"BOVA",bova):next);
          }}
          onKeyDown={(event)=>handleFieldKeyDown(event,rowIndex,"ScientificName")}
        />
      );
    }

    if (field === "Quantity") {
      return (
        <input
          ref={setFieldRef(rowIndex, field)}
          type="number"
          inputMode="numeric"
          min={0}
          step={1}
          value={row.Quantity ?? ""}
          onKeyDown={(event) =>
            handleFieldKeyDown(event, rowIndex, field)
          }
          onChange={(event) =>
            updateRow(
              rowIndex,
              field,
              cleanNonNegativeInteger(event.target.value),
            )
          }
        />
      );
    }

    const multi=multiOptions[field];
    if(multi) return <MultiReferenceSelect compact label={fieldLabels[field]} options={multi}
      value={String(row[field]??"")} allowCustom disabled={saving}
      triggerRef={setFieldRef(rowIndex,field)} onChange={value=>updateRow(rowIndex,field,value)}
      onKeyDown={event=>handleFieldKeyDown(event,rowIndex,field)}/>;
    const single=singleOptions[field];
    if(single) return <SelectCell inputRef={setFieldRef(rowIndex,field)}
      value={String(row[field]??"")} options={single}
      onChange={value=>updateRow(rowIndex,field,value)} onKeyDown={event=>handleFieldKeyDown(event,rowIndex,field)}/>;

    const legacyField=MUSSEL_LEGACY_MEASUREMENT_FIELDS.includes(field);
    const unresolvedLegacy=legacyField&&hasUnresolvedLegacyMeasurement(row);
    return (
      <input
        ref={setFieldRef(rowIndex, field)}
        value={legacyField&&!unresolvedLegacy?"":String(musselCellValue(row,field) ?? "")}
        inputMode={isDimensionField(field)?"decimal":undefined}
        aria-invalid={isDimensionField(field)&&!!String(row[field]??"").trim()&&(!Number.isFinite(Number(row[field]))||Number(row[field])<0)}
        type={field === "SpecimenSurveyScore" ? "number" : "text"}
        step={field === "SpecimenSurveyScore" ? "any" : undefined}
        aria-label={fieldLabels[field]}
        readOnly={field === "BOVA" || (legacyField&&!unresolvedLegacy)}
        className={field === "BOVA" ? "locked" : undefined}
        onKeyDown={(event) =>
          handleFieldKeyDown(event, rowIndex, field)
        }
        onChange={(event) =>
          updateRow(rowIndex, field, event.target.value)
        }
      />
    );
  }

  return (
    <div className="musselModalOverlay">
      <section className="musselModal" role="dialog" aria-modal="true" aria-label="Mussel entry">


        <header className="musselModalHeader">
          <div>
            <p className="musselModalKicker">
              Biological Observations
            </p>
            <h2>
              Mussels for {groupLabel} {runNumber} · {passLabel} {passNumber}
            </h2>
            <p>
              Select a species and enter specimen values directly in its row. Scroll horizontally to additional fields; reorder columns to suit your workflow.
            </p>
          </div>

          <button
            type="button"
            className="musselModalClose"
            onClick={closeEditor}
            aria-label="Close mussel entry modal"
          >
            ×
          </button>
        </header>

        <div className="musselModalToolbar">
          <label
            className={
              desktopEntryMode
                ? "toggleTile active"
                : "toggleTile"
            }
          >
            <input
              type="checkbox"
              checked={desktopEntryMode}
              onChange={(event) =>
                setDesktopEntryMode(event.target.checked)
              }
            />
            <span className="toggleTileIcon">↵</span>
            <span>
              <strong>Not Mobile</strong>
              <small>Enter/Tab cycles fields</small>
            </span>
          </label>

          <button
            type="button"
            className={
              showReorderFields
                ? "toggleTile active"
                : "toggleTile"
            }
            onClick={() =>
              setShowReorderFields((current) => !current)
            }
          >
            <span className="toggleTileIcon">↕</span>
            <span>
              <strong>Reorder Fields</strong>
              <small>Saved preference</small>
            </span>
          </button>
          <button type="button" className={showMeasurements?"toggleTile active":"toggleTile"} aria-pressed={showMeasurements}
            disabled={saving} onClick={()=>setShowMeasurements(value=>!value)}>
            <span className="toggleTileIcon" aria-hidden="true">↔</span>
            <span><strong>Measurements</strong><small>{showMeasurements?"Hide measurement columns":"Show measurement columns"}</small></span>
          </button>
        </div>

        {showReorderFields && (
          <section className="musselReorderPanel">
            <div className="musselReorderHeader">
              <div>
                <strong>Field Order Preference</strong>
                <p>
                  Move fields into the order used during data
                  entry.
                </p>
              </div>

              <button
                type="button"
                className="musselSecondaryButton"
                onClick={() =>
                  setFieldOrder(defaultFieldOrder)
                }
              >
                Reset Order
              </button>
            </div>

            <div className="musselReorderList">
              {fieldOrder.map((field, index) => (
                <div
                  key={field}
                  className="musselReorderItem active"
                >
                  <span>{fieldLabels[field]}</span>

                  <div className="musselReorderButtons">
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveField(field, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={
                        index === fieldOrder.length - 1
                      }
                      onClick={() => moveField(field, 1)}
                    >
                      ↓
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="musselGridPager">
          <span aria-live="polite">Rows {bounds.end ? bounds.start + 1 : 0}–{bounds.end} of {rows.length} · Page {bounds.page + 1} of {bounds.pageCount}</span>
          <button type="button" className="musselSecondaryButton" disabled={bounds.page === 0 || saving} onClick={() => setPage(bounds.page - 1)}>Previous</button>
          <button type="button" className="musselSecondaryButton" disabled={bounds.page + 1 >= bounds.pageCount || saving} onClick={() => setPage(bounds.page + 1)}>Next</button>
          <label>Go to row <input type="number" min={1} max={rows.length} value={jumpRow} onChange={event => setJumpRow(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); const n = Number(jumpRow); if (Number.isInteger(n) && n >= 1 && n <= rows.length) focusCell(n - 1, fieldOrder[0]); }
          }} /></label>
          <button type="button" className="musselSecondaryButton" disabled={saving || !Number.isInteger(Number(jumpRow)) || Number(jumpRow) < 1 || Number(jumpRow) > rows.length} onClick={() => focusCell(Number(jumpRow) - 1, fieldOrder[0])}>Go</button>
        </div>
        {showMeasurements&&<div className="musselMeasurementHint">Enter one row per measured individual. All four dimensions are independent (mm).
          {showLegacyMeasurements&&" Legacy size/type values are retained in their own columns when unclassified or conflicting."}</div>}
        <div className="musselTableShell" ref={tableShell} aria-busy={saving}>
          <table className="musselModalTable">
            <thead>
              <tr>
                <th className="rowNumberCol" rowSpan={showMeasurements?2:1}>#</th>
                {fieldOrder.slice(0,groupStart).map(field=><th key={field} rowSpan={showMeasurements?2:1} className={fieldClassName(field)}>{fieldLabels[field]}</th>)}
                {showMeasurements&&<th scope="colgroup" colSpan={measurementFields.length} className="musselMeasurementGroup">Measurements</th>}
                {fieldOrder.slice(groupStart).map(field=><th key={field} rowSpan={showMeasurements?2:1} className={fieldClassName(field)}>{fieldLabels[field]}</th>)}
              </tr>
              {showMeasurements&&<tr className="musselMeasurementSubhead">
                {measurementFields.map(field=><th key={field} scope="col" className={fieldClassName(field)}>{fieldLabels[field]}</th>)}
              </tr>}
            </thead>
            <tbody>
              {rows.slice(bounds.start, bounds.end).map((row, offset) => {
                const rowIndex = bounds.start + offset;
                return <tr key={rowIndex}>
                  <td className="rowNumberCol">
                    {rowIndex + 1}
                  </td>
                  {visibleFields.map((field) => (
                    <td key={field} data-mussel-row={rowIndex} data-mussel-field={field}
                      className={`${fieldClassName(field) ?? ""} musselFillCell${measurementFields.includes(field)?" musselMeasurementCell":""}${fillPreview?.field === field && rowIndex >= fillPreview.source && rowIndex <= fillPreview.target ? " musselFillPreview" : ""}`}>
                      {renderCell(row, rowIndex, field)}
                      {field !== "BOVA" && !MUSSEL_LEGACY_MEASUREMENT_FIELDS.includes(field) && String(musselCellValue(row,field) ?? "").trim() !== "" && rowIndex < rows.length - 1 && (
                        <button type="button" className="musselFillGrip" title="Drag down this column or click to fill through a row number"
                          aria-label={`Fill ${fieldLabels[field]} down from row ${rowIndex + 1}`}
                          onPointerDown={event => startFill(event, rowIndex, field)}
                          onPointerMove={moveFill}
                          onPointerUp={event => endFill(event)}
                          onPointerCancel={event => endFill(event, true)}
                          onLostPointerCapture={event => endFill(event, true)}
                          onClick={event => { if (event.detail === 0) promptFill(rowIndex, field); }}
                          disabled={saving} />
                      )}
                    </td>
                  ))}
                </tr>;
              })}
            </tbody>
          </table>
        </div>

        {invalidDetails>0&&<p className="musselEntryWarning" role="status">{invalidDetails} row(s) have an invalid numeric measurement or survey score. Draft values are retained; correct them before submission.</p>}
        {saveError && <p className="musselEntryError" role="alert">{saveError}</p>}
        {partialCount > 0 && <p className="musselEntryWarning" role="status">{partialCount} partially entered row(s) without a scientific name. Saved drafts retain these rows, but complete them before submission.</p>}
        <footer className="musselModalActions">
          <div className="musselRowToolsLeft">
            <button
              type="button"
              className="musselSecondaryButton"
              disabled={saving}
              onClick={() => addMussel(false)}
            >
              + New Mussel
            </button>
            <button
              type="button"
              className="musselSecondaryButton nextFishButton"
              disabled={saving}
              onClick={() => addMussel(true)}
            >
              + Next Mussel
            </button>
          </div>

          <div className="musselRowToolsCenter">
            <button
              type="button"
              className="musselSecondaryButton"
              disabled={saving}
              onClick={() => addRows(50)}
            >
              + Add Rows
            </button>
          </div>

          <div className="musselActionRight">
            <button
              type="button"
              className="musselDangerButton"
              disabled={saving}
              onClick={clearTable}
            >
              Clear Table
            </button>
            <button
              type="button"
              className="musselSaveButton"
              disabled={saving}
              onClick={() => void saveEditor()}
            >
              {saving ? "Saving…" : "Save Pass Locally"}
            </button>
            <button
              type="button"
              className="musselCloseButton"
              onClick={closeEditor}
            >
              Close
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}

function SelectCell({
  value,
  options,
  onChange,
  onKeyDown,
  inputRef,
}: {
  value: string;
  options: string[];
  onChange: (value: string) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLSelectElement>;
  inputRef?: (element: HTMLSelectElement | null) => void;
}) {
  return (
    <select
      ref={inputRef}
      value={value}
      onKeyDown={onKeyDown}
      onChange={(event) => onChange(event.target.value)}
    >
      {(value && !options.includes(value) ? [value, ...options] : options).map((option) => (
        <option
          key={option || "blank-option"}
          value={option}
        >
          {option}
        </option>
      ))}
    </select>
  );
}
