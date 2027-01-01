import { MAX_IMPORT_ROWS, type MusselObservationTable } from "./musselEntryModel.ts";

import { SPECIMEN_DETAIL_FIELDS, DIMENSION_FIELDS, dimensionEdit, extractSpecimenDetails, validateSpecimenDetails } from "./specimenDetailsModel.ts";

export const IMPORT_HEADERS = [
  "RunN", "CustomRunName", "SamplePass", "RunEffort", "ScientificName", "BOVA", "Quantity", "Size",
  "SexMaturity", "Condition", "QualAbundance", "SpecimenNotes", "SiteID", "Run_Number",
  ...SPECIMEN_DETAIL_FIELDS,
] as const;
// Keep the older headers readable forever, but do not ask users to fill
// fields retired from current entry or the old either/or Size/type pair.
export const TEMPLATE_HEADERS=IMPORT_HEADERS.filter(key=>!["SpecimenTaxa","Size","MeasurementType"].includes(key));
type Header = typeof IMPORT_HEADERS[number];
const normalize = (value: unknown) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const headers = new Map<string, Header>(IMPORT_HEADERS.map(h => [normalize(h), h]));
headers.set("samplegroup", "CustomRunName");
headers.set("pass", "SamplePass");
headers.set("replicate", "SamplePass");
headers.set("qualitativeabundance", "QualAbundance");
for(const field of DIMENSION_FIELDS)headers.set(normalize(field+"mm"),field);
const text = (value: unknown) => String(value ?? "");
const trimmed = (value: unknown) => text(value).trim();

export type SpreadsheetRows = { rows: MusselObservationTable[]; recordCount: number; groupCount: number; passCount: number };

// Excel CSV and copied tab-separated ranges. Support quoted delimiters, escaped
// quotes, CRLF, and embedded newlines; never silently discard nonempty columns.
export function parseDelimited(textValue: string, delimiter?: "," | "\t"): string[][] {
  const source = textValue.replace(/^\uFEFF/, "");
  if (source.length > 20_000_000) throw new Error("Spreadsheet text exceeds the 20 MB character limit.");
  const firstLine = source.split(/\r?\n/).find(line => line.trim()) ?? "";
  const separator = delimiter ?? (firstLine.includes("\t") ? "\t" : ",");
  const result: string[][] = [];
  let row: string[] = [], field = "", quoted = false, closedQuote = false;
  const finishField = () => { row.push(field); field = ""; closedQuote = false; };
  const finishRow = () => {
    finishField();
    if (row.length > 256) throw new Error("Spreadsheet has more than 256 columns.");
    result.push(row); row = [];
    if (result.length > MAX_IMPORT_ROWS + 100) throw new Error("Spreadsheet exceeds the 20,000-row import limit.");
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closedQuote = true; }
      else field += c;
      continue;
    }
    if (c === separator) { finishField(); continue; }
    if (c === "\r" || c === "\n") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      finishRow(); continue;
    }
    if (closedQuote) throw new Error("Unexpected text after a quoted spreadsheet cell.");
    if (c === '"' && field === "") { quoted = true; continue; }
    field += c;
  }
  if (quoted) throw new Error("An Excel/CSV quoted cell was not closed.");
  if (field || row.length || closedQuote) finishRow();
  return result;
}

export function parseMusselSpreadsheet(matrix: unknown[][], siteID?: string): SpreadsheetRows {
  const headerIndex = matrix.findIndex(row => row.some(cell => trimmed(cell) !== ""));
  if (headerIndex < 0) throw new Error("The spreadsheet is empty.");
  const header = matrix[headerIndex];
  if (header.length > 256) throw new Error("Spreadsheet has too many columns.");
  const mapped = header.map(value => headers.get(normalize(value)));
  const used = mapped.filter((h): h is Header => !!h);
  if (new Set(used).size !== used.length) throw new Error("Duplicate NAIADD column headers; each field must appear only once.");
  if (!used.includes("ScientificName") || !used.includes("Quantity")) throw new Error("The first nonempty row must contain ScientificName and Quantity headers. Download the NAIADD template for the supported fields.");
  const result: MusselObservationTable[] = [];
  const names = new Map<number, string>();
  const namesToId = new Map<string, number>();
  const passEfforts = new Map<string, number | null>();
  const passKinds = new Map<string, "empty" | "observed">();
  const reserved = new Set<number>();
  const rawRunIndex = mapped.indexOf("RunN");
  const rawRunNumberIndex = mapped.indexOf("Run_Number");
  const rawNameIndex = mapped.indexOf("CustomRunName");
  const explicitNameIds = new Map<string, Set<number>>();
  for (const cells of matrix.slice(headerIndex + 1)) {
    for (const column of [rawRunIndex, rawRunNumberIndex]) {
      if (column < 0 || !trimmed(cells[column])) continue;
      const value = Number(cells[column]);
      if (Number.isSafeInteger(value) && value > 0) {
        reserved.add(value);
        const name = rawNameIndex < 0 ? "" : trimmed(cells[rawNameIndex]);
        if (name) {
          const groupIds = explicitNameIds.get(name) ?? new Set<number>();
          groupIds.add(value);
          explicitNameIds.set(name, groupIds);
        }
      }
    }
  }
  let autoRun = 1;
  for (let i = headerIndex + 1; i < matrix.length; i++) {
    const cells = matrix[i];
    if (!cells.some(value => trimmed(value) !== "")) continue;
    const fail = (message: string): never => { throw new Error(`Spreadsheet row ${i + 1}: ${message}`); };
    if (result.length >= MAX_IMPORT_ROWS) fail("import is limited to 20,000 rows.");
    const values: Partial<Record<Header, unknown>> = {};
    cells.forEach((cell, index) => {
      const field = mapped[index];
      if (field) values[field] = cell;
      else if (trimmed(cell)) fail(`unsupported column "${trimmed(header[index]) || index + 1}". Remove it or use a supported NAIADD field; no rows were imported.`);
    });
    const positive = (value: unknown, label: string): number | null => {
      if (!trimmed(value)) return null;
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1) fail(`${label} must be a positive whole number.`);
      return n;
    };
    const runN = positive(values.RunN, "RunN");
    const runNumber = positive(values.Run_Number, "Run_Number");
    if (runN !== null && runNumber !== null && runN !== runNumber) fail("RunN and Run_Number disagree.");
    const explicit = runN ?? runNumber;
    const custom = trimmed(values.CustomRunName);
    let group = explicit;
    if (group === null) {
      const name = custom || "1";
      const ids = explicitNameIds.get(name);
      if (ids && ids.size > 1) fail("group name belongs to more than one numbered group; supply RunN for this row.");
      group = ids?.size === 1 ? [...ids][0] : namesToId.get(name) ?? null;
      if (group === null) {
        while (reserved.has(autoRun) || names.has(autoRun)) autoRun++;
        group = autoRun++;
        namesToId.set(name, group);
      }
    }
    const name = custom || names.get(group) || String(group);
    if (names.has(group) && names.get(group) !== name) fail(`RunN ${group} has conflicting group names.`);
    names.set(group, name);
    if (custom && !namesToId.has(custom)) namesToId.set(custom, group);
    const pass = positive(values.SamplePass, "SamplePass") ?? 1;
    let effort: number | null = null;
    if (trimmed(values.RunEffort)) {
      effort = Number(values.RunEffort);
      if (!Number.isFinite(effort) || effort < 0) fail("RunEffort must be a nonnegative number.");
    }
    const key = `${group}:${pass}`;
    const previousEffort = passEfforts.get(key);
    if (previousEffort != null && effort !== null && previousEffort !== effort) fail("conflicting RunEffort within a group/pass.");
    passEfforts.set(key, previousEffort ?? effort);
    const scientific = trimmed(values.ScientificName);
    if (!scientific) fail("ScientificName is required.");
    const sentinel = ["no specimen", "nofish"].includes(scientific.toLowerCase());
    const kind = sentinel ? "empty" : "observed";
    if (passKinds.has(key) && passKinds.get(key) !== kind) fail("No Specimen cannot be mixed with actual observations in the same pass.");
    if (kind === "empty" && passKinds.has(key)) fail("Only one No Specimen row is allowed per empty pass.");
    passKinds.set(key, kind);
    if (!trimmed(values.Quantity)) fail("Quantity is required (use 0 only for No Specimen).");
    const quantity = Number(values.Quantity);
    if (!Number.isSafeInteger(quantity) || (sentinel ? quantity !== 0 : quantity <= 0)) fail("Quantity must be a positive whole number, or 0 for No Specimen.");
    const details = extractSpecimenDetails(values);
    const detailProblem = validateSpecimenDetails(details);
    if (detailProblem) fail(detailProblem);
    if (sentinel && Object.values(details).some(v=>v.trim())) fail("No Specimen rows cannot contain specimen details.");
    const importedSite = trimmed(values.SiteID);
    if (importedSite && siteID && importedSite !== siteID) fail(`SiteID ${importedSite} does not match the active survey site ${siteID}.`);
    const legacyMirror = details.TotalLength?.trim()&&!trimmed(values.Size)&&!trimmed(details.MeasurementType)
      ? dimensionEdit({}, "TotalLength", details.TotalLength) : {};
    result.push({
      SiteID: siteID || importedSite || undefined, CustomRunName: name, RunN: group, Run_Number: group,
      RunEffort: effort, SamplePass: pass, ScientificName: sentinel ? "No Specimen" : scientific,
      BOVA: trimmed(values.BOVA), Quantity: quantity, Size: text(values.Size),
      SexMaturity: text(values.SexMaturity), Condition: text(values.Condition),
      QualAbundance: text(values.QualAbundance), SpecimenNotes: text(values.SpecimenNotes),
      ...details, ...legacyMirror,
    });
  }
  if (!result.length) throw new Error("No specimen rows were found after the headers.");
  // Assign the validated group/pass effort even if only one spreadsheet row supplied it.
  for (const row of result) row.RunEffort = passEfforts.get(`${row.RunN}:${row.SamplePass}`) ?? null;
  return { rows: result, recordCount: result.length, groupCount: names.size, passCount: passEfforts.size };
}
