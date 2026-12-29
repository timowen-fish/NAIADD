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
  EDITOR_PAGE_SIZE, emptyMusselRow, fillMusselColumn, nextMussel, pageBounds, rowPage,
  updateMusselField, retainMusselRows, incompleteRows,
  type MusselStandardRow, type MusselField,
} from "../../services/musselEntryModel";
export type { MusselStandardRow } from "../../services/musselEntryModel";

type SpeciesRecord = {
  BOVA?: string | number | null;
  CommonName?: string | null;
  ScientificName: string;
};

type DataEntryLists = {
  Condition?: string[];
  SexMaturity?: string[];
  QualAbundance?: string[];
};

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
  "naiadd_mussel_standard_field_order_v1";
const DESKTOP_ENTRY_STORAGE_KEY =
  "naiadd_mussel_standard_not_mobile_v1";

const defaultFieldOrder: MusselField[] = [
  "ScientificName",
  "Quantity",
  "Size",
  "SexMaturity",
  "Condition",
  "QualAbundance",
  "SpecimenNotes",
];

const fieldLabels: Record<MusselField, string> = {
  ScientificName: "Scientific Name",
  BOVA: "BOVA",
  Quantity: "Quantity",
  Size: "Size",
  SexMaturity: "Sex / Maturity",
  Condition: "Condition",
  QualAbundance: "Qualitative Abundance",
  SpecimenNotes: "Specimen Notes",
};

function fieldClassName(field: MusselField) {
  if (field === "ScientificName") return "musselScientificNameCol";
  if (field === "Quantity") return "musselQuantityCol";
  if (field === "Size") return "musselSizeCol";
  if (field === "SexMaturity") return "musselSexMaturityCol";
  if (field === "Condition") return "musselConditionCol";
  if (field === "QualAbundance") return "musselQualAbundanceCol";
  if (field === "SpecimenNotes") return "musselNotesCol";
  return undefined;
}

const fallbackCondition = [
  "",
  "Live",
  "Fresh Dead",
  "Decomposing",
  "Shell Only",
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
  "Rare",
  "Uncommon",
  "Common",
  "Abundant",
];

function uniqueClean(values?: string[]) {
  return Array.from(
    new Set(
      (Array.isArray(values) ? values : [])
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b));
}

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

  const [species, setSpecies] = useState<SpeciesRecord[]>([]);
  const [lists, setLists] = useState<DataEntryLists>({});
  const [desktopEntryMode, setDesktopEntryMode] = useState(
    readSavedDesktopMode,
  );
  const [showReorderFields, setShowReorderFields] = useState(false);
  const [fieldOrder, setFieldOrder] = useState<MusselField[]>(
    readSavedFieldOrder,
  );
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
    let cancelled = false;

    async function loadReferenceData() {
      try {
        const speciesResponse = await fetch("/data/species_list.json");
        if (!speciesResponse.ok) {
          throw new Error("Unable to load species_list.json");
        }

        const speciesData = (await speciesResponse.json()) as SpeciesRecord[];
        if (!Array.isArray(speciesData)) {
          throw new Error("Species data is not an array.");
        }

        const validSpecies = speciesData
          .map((record) => ({
            BOVA: record.BOVA ?? "",
            CommonName: record.CommonName ?? "",
            ScientificName: String(record.ScientificName || "").trim(),
          }))
          .filter((record) => record.ScientificName);

        if (!cancelled) setSpecies(validSpecies);

        try {
          localStorage.setItem(
            "naiadd_mollusk_species_v1",
            JSON.stringify(validSpecies),
          );
        } catch {
          // Ignore restricted storage.
        }
      } catch {
        try {
          const cached = localStorage.getItem(
            "naiadd_mollusk_species_v1",
          );
          if (cached && !cancelled) {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed)) setSpecies(parsed.filter((record): record is SpeciesRecord => typeof record?.ScientificName === "string"));
          }
        } catch {
          // Custom scientific-name text remains available.
        }
      }

      try {
        const listResponse = await fetch("/data/data_entry_lists.json");
        if (!listResponse.ok) return;

        const listData = (await listResponse.json()) as DataEntryLists;
        if (!cancelled) setLists(listData || {});
      } catch {
        // Fixed fallback options remain available.
      }
    }

    void loadReferenceData();

    return () => {
      cancelled = true;
    };
  }, []);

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
  }, [pendingFocus, bounds.page, rows.length]);

  const speciesByScientificName = useMemo(() => {
    const lookup = new Map<string, SpeciesRecord>();

    species.forEach((record) => {
      lookup.set(record.ScientificName.toLowerCase(), record);
    });

    return lookup;
  }, [species]);

  const scientificNames = useMemo(
    () =>
      uniqueClean(
        species.map((record) => record.ScientificName),
      ),
    [species],
  );

  function setFieldRef(rowIndex: number, field: MusselField) {
    return (element: HTMLElement | null) => {
      const key = `${rowIndex}:${field}`;
      if (element) fieldRefs.current[key] = element;
      else delete fieldRefs.current[key];
    };
  }

  const conditionOptions = useMemo(() => ["", ...uniqueClean(lists.Condition?.length ? lists.Condition : fallbackCondition)], [lists.Condition]);
  const sexOptions = useMemo(() => ["", ...uniqueClean(lists.SexMaturity?.length ? lists.SexMaturity : fallbackSexMaturity)], [lists.SexMaturity]);
  const abundanceOptions = useMemo(() => ["", ...uniqueClean(lists.QualAbundance?.length ? lists.QualAbundance : fallbackQualAbundance)], [lists.QualAbundance]);

  function updateRow(rowIndex: number, field: MusselField, value: string | number | null) {
    if (savingRef.current) return;
    const match = field === "ScientificName" && typeof value === "string"
      ? speciesByScientificName.get(value.trim().toLowerCase()) : undefined;
    replaceRows(updateMusselField(rowsRef.current, rowIndex, field, value,
      match?.BOVA == null ? undefined : String(match.BOVA)));
  }

  function commitScientificName(rowIndex: number, value: string) {
    const cleaned = value.trim();
    const exact = speciesByScientificName.get(cleaned.toLowerCase())?.ScientificName;
    if (exact) { updateRow(rowIndex, "ScientificName", exact); return; }
    const startsWith = cleaned ? scientificNames.filter(name => name.toLowerCase().startsWith(cleaned.toLowerCase())) : [];
    updateRow(rowIndex, "ScientificName", startsWith.length === 1 ? startsWith[0] : value);
  }

  function focusCell(rowIndex: number, field: MusselField) {
    setPage(rowPage(rowIndex));
    setPendingFocus({ rowIndex, field });
  }

  function handleFieldKeyDown(event: ReactKeyboardEvent<HTMLInputElement | HTMLSelectElement>, rowIndex: number, field: MusselField) {
    if (!desktopEntryMode || savingRef.current || !["Enter", "Tab"].includes(event.key)) return;
    const column = fieldOrder.indexOf(field);
    if (column < 0) return;
    // Allow Shift+Tab to leave the top-left cell rather than trapping keyboard focus.
    const backwards = event.shiftKey && event.key === "Tab";
    if (backwards && rowIndex === 0 && column === 0) return;
    event.preventDefault();
    let nextIndex = rowIndex;
    let nextField = column + (backwards ? -1 : 1);
    if (nextField >= fieldOrder.length) { nextIndex++; nextField = 0; }
    if (nextField < 0) { nextIndex--; nextField = fieldOrder.length - 1; }
    if (nextIndex >= rowsRef.current.length) replaceRows([...rowsRef.current, emptyMusselRow()]);
    focusCell(nextIndex, fieldOrder[nextField]);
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
        <ScientificNameCell
          inputRef={setFieldRef(rowIndex, field)}
          value={row.ScientificName}
          scientificNames={scientificNames}
          onChange={(value) =>
            updateRow(rowIndex, "ScientificName", value)
          }
          onCommit={(value) =>
            commitScientificName(rowIndex, value)
          }
          onKeyDown={(event) =>
            handleFieldKeyDown(
              event,
              rowIndex,
              "ScientificName",
            )
          }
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

    if (field === "Condition") {
      return (
        <SelectCell
          inputRef={setFieldRef(rowIndex, field)}
          value={row.Condition}
          options={conditionOptions}
          onChange={(value) =>
            updateRow(rowIndex, field, value)
          }
          onKeyDown={(event) =>
            handleFieldKeyDown(event, rowIndex, field)
          }
        />
      );
    }

    if (field === "SexMaturity") {
      return (
        <SelectCell
          inputRef={setFieldRef(rowIndex, field)}
          value={row.SexMaturity}
          options={sexOptions}
          onChange={(value) =>
            updateRow(rowIndex, field, value)
          }
          onKeyDown={(event) =>
            handleFieldKeyDown(event, rowIndex, field)
          }
        />
      );
    }

    if (field === "QualAbundance") {
      return (
        <SelectCell
          inputRef={setFieldRef(rowIndex, field)}
          value={row.QualAbundance}
          options={abundanceOptions}
          onChange={(value) =>
            updateRow(rowIndex, field, value)
          }
          onKeyDown={(event) =>
            handleFieldKeyDown(event, rowIndex, field)
          }
        />
      );
    }

    return (
      <input
        ref={setFieldRef(rowIndex, field)}
        value={String(row[field] ?? "")}
        readOnly={field === "BOVA"}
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
        <style>{`
          .musselTableShell {
            overflow-x: auto;
          }

          .musselModalTable {
            width: max-content !important;
            min-width: 1320px !important;
            table-layout: auto !important;
          }

          .musselModalTable th.musselScientificNameCol,
          .musselModalTable td.musselScientificNameCol {
            min-width: 360px !important;
            width: 360px !important;
            max-width: 360px !important;
          }

          .musselModalTable th.musselQuantityCol,
          .musselModalTable td.musselQuantityCol {
            min-width: 78px;
            width: 78px;
          }

          .musselModalTable th.musselSizeCol,
          .musselModalTable td.musselSizeCol {
            min-width: 100px;
            width: 100px;
          }

          .musselModalTable th.musselSexMaturityCol,
          .musselModalTable td.musselSexMaturityCol {
            min-width: 145px;
            width: 145px;
          }

          .musselModalTable th.musselConditionCol,
          .musselModalTable td.musselConditionCol {
            min-width: 140px;
            width: 140px;
          }

          .musselModalTable th.musselQualAbundanceCol,
          .musselModalTable td.musselQualAbundanceCol {
            min-width: 165px;
            width: 165px;
          }

          .musselModalTable th.musselNotesCol,
          .musselModalTable td.musselNotesCol {
            min-width: 240px;
          }

          .musselScientificNameInput {
            display: block;
            width: 100% !important;
            min-width: 320px !important;
            max-width: none !important;
            box-sizing: border-box;
            font-style: italic;
          }

          .musselSpeciesPickListCell {
            position: relative;
            width: 100%;
            min-width: 320px;
          }

          .musselSpeciesPickListDropdown {
            left: 0 !important;
            right: auto !important;
            width: 360px !important;
            min-width: 360px !important;
            max-width: 360px !important;
          }

          .musselSpeciesPickListOption {
            width: 100%;
          }

          .musselSpeciesPickListOption span {
            display: block;
            min-width: 0;
            overflow: visible;
            white-space: normal;
            text-overflow: clip;
            word-break: normal;
          }

          .musselSpeciesPickListHeader {
            white-space: normal;
          }
        `}</style>

        <header className="musselModalHeader">
          <div>
            <p className="musselModalKicker">
              Biological Observations
            </p>
            <h2>
              Mussels for {groupLabel} {runNumber} · {passLabel} {passNumber}
            </h2>
            <p>
              Select the scientific name and enter the NAIADD
              specimen fields for each mussel observation.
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
        <div className="musselTableShell" ref={tableShell} aria-busy={saving}>
          <table className="musselModalTable">
            <thead>
              <tr>
                <th className="rowNumberCol">#</th>
                {fieldOrder.map((field) => (
                  <th key={field} className={fieldClassName(field)}>
                    {fieldLabels[field]}
                  </th>
                ))}
              </tr>
            </thead>

            <tbody>
              {rows.slice(bounds.start, bounds.end).map((row, offset) => {
                const rowIndex = bounds.start + offset;
                return <tr key={rowIndex}>
                  <td className="rowNumberCol">
                    {rowIndex + 1}
                  </td>
                  {fieldOrder.map((field) => (
                    <td key={field} data-mussel-row={rowIndex} data-mussel-field={field}
                      className={`${fieldClassName(field) ?? ""} musselFillCell${fillPreview?.field === field && rowIndex >= fillPreview.source && rowIndex <= fillPreview.target ? " musselFillPreview" : ""}`}>
                      {renderCell(row, rowIndex, field)}
                      {field !== "BOVA" && row[field] !== null && String(row[field]).trim() !== "" && rowIndex < rows.length - 1 && (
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

function ScientificNameCell({
  value,
  scientificNames,
  onChange,
  onCommit,
  onKeyDown,
  inputRef,
}: {
  value: string;
  scientificNames: string[];
  onChange: (value: string) => void;
  onCommit: (value: string) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  inputRef?: (element: HTMLInputElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] =
    useState(0);
  const search = value.trim().toLowerCase();

  const matches = useMemo(() => {
    if (!open || search.length < 2) return [];

    const startsWith = scientificNames.filter((name) =>
      name.toLowerCase().startsWith(search),
    );
    const contains = scientificNames.filter((name) => {
      const normalized = name.toLowerCase();
      return (
        normalized.includes(search) &&
        !normalized.startsWith(search)
      );
    });

    return [...startsWith, ...contains].slice(0, 12);
  }, [open, search, scientificNames]);

  function selectName(name: string) {
    onCommit(name);
    setOpen(false);
    setHighlightedIndex(0);
  }

  return (
    <div className="musselSpeciesPickListCell">
      <input
        ref={inputRef}
        className="musselScientificNameInput"
        value={value}
        placeholder="Type scientific name..."
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setOpen(true);
          setHighlightedIndex(0);
          onChange(event.target.value);
        }}
        onBlur={(event) => {
          setOpen(false);
          onCommit(event.target.value);
        }}
        onKeyDown={(event) => {
          if (
            open &&
            matches.length > 0 &&
            event.key === "ArrowDown"
          ) {
            event.preventDefault();
            setHighlightedIndex((current) =>
              Math.min(current + 1, matches.length - 1),
            );
            return;
          }

          if (
            open &&
            matches.length > 0 &&
            event.key === "ArrowUp"
          ) {
            event.preventDefault();
            setHighlightedIndex((current) =>
              Math.max(current - 1, 0),
            );
            return;
          }

          if (
            open &&
            matches.length > 0 &&
            event.key === "Enter"
          ) {
            event.preventDefault();
            selectName(
              matches[highlightedIndex] || matches[0],
            );
            return;
          }

          onKeyDown?.(event);
        }}
      />

      {open && search.length >= 2 && (
        <div className="musselSpeciesPickListDropdown">
          {matches.length > 0 ? (
            <>
              <div className="musselSpeciesPickListHeader">
                Matching mollusk scientific names
              </div>
              {matches.map((name, index) => (
                <button
                  key={name}
                  type="button"
                  className={
                    index === highlightedIndex
                      ? "musselSpeciesPickListOption active"
                      : "musselSpeciesPickListOption"
                  }
                  onMouseDown={(event) => {
                    event.preventDefault();
                    selectName(name);
                  }}
                >
                  <span>
                    <em>{name}</em>
                  </span>
                  <small>Select</small>
                </button>
              ))}
            </>
          ) : (
            <div className="musselSpeciesPickListEmpty">
              No matching scientific name. Custom text is
              still allowed.
            </div>
          )}
        </div>
      )}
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
