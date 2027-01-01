import { SPECIMEN_DETAIL_FIELDS, DIMENSION_FIELDS, dimensionEdit, isDimensionField, measurementValue, extractSpecimenDetails, type SpecimenDetails } from "./specimenDetailsModel.ts";

// Shared biological grid model for all three NAIADD entry methods.
// No React or network dependencies: complete row arrays remain authoritative.
export type MusselStandardRow = {
  BOVA: string;
  ScientificName: string;
  Quantity: number | null;
  Size: string;
  SexMaturity: string;
  Condition: string;
  QualAbundance: string;
  SpecimenNotes: string;
} & SpecimenDetails;
export type MusselField = keyof MusselStandardRow;
export type MusselObservationTable = Partial<MusselStandardRow> & {
  SiteID?: string;
  CustomRunName?: string;
  RunN?: number;
  Run_Number?: number;
  RunEffort?: number | null;
  SamplePass?: number;
};
export type PassData = { passNumber: number; effort: number | null; mussels: MusselStandardRow[] };
export type RunData = { runNumber: number; customRunName: string; passes: PassData[] };

export const EDITOR_PAGE_SIZE = 50;
export const PREVIEW_PAGE_SIZE = 100;
export const MAX_IMPORT_ROWS = 20_000;
export const MUSSEL_FIELDS: MusselField[] = [
  "ScientificName", "BOVA", "Quantity", "Size", "SexMaturity", "Condition", "QualAbundance", "SpecimenNotes",
  ...SPECIMEN_DETAIL_FIELDS,
];

// Regular observation columns stay compact. The separate measurement group
// can be shown/hidden without changing row data. Retired taxon and original
// Size/type fields remain in MUSSEL_FIELDS for old drafts and spreadsheets.
export const MUSSEL_GRID_FIELDS: MusselField[] = [
  "ScientificName", "Quantity", "Condition", "SexMaturity", "QualAbundance",
  "SpecimenNotes", "BOVA", "SpecimenHabitat", "SpecimenMethod", "SpecimenReproduction",
  "SpecimenTagged", "SpecimenIdentifiedBy", "SpecimenStorageLocation", "SpecimenSurveyScore",
];
export const MUSSEL_MEASUREMENT_FIELDS: MusselField[] = [
  ...DIMENSION_FIELDS, "MeasurementClass", "MeasurementNotes",
];
export const MUSSEL_LEGACY_MEASUREMENT_FIELDS: MusselField[] = ["Size","MeasurementType"];
export function visibleMusselFields(base:readonly MusselField[], showMeasurements:boolean, showLegacy:boolean):MusselField[] {
  if(!showMeasurements)return [...base];
  const index=Math.min(3,base.length);
  return [...base.slice(0,index),...MUSSEL_MEASUREMENT_FIELDS,
    ...(showLegacy?MUSSEL_LEGACY_MEASUREMENT_FIELDS:[]),...base.slice(index)];
}
export function musselCellValue(row:MusselStandardRow,field:MusselField):string|number|null|undefined {
  return isDimensionField(field)?measurementValue(row,field):row[field];
}

export function emptyMusselRow(): MusselStandardRow {
  return { BOVA: "", ScientificName: "", Quantity: null, Size: "", SexMaturity: "", Condition: "", QualAbundance: "", SpecimenNotes: "" };
}
export function rowHasData(row: MusselStandardRow): boolean {
  return MUSSEL_FIELDS.some(field => row[field] !== null && row[field] !== undefined && String(row[field]).trim() !== "");
}
export function isNoSpecimen(row: MusselStandardRow): boolean {
  return ["no specimen", "nofish"].includes(row.ScientificName.trim().toLowerCase());
}
export function isPlaceholder(row: MusselStandardRow): boolean {
  return isNoSpecimen(row) && (row.Quantity === null || row.Quantity === 0) &&
    MUSSEL_FIELDS.filter(f => f !== "ScientificName" && f !== "Quantity").every(f => String(row[f] ?? "").trim() === "");
}
export function isRealMussel(row: MusselStandardRow): boolean {
  return !!row.ScientificName.trim() && !isNoSpecimen(row);
}
export function retainMusselRows(rows: MusselStandardRow[]): MusselStandardRow[] {
  return rows.filter(rowHasData);
}
export function incompleteRows(rows: MusselStandardRow[]): number {
  return rows.filter(row => rowHasData(row) && !row.ScientificName.trim()).length;
}

export function pageBounds(length: number, page: number, size: number) {
  const pageCount = Math.max(1, Math.ceil(length / size));
  const safePage = Math.max(0, Math.min(pageCount - 1, Math.trunc(page) || 0));
  const start = safePage * size;
  return { page: safePage, pageCount, start, end: Math.min(length, start + size) };
}
export function rowPage(index: number, size = EDITOR_PAGE_SIZE): number {
  return Math.max(0, Math.floor(index / size));
}

// Reuse the first unused preallocated row after the last occupied row.
// Quantity, notes, and other partially entered fields count as occupied.
export function nextMussel(rows: MusselStandardRow[], repeat: boolean) {
  let lastUsed = rows.length - 1;
  while (lastUsed >= 0 && !rowHasData(rows[lastUsed])) lastUsed--;
  let sourceIndex = lastUsed;
  while (sourceIndex >= 0 && !isRealMussel(rows[sourceIndex])) sourceIndex--;
  const source = repeat && sourceIndex >= 0 ? rows[sourceIndex] : undefined;
  const index = lastUsed + 1;
  const next = rows.slice();
  next[index] = source ? {
    BOVA: source.BOVA, ScientificName: source.ScientificName, Quantity: 1,
    Size: "", SexMaturity: source.SexMaturity, Condition: source.Condition,
    QualAbundance: source.QualAbundance, SpecimenNotes: "",
  } : emptyMusselRow();
  return { rows: next, index, field: (source ? "Quantity" : "ScientificName") as MusselField };
}

export function updateMusselField(
  rows: MusselStandardRow[], index: number, field: MusselField,
  value: string | number | null, bova?: string,
): MusselStandardRow[] {
  const old = rows[index];
  if (!old) return rows;
  const updated = { ...old, ...(isDimensionField(field)?dimensionEdit(old,field,String(value??"")):{[field]:value}) } as MusselStandardRow;
  if (field === "ScientificName" && typeof value === "string") {
    // Do not zero an imported BOVA on a no-op blur or a reference-list outage.
    if (value.trim().toLowerCase() !== old.ScientificName.trim().toLowerCase()) updated.BOVA = bova ?? "";
    else if (!old.BOVA && bova) updated.BOVA = bova;
    if (value.trim() && updated.Quantity === null) updated.Quantity = 1;
  }
  if (MUSSEL_FIELDS.every(key => updated[key] === old[key])) return rows;
  const next = rows.slice();
  next[index] = updated;
  return next;
}

export function fillMusselColumn(rows: MusselStandardRow[], source: number, target: number, field: MusselField) {
  if (!Number.isInteger(source) || !Number.isInteger(target) || source < 0 ||
    target <= source || target >= rows.length || field === "BOVA") return rows;
  const from = rows[source];
  if (!from || String(musselCellValue(from,field) ?? "").trim() === "") return rows;
  const next = rows.slice();
  for (let i = source + 1; i <= target; i++) {
    const row = { ...rows[i], ...(isDimensionField(field)?dimensionEdit(rows[i],field,String(musselCellValue(from,field)??"")):{[field]:from[field]}) } as MusselStandardRow;
    if (field === "ScientificName") {
      row.BOVA = from.BOVA;
      if (row.Quantity === null) row.Quantity = 1;
    }
    next[i] = row;
  }
  return next;
}

function positiveIndex(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}
function text(value: unknown) { return value == null ? "" : String(value); }
function numberOrNull(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export function rowFromDraft(row: MusselObservationTable): MusselStandardRow {
  return {
    BOVA: text(row.BOVA), ScientificName: text(row.ScientificName), Quantity: numberOrNull(row.Quantity),
    Size: text(row.Size), SexMaturity: text(row.SexMaturity), Condition: text(row.Condition),
    QualAbundance: text(row.QualAbundance), SpecimenNotes: text(row.SpecimenNotes),
    ...extractSpecimenDetails(row),
  };
}
export function emptyPass(passNumber = 1): PassData { return { passNumber, effort: null, mussels: [] }; }
export function emptyRun(runNumber = 1): RunData { return { runNumber, customRunName: String(runNumber), passes: [emptyPass()] }; }

// Numeric group identity is authoritative, not the editable group name.
// Use sparse Maps: a malformed/high pass number can never allocate an enormous array.
export function hydrateMusselRuns(rows: MusselObservationTable[]): RunData[] {
  const groups = new Map<number, RunData>();
  const legacyNames = new Map<string, number>();
  const reserved = new Set(rows.map(r => positiveIndex(r.RunN) ?? positiveIndex(r.Run_Number)).filter((v): v is number => v !== null));
  let legacyNumber = 1;
  for (const raw of rows) {
    const name = text(raw.CustomRunName);
    let number = positiveIndex(raw.RunN) ?? positiveIndex(raw.Run_Number);
    if (number === null) {
      const key = name || "1";
      number = legacyNames.get(key) ?? null;
      if (number === null) {
        while (reserved.has(legacyNumber) || groups.has(legacyNumber)) legacyNumber++;
        number = legacyNumber++;
        legacyNames.set(key, number);
      }
    }
    let run = groups.get(number);
    if (!run) {
      run = { runNumber: number, customRunName: name || String(number), passes: [] };
      groups.set(number, run);
    }
    const passNumber = positiveIndex(raw.SamplePass) ?? 1;
    let pass = run.passes.find(p => p.passNumber === passNumber);
    if (!pass) {
      pass = { passNumber, effort: numberOrNull(raw.RunEffort), mussels: [] };
      run.passes.push(pass);
    }
    const row = rowFromDraft(raw);
    // Explicit empty passes round-trip as a single placeholder; partial records never disappear.
    if (rowHasData(row) && !isPlaceholder(row)) pass.mussels.push(row);
  }
  return groups.size ? [...groups.values()].sort((a,b) => a.runNumber - b.runNumber).map(run => ({
    ...run, passes: run.passes.sort((a,b) => a.passNumber - b.passNumber),
  })) : [emptyRun()];
}

export function serializeMusselRuns(runs: RunData[], siteID?: string): MusselObservationTable[] {
  const output: MusselObservationTable[] = [];
  for (const run of runs) {
    for (const pass of run.passes) {
      const rows = retainMusselRows(pass.mussels);
      const biological = rows.length ? rows : [{ ...emptyMusselRow(), ScientificName: "No Specimen", Quantity: 0 }];
      for (const row of biological) output.push({
        SiteID: siteID, CustomRunName: run.customRunName, RunN: run.runNumber, Run_Number: run.runNumber,
        RunEffort: pass.effort, SamplePass: pass.passNumber, ...row,
      });
    }
  }
  return output;
}

export function hasPassData(pass: PassData): boolean {
  return pass.effort !== null || pass.mussels.some(rowHasData);
}
export function hasRunData(runs: RunData[]): boolean {
  return runs.some(run => run.customRunName !== String(run.runNumber) || run.passes.some(hasPassData));
}
function nextNumber(numbers: number[]): number {
  let n = 1;
  const used = new Set(numbers);
  // Retain all original numeric identities; use the next free positive index.
  while (used.has(n)) n++;
  return n;
}
export function resizeMusselRuns(runs: RunData[], runCount: number, passCount: number, resizePasses = true): RunData[] {
  const next = runs.slice(0, runCount);
  const existingCount = next.length;
  while (next.length < runCount) next.push(emptyRun(nextNumber(next.map(run => run.runNumber))));
  return next.map((run, index) => {
    if (!resizePasses && index < existingCount) return run;
    const passes = run.passes.slice(0, passCount);
    while (passes.length < passCount) passes.push(emptyPass(nextNumber(passes.map(pass => pass.passNumber))));
    return { ...run, passes };
  });
}

export function mergeImportedRuns(existing: RunData[], imported: RunData[]): RunData[] {
  if (existing.length === 1 && existing[0].runNumber === 1 &&
      existing[0].passes.length === 1 && existing[0].passes[0].passNumber === 1 &&
      !hasRunData(existing)) return imported;
  const next = existing.slice();
  for (const source of imported) {
    const i = next.findIndex(run => run.runNumber === source.runNumber);
    if (i < 0) { next.push(source); continue; }
    const target = next[i];
    if (target.customRunName !== source.customRunName) {
      throw new Error(`Sample group ${source.runNumber} has a different name in the current survey. Choose Replace or correct the workbook group number/name.`);
    }
    const passes = target.passes.slice();
    for (const incoming of source.passes) {
      const p = passes.findIndex(pass => pass.passNumber === incoming.passNumber);
      if (p < 0) { passes.push(incoming); continue; }
      const old = passes[p];
      if (!incoming.mussels.length && old.mussels.some(rowHasData)) {
        throw new Error(`Sample group ${source.runNumber}, pass ${incoming.passNumber}: import says No Specimen but the existing pass contains observations.`);
      }
      if (old.effort !== null && incoming.effort !== null && old.effort !== incoming.effort) {
        throw new Error(`Sample group ${source.runNumber}, pass ${incoming.passNumber}: Run Effort differs. No rows imported.`);
      }
      passes[p] = { ...old, effort: old.effort ?? incoming.effort, mussels: [...old.mussels, ...incoming.mussels] };
    }
    next[i] = { ...target, passes };
  }
  return next;
}
