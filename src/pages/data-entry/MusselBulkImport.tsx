import { useRef, useState } from "react";
import { IMPORT_HEADERS, parseDelimited, parseMusselSpreadsheet, type SpreadsheetRows } from "../../services/musselSpreadsheet";
import type { MusselObservationTable } from "../../services/musselEntryModel";

type Props = {
  siteID?: string;
  disabled?: boolean;
  onApply: (rows: MusselObservationTable[], mode: "append" | "replace") => Promise<void>;
};

export default function MusselBulkImport({ siteID, onApply, disabled = false }: Props) {
  const [open, setOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const [preview, setPreview] = useState<SpreadsheetRows | null>(null);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"append" | "replace">("append");

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob(["\uFEFF" + IMPORT_HEADERS.join(",") + "\r\n"], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url; link.download = "NAIADD_Mussel_Specimen_Template.csv";
    document.body.appendChild(link); link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function prepare(file?: File) {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    setPreview(null);
    try {
      let matrix: unknown[][];
      let description: string;
      if (file) {
        const name = file.name.toLowerCase();
        if (name.endsWith(".xlsx")) {
          const { readMusselWorkbook } = await import("../../services/musselWorkbook");
          const workbook = await readMusselWorkbook(file);
          matrix = workbook.matrix;
          description = `${file.name} — ${workbook.sheetName}${workbook.sheetCount > 1 ? " (first visible worksheet only)" : ""}`;
        } else if (name.endsWith(".csv") || name.endsWith(".tsv") || name.endsWith(".txt")) {
          if (file.size > 20_000_000) throw new Error("CSV/TSV file exceeds the 20 MB limit.");
          matrix = parseDelimited(await file.text(), name.endsWith(".csv") ? "," : name.endsWith(".tsv") ? "\t" : undefined);
          description = file.name;
        } else throw new Error("Select an Excel .xlsx, CSV, or TSV file. Older .xls workbooks can be saved as .xlsx in Excel.");
      } else {
        matrix = parseDelimited(pasted);
        description = "Pasted spreadsheet range";
      }
      const parsed = parseMusselSpreadsheet(matrix, siteID);
      // Match NAIADD's existing scientific-name catalogue when BOVA is blank.
      // An unavailable catalogue must not discard provided BOVA values or rows.
      try {
        const response = await fetch("/data/species_list.json", { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          const raw: unknown = await response.json();
          if (Array.isArray(raw)) {
            const lookup = new Map<string, string>();
            for (const record of raw) {
              if (typeof record?.ScientificName === "string" && record.BOVA != null) lookup.set(record.ScientificName.trim().toLowerCase(), String(record.BOVA));
            }
            for (const row of parsed.rows) {
              if (!row.BOVA) row.BOVA = lookup.get(String(row.ScientificName ?? "").trim().toLowerCase()) ?? "";
            }
          }
        }
      } catch { /* preserve the supplied data when offline */ }
      setSource(description);
      setPreview(parsed);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Spreadsheet could not be read. Existing specimen data is unchanged.");
    } finally { setBusy(false); busyRef.current = false; }
  }

  async function apply() {
    if (!preview || busyRef.current || disabled) return;
    if (mode === "replace" && !window.confirm("Replace all current specimen groups and passes with this spreadsheet? Previously saved draft versions remain archived.")) return;
    if (mode === "append" && !window.confirm("Append all imported rows to the matching groups/passes? Importing the same file twice will duplicate its records.")) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onApply(preview.rows, mode);
      setMessage(`${preview.recordCount.toLocaleString()} spreadsheet records committed to this survey draft.`);
      setPreview(null);
      setPasted("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import did not complete. The spreadsheet preview is retained for retry.");
    } finally { busyRef.current = false; setBusy(false); }
  }

  return <section className="musselBulkImport">
    <div className="musselBulkHeading">
      <div><h2>Bulk Spreadsheet Import</h2><p>Import NAIADD specimen rows into this survey’s sample groups and passes.</p></div>
      <button type="button" className="musselImportButton" disabled={busy || disabled} onClick={() => setOpen(v => !v)}>{open ? "Hide Import" : "Import Excel / CSV"}</button>
    </div>
    {open && <div className="musselBulkBody">
      <p>Use the first visible worksheet in an .xlsx workbook, or a CSV/TSV file. Include ScientificName and Quantity in the header row. Optional group, pass, effort and NAIADD specimen columns are in the template.</p>
      <div className="musselImportControls">
        <button type="button" className="musselImportButton" onClick={downloadTemplate}>Download CSV Template</button>
        <label className="musselImportButton">Choose Spreadsheet
          <input type="file" accept=".xlsx,.csv,.tsv,.txt" disabled={busy || disabled} onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void prepare(file);
          }} />
        </label>
      </div>
      <label className="musselPasteLabel">Or paste cells from Excel (including the headers)
        <textarea rows={3} value={pasted} disabled={busy || disabled} onChange={event => { setPasted(event.target.value); setPreview(null); }} placeholder="ScientificName    Quantity    Size    Condition…" />
      </label>
      <button type="button" className="musselImportButton" disabled={busy || disabled || !pasted.trim()} onClick={() => void prepare()}>Preview Pasted Rows</button>
      {busy && <p role="status">Processing spreadsheet / saving draft…</p>}
      {preview && <div className="musselImportPreview">
        <strong>{source}</strong>
        <p>{preview.recordCount.toLocaleString()} rows · {preview.groupCount} groups · {preview.passCount} passes. First {Math.min(10, preview.recordCount)} rows shown; all valid rows will be imported.</p>
        <div className="finalTableWrap"><table className="musselImportTable"><thead><tr><th>Group</th><th>Pass</th><th>Scientific Name</th><th>BOVA</th><th>Quantity</th><th>Size</th><th>Condition</th></tr></thead>
          <tbody>{preview.rows.slice(0, 10).map((row, i) => <tr key={i}><td>{row.CustomRunName}</td><td>{row.SamplePass}</td><td>{row.ScientificName}</td><td>{row.BOVA}</td><td>{row.Quantity}</td><td>{row.Size}</td><td>{row.Condition}</td></tr>)}</tbody></table></div>
        {preview.rows.some(row => !row.BOVA && row.ScientificName !== "No Specimen") && <p>Some scientific names have no BOVA value. Review these records before submitting.</p>}
        <label><input type="radio" name="musselImportMode" value="append" checked={mode === "append"} onChange={() => setMode("append")} disabled={busy || disabled} /> Append to matching groups/passes</label>
        <label><input type="radio" name="musselImportMode" value="replace" checked={mode === "replace"} onChange={() => setMode("replace")} disabled={busy || disabled} /> Replace current specimen grid</label>
        <button type="button" className="musselImportButton" disabled={busy || disabled} onClick={() => void apply()}>Import and Save {preview.recordCount.toLocaleString()} Rows</button>
      </div>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert" className="musselEntryError">{error}</p>}
    </div>}
  </section>;
}
