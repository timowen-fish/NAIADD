// Namespaced flat observation fields: do not overwrite survey-wide Taxa,
// SamplingMethod, IdentifiedBy, StorageLocation, HabitatNotes or comments.
export const SPECIMEN_DETAIL_FIELDS = [
  "SpecimenTaxa", "SpecimenHabitat", "SpecimenMethod", "SpecimenReproduction",
  "SpecimenIdentifiedBy", "SpecimenStorageLocation", "SpecimenTagged",
  "SpecimenSurveyScore", "MeasurementClass", "MeasurementType", "MeasurementNotes",
  "TotalLength", "CarapaceLength", "TotalWidth", "TotalDepth",
] as const;
export type SpecimenDetailField = typeof SPECIMEN_DETAIL_FIELDS[number];
export type SpecimenDetails = Partial<Record<SpecimenDetailField, string>>;
export const SPECIMEN_DETAIL_LABELS: Record<SpecimenDetailField,string> = {
  SpecimenTaxa:"Taxon category (legacy)", SpecimenHabitat:"Observation habitat",
  SpecimenMethod:"Collection method", SpecimenReproduction:"Reproduction / life stage",
  SpecimenIdentifiedBy:"Identified by", SpecimenStorageLocation:"Voucher / storage location",
  SpecimenTagged:"Tagged", SpecimenSurveyScore:"Survey score",
  MeasurementClass:"Measurement condition / class", MeasurementType:"Legacy measurement type",
  MeasurementNotes:"Measurement notes",
  TotalLength:"Total length (mm)", CarapaceLength:"Carapace length (mm)",
  TotalWidth:"Total width (mm)", TotalDepth:"Total depth (mm)",
};

export const REPRODUCTION_OPTIONS = ["Juveniles present","No juveniles","Gravid","Non-gravid","Subadult","Female","Male I","Male II","N/A"];
export const MEASUREMENT_CLASSES = ["Live","Shell","Female","Male I","Male II","Juvenile"];
export const DIMENSION_FIELDS = ["TotalLength","CarapaceLength","TotalWidth","TotalDepth"] as const;
export type DimensionField = typeof DIMENSION_FIELDS[number];
const dimensionTypes: Record<DimensionField,string> = {
  TotalLength:"Total length", CarapaceLength:"Carapace length", TotalWidth:"Total width", TotalDepth:"Total depth",
};
export function isDimensionField(key:string):key is DimensionField {
  return (DIMENSION_FIELDS as readonly string[]).includes(key);
}
const measurementText=(value:unknown)=>String(value??"");
export function legacyDimension(type:unknown):DimensionField|undefined {
  const key=measurementText(type).trim().toLowerCase().replace(/[^a-z]/g,"");
  return DIMENSION_FIELDS.find(field=>field.toLowerCase()===key||field.toLowerCase()+"mm"===key);
}
// Old typed Size values are shown in their matching column without a destructive
// migration. New explicit dimensions take precedence; an old conflicting or
// unclassified value remains separately visible and saved.
export function measurementValue(row:Record<string,unknown>, field:DimensionField):string {
  const explicit=measurementText(row[field]);
  return explicit.trim()?explicit:legacyDimension(row.MeasurementType)===field?measurementText(row.Size):"";
}
export function hasUnresolvedLegacyMeasurement(row:Record<string,unknown>):boolean {
  const size=measurementText(row.Size).trim(),type=measurementText(row.MeasurementType).trim();
  if(!size&&!type)return false;
  if(!size)return !!type;
  const key=legacyDimension(type);
  if(!key)return true;
  const explicit=measurementText(row[key]).trim();
  return !!explicit&&explicit!==size;
}
export function hasMeasurementData(row:Record<string,unknown>):boolean {
  return !!measurementText(row.Size).trim()||!!measurementText(row.MeasurementType).trim()||
    ["MeasurementClass","MeasurementNotes",...DIMENSION_FIELDS].some(field=>!!measurementText(row[field]).trim());
}
// When editing a dimension that was originally represented as Size/type,
// update that same historical field if it isn't an independent conflicting
// value. A new total length also supplies the legacy Size expected by older
// exports, never a width or depth. Do not infer a dimension from untyped Size.
export function dimensionEdit(row:Record<string,unknown>, field:DimensionField, value:string):Record<string,string> {
  const patch:Record<string,string>={[field]:value};
  const legacy=measurementText(row.Size), type=measurementText(row.MeasurementType);
  const explicit=measurementText(row[field]);
  if((legacyDimension(type)===field&&(!explicit.trim()||explicit.trim()===legacy.trim()))||
     (field==="TotalLength"&&!legacy.trim()&&!type.trim())){
    patch.Size=value;
    patch.MeasurementType=value.trim()?dimensionTypes[field]:"";
  }
  return patch;
}
export function measurementSummary(row:Record<string,unknown>):string {
  const parts=DIMENSION_FIELDS.flatMap(field=>{
    const value=measurementValue(row,field);
    return value.trim()?[SPECIMEN_DETAIL_LABELS[field]+": "+value]:[];
  });
  if(hasUnresolvedLegacyMeasurement(row)){
    const size=measurementText(row.Size),type=measurementText(row.MeasurementType);
    parts.push("Legacy measurement"+(type.trim()?" ("+type+")":" (unclassified)")+(size.trim()?": "+size:""));
  }
  return parts.join(" · ");
}
export const TAG_STATUS_OPTIONS = ["Yes","No","Unknown"];

export function extractSpecimenDetails(row: Record<string,unknown>): SpecimenDetails {
  const result: SpecimenDetails = {};
  for (const key of SPECIMEN_DETAIL_FIELDS) {
    if (row[key] !== undefined && row[key] !== null) result[key] = String(row[key]);
  }
  return result;
}
export function filledSpecimenDetails(row: Record<string,unknown>) {
  return SPECIMEN_DETAIL_FIELDS.filter(key => String(row[key] ?? "").trim() !== "");
}
export function specimenDetailsSummary(row: Record<string,unknown>, includeMeasurements=true): string {
  const biological=filledSpecimenDetails(row).filter(key=>!isDimensionField(key)&&key!=="MeasurementType")
    .map(key=>SPECIMEN_DETAIL_LABELS[key]+": "+String(row[key]));
  const measurements=includeMeasurements?measurementSummary(row):"";
  return [...(measurements?[measurements]:[]),...biological].join(" · ");
}
export function validateSpecimenDetails(row: Record<string,unknown>): string | null {
  const score = String(row.SpecimenSurveyScore ?? "").trim();
  if (score && !Number.isFinite(Number(score))) return "Survey score must be numeric.";
  for(const key of DIMENSION_FIELDS){
    const raw=measurementText(row[key]).trim();
    if(raw&&(!Number.isFinite(Number(raw))||Number(raw)<0))
      return SPECIMEN_DETAIL_LABELS[key]+" must be a nonnegative number.";
  }
  return null;
}

// Store multiselects as a single flat string. Quote tokens containing separators
// or quotes so table values containing semicolons round-trip without ambiguity.
export function joinFlatChoices(values: readonly string[]): string {
  return [...new Set(values.map(v=>v.trim()).filter(Boolean))]
    .map(v=>/[;"]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v).join("; ");
}
export function splitFlatChoices(value: string, options: readonly string[] = []): string[] {
  if (!value.trim()) return [];
  if (options.includes(value)) return [value];
  if (!value.includes(";") && !value.startsWith('"')) {
    const comma = value.split(/,\s*/);
    return comma.length>1 && comma.every(v=>options.includes(v)) ? comma : [value];
  }
  const result: string[] = [];
  let token = "", quoted = false;
  for (let i=0;i<value.length;i++) {
    const char=value[i];
    if (char === '"' && quoted && value[i+1] === '"') {token+='"';i++;continue;}
    if (char === '"' && (quoted || !token.trim())) {quoted=!quoted;continue;}
    if (char === ";" && !quoted) {if(token.trim())result.push(token.trim());token="";continue;}
    token+=char;
  }
  if (quoted) return [value]; // malformed/legacy text: retain rather than drop
  if (token.trim()) result.push(token.trim());
  return [...new Set(result)];
}
export function unionChoices(...lists: (readonly string[] | undefined)[]): string[] {
  const seen=new Map<string,string>();
  for(const list of lists) for(const item of list??[]) {
    const label=item.trim();
    if(label && !seen.has(label.toLowerCase())) seen.set(label.toLowerCase(),label);
  }
  return [...seen.values()].sort((a,b)=>a.localeCompare(b,undefined,{sensitivity:"base"}));
}

// A spreadsheet may not silently create unregistered species or overwrite a
// mismatching BOVA. Numerical codes compare without leading zero differences;
// the supplied representation is retained if it identifies the same species.
type SpeciesReference = {ScientificName:string;BOVA?:string|number|null};
export function reconcileImportedSpecies<T extends {ScientificName?:string;BOVA?:string}>(
  rows: readonly T[], reference:readonly SpeciesReference[],
): T[] {
  const index=new Map<string,SpeciesReference[]>();
  for(const record of reference){
    const key=record.ScientificName.trim().toLowerCase();
    if(key)index.set(key,[...(index.get(key)??[]),record]);
  }
  const normalizeCode=(value:unknown)=>String(value??"").trim().replace(/^0+(?=\d+$)/,"");
  return rows.map((row,i)=>{
    const name=String(row.ScientificName??"").trim();
    if(["no specimen","nofish"].includes(name.toLowerCase()))return {...row};
    if(!reference.length)throw new Error("Species reference table is unavailable. Reopen the import after loading the reference data; existing rows are unchanged.");
    const matches=index.get(name.toLowerCase())??[];
    if(!matches.length)throw new Error(`Spreadsheet observation ${i+1}: "${name}" is not in the NAIADD species table. Correct the name or update Reference Data before importing.`);
    const code=String(row.BOVA??"").trim();
    const candidates=code?matches.filter(m=>normalizeCode(m.BOVA)===normalizeCode(code)):matches;
    const codes=new Set(candidates.map(m=>normalizeCode(m.BOVA)));
    if(!candidates.length)throw new Error(`Spreadsheet observation ${i+1}: BOVA ${code} does not match "${name}" in the NAIADD species table.`);
    if(codes.size>1)throw new Error(`Spreadsheet observation ${i+1}: "${name}" has more than one BOVA in the reference table. Supply its BOVA code.`);
    return {...row,ScientificName:candidates[0].ScientificName,BOVA:code||String(candidates[0].BOVA??"")};
  });
}
