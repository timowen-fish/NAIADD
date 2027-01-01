import test from "node:test";
import assert from "node:assert/strict";
import { collectorTotal, personHours } from "../src/services/surveyEffortModel.ts";
import { DIMENSION_FIELDS, measurementValue, measurementSummary, hasUnresolvedLegacyMeasurement, hasMeasurementData, validateSpecimenDetails, joinFlatChoices, splitFlatChoices } from "../src/services/specimenDetailsModel.ts";
import { emptyMusselRow, updateMusselField, fillMusselColumn, nextMussel, hydrateMusselRuns, serializeMusselRuns, musselCellValue } from "../src/services/musselEntryModel.ts";
import { parseMusselSpreadsheet, TEMPLATE_HEADERS, IMPORT_HEADERS } from "../src/services/musselSpreadsheet.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";

const measures={TotalLength:"46.3",CarapaceLength:"30.2",TotalWidth:"25.8",TotalDepth:"17.4"};
const specimen=()=>({...emptyMusselRow(),ScientificName:"Elliptio complanata",BOVA:"060025",Quantity:1,Condition:"Live"});
test("actual crew size defaults to the named roster but includes unnamed collectors and drives person-hours",()=>{
  assert.equal(collectorTotal(null,3),3);
  assert.equal(collectorTotal("",3),3);
  assert.equal(collectorTotal("7",3),7);
  assert.equal(personHours("2.25",collectorTotal("7",3)),15.75);
  assert.equal(personHours("0",7),0);
  assert.equal(personHours("",7),null);
  for(const invalid of ["2","-1","3.5","Infinity","foo","0","1e9"]){
    assert.equal(collectorTotal(invalid,3),null);
  }
  assert.equal(personHours("2",null),null);
});
test("equipment multiple choices and legacy singles roundtrip as flat strings",()=>{
  const values=["Quadrat","SCUBA Gear","Custom; equipment","Dip Net"];
  assert.deepEqual(splitFlatChoices(joinFlatChoices(values),values),values);
  assert.deepEqual(splitFlatChoices("Aquascope",["Aquascope","Viewscope"]),["Aquascope"]);
});
test("four independent dimensions are stored on one row; editing or clearing one does not change the others",()=>{
  let rows=[specimen()];
  for(const key of DIMENSION_FIELDS)rows=updateMusselField(rows,0,key,measures[key]);
  assert.deepEqual(Object.fromEntries(DIMENSION_FIELDS.map(key=>[key,rows[0][key]])),measures);
  assert.equal(rows[0].Size,measures.TotalLength);
  assert.equal(rows[0].MeasurementType,"Total length");
  const cleared=updateMusselField(rows,0,"TotalLength","");
  assert.equal(cleared[0].Size,"");
  assert.equal(measurementValue(cleared[0],"TotalLength"),"");
  for(const key of ["CarapaceLength","TotalWidth","TotalDepth"])assert.equal(cleared[0][key],measures[key]);
  assert.equal(nextMussel(rows,true).rows[1].TotalWidth,undefined);
});
test("recognized historical typed size appears in the correct dimension without guessing untyped or conflicting size",()=>{
  const typed={...specimen(),Size:"40.2",MeasurementType:"Total width",SpecimenTaxa:"legacy"};
  assert.equal(measurementValue(typed,"TotalWidth"),"40.2");
  assert.equal(measurementValue(typed,"TotalLength"),"");
  assert.equal(hasUnresolvedLegacyMeasurement(typed),false);
  assert.equal(hasMeasurementData(typed),true);
  assert.equal(hasUnresolvedLegacyMeasurement({...specimen(),Size:"12–18"}),true);
  assert.match(measurementSummary({...specimen(),Size:"12–18"}),/Legacy measurement.*12–18/);
  const conflict={...typed,TotalWidth:"41"};
  assert.equal(hasUnresolvedLegacyMeasurement(conflict),true);
  const edited=updateMusselField([conflict],0,"TotalWidth","42")[0];
  assert.equal(edited.Size,"40.2");assert.equal(edited.TotalWidth,"42");assert.equal(edited.SpecimenTaxa,"legacy");
  assert.equal(updateMusselField([typed],0,"TotalWidth","43")[0].Size,"43");
});
test("fill uses a classified legacy measurement, affects one measurement only, and keeps row counts",()=>{
  const rows=[{...specimen(),Size:"25",MeasurementType:"Total depth"}, {...specimen(),...measures,SpecimenNotes:"retain"}];
  const filled=fillMusselColumn(rows,0,1,"TotalDepth");
  assert.equal(musselCellValue(filled[0],"TotalDepth"),"25");
  assert.equal(filled[1].TotalDepth,"25");assert.equal(filled[1].TotalLength,measures.TotalLength);
  assert.equal(filled[1].TotalWidth,measures.TotalWidth);assert.equal(filled[1].SpecimenNotes,"retain");
  assert.equal(filled.length,2);
});
test("new spreadsheet template has separate fields and accepts older headers without discarding historical data",()=>{
  for(const key of DIMENSION_FIELDS)assert.ok(TEMPLATE_HEADERS.includes(key));
  for(const key of ["Size","MeasurementType","SpecimenTaxa"]){
    assert.ok(IMPORT_HEADERS.includes(key));assert.ok(!TEMPLATE_HEADERS.includes(key));
  }
  const legacy=parseMusselSpreadsheet([["ScientificName","Quantity","Size","MeasurementType","SpecimenTaxa"],["Elliptio complanata",1,"14.5","Carapace length","Legacy"]]).rows[0];
  assert.equal(measurementValue(legacy,"CarapaceLength"),"14.5");assert.equal(legacy.SpecimenTaxa,"Legacy");
  const newRow=parseMusselSpreadsheet([["ScientificName","Quantity","Total Length (mm)","Carapace length (mm)","Total Width (mm)","Total Depth (mm)"],["Elliptio complanata",1,...DIMENSION_FIELDS.map(key=>measures[key])]]).rows[0];
  for(const key of DIMENSION_FIELDS)assert.equal(newRow[key],measures[key]);
  assert.equal(newRow.Size,measures.TotalLength);
  assert.throws(()=>parseMusselSpreadsheet([["ScientificName","Quantity","TotalWidth"],["Elliptio complanata",1,"oops"]]),/Total width.*number/);
  assert.throws(()=>parseMusselSpreadsheet([["ScientificName","Quantity","TotalDepth"],["No Specimen",0,"10"]]),/cannot contain specimen details/);
  assert.equal(validateSpecimenDetails({...specimen(),TotalDepth:"-2"}),"Total depth (mm) must be a nonnegative number.");
});
test("four dimensions, independent crew count and equipment survive 1,000-row JSON recovery across all specimen form types",()=>{
  const stamp="2026-12-31T00:00:00Z", ownerUid="fixture";
  const entries=Array.from({length:1000},(_,i)=>({...specimen(),...measures,TotalLength:String(i+1),Size:String(i+1),MeasurementType:"Total length",RunN:1,SamplePass:1}));
  const survey={Collectors:"A, B",NumberOfCollectors:5,TotalTime:2,TotalPersonHours:10,Equipment:joinFlatChoices(["Quadrat","Snorkel Gear"])};
  for(const type of ["standard_mussel","quads","musselrama"]){
    const draft={id:"draft",collectionId:"C-1",ownerUid,recordKind:"survey",currentStep:"review",location:null,survey,specimenFormType:type,specimens:serializeMusselRuns(hydrateMusselRuns(entries),"SITE"),createdAt:stamp,updatedAt:stamp,version:1};
    const restored=parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(draft))),ownerUid);
    assert.deepEqual(restored.survey,survey);
    const records=serializeMusselRuns(hydrateMusselRuns(restored.specimens),"SITE");
    assert.equal(records.length,1000);
    for(const [i,row] of records.entries()){
      assert.equal(row.TotalLength,String(i+1));
      for(const key of ["CarapaceLength","TotalWidth","TotalDepth"])assert.equal(row[key],measures[key]);
    }
  }
});
