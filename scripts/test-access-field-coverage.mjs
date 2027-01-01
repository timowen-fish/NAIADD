import test from "node:test";
import assert from "node:assert/strict";
import { ACCESS_HOST_SPECIES, ACCESS_RELEASE_PROJECTS, ACCESS_RELEASE_TAG_TYPES } from "../src/services/accessReleaseLookups.ts";
import { TAG_TYPES, RELEASE_BATCH_FIELDS, RELEASE_EVENT_FIELDS, projectReleaseRows, makeReleaseBatch } from "../src/services/releaseEntryModel.ts";
import { SPECIMEN_DETAIL_FIELDS, joinFlatChoices, splitFlatChoices, reconcileImportedSpecies, validateSpecimenDetails } from "../src/services/specimenDetailsModel.ts";
import { MUSSEL_FIELDS, MUSSEL_GRID_FIELDS, MUSSEL_MEASUREMENT_FIELDS, MUSSEL_LEGACY_MEASUREMENT_FIELDS, visibleMusselFields, emptyMusselRow, hydrateMusselRuns, serializeMusselRuns, nextMussel, rowHasData, fillMusselColumn } from "../src/services/musselEntryModel.ts";
import { IMPORT_HEADERS, parseMusselSpreadsheet } from "../src/services/musselSpreadsheet.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";
const details={
  SpecimenTaxa:"Mussel", SpecimenHabitat:"Run; Sand", SpecimenMethod:"Snorkel; Viewscope",
  SpecimenReproduction:"Gravid; Juveniles present", SpecimenIdentifiedBy:"A. Test; B. Test",
  SpecimenStorageLocation:joinFlatChoices(["Reference collection; shell","Other museum"]),
  SpecimenTagged:"Yes", SpecimenSurveyScore:"2.5", MeasurementClass:"Female",
  MeasurementType:"Total length", MeasurementNotes:"Measurement\nnotes",
  TotalLength:"27.5", CarapaceLength:"24.2", TotalWidth:"11.2", TotalDepth:"8.6",
};
const name="Elliptio complanata";
const base={...emptyMusselRow(),ScientificName:name,BOVA:"060032",Quantity:2,Size:"27.5",Condition:"Live",SexMaturity:"Female",SpecimenNotes:"Observation notes",...details};
const uid="fixture-user";
const stamp="2026-12-31T00:00:00Z";
function session(rows,type="standard_mussel"){
  return {id:"draft",collectionId:"COLL-1",ownerUid:uid,currentStep:"review",location:null,survey:null,recordKind:"survey",specimenFormType:type,specimens:rows,createdAt:stamp,updatedAt:stamp,version:1};
}
test("all Access survey observation and measurement fields have an optional flat field",()=>{
  assert.equal(SPECIMEN_DETAIL_FIELDS.length,15);
  for(const key of SPECIMEN_DETAIL_FIELDS)assert.ok(IMPORT_HEADERS.includes(key));
  assert.equal(rowHasData({...emptyMusselRow(),MeasurementNotes:"not lost"}),true);
  assert.equal(validateSpecimenDetails(base),null);
  assert.match(validateSpecimenDetails({...base,SpecimenSurveyScore:"not a number"}),/numeric/);
});
test("multi-field flat selections roundtrip literal separators and quotes",()=>{
  const choices=["J. Smith","Reference collection; shell",'Lab "A"'];
  assert.deepEqual(splitFlatChoices(joinFlatChoices(choices)),choices);
  assert.deepEqual(splitFlatChoices("J. Smith, T. Jones",["J. Smith","T. Jones"]),["J. Smith","T. Jones"]);
  assert.deepEqual(splitFlatChoices("Reference collection; shell",["Reference collection; shell"]),["Reference collection; shell"]);
});
test("managed species import preserves leading zeros and rejects unknown or conflicting species",()=>{
  const species=[{ScientificName:name,BOVA:"60032"}];
  assert.deepEqual(reconcileImportedSpecies([{ScientificName:name.toUpperCase(),BOVA:"060032"}],species),[{ScientificName:name,BOVA:"060032"}]);
  assert.equal(reconcileImportedSpecies([{ScientificName:name}],species)[0].BOVA,"60032");
  assert.throws(()=>reconcileImportedSpecies([{ScientificName:"Not in the table"}],species),/not in the NAIADD species table/);
  assert.throws(()=>reconcileImportedSpecies([{ScientificName:name,BOVA:"999"}],species),/does not match/);
  assert.throws(()=>reconcileImportedSpecies([{ScientificName:name}],[]),/unavailable/);
  assert.equal(reconcileImportedSpecies([{ScientificName:"No Specimen"}],[]).length,1);
});
test("all 15 optional fields survive each specimen form, spreadsheet import, draft reopening and JSON recovery",()=>{
  const headers=[...IMPORT_HEADERS];
  const matrix=[headers,...Array.from({length:1000},(_,i)=>headers.map(key=>({...base,RunN:1,SamplePass:1,RunEffort:15,CustomRunName:"A",Size:String(i+1)})[key]??""))];
  const parsed=parseMusselSpreadsheet(matrix,"SITE");
  for(const type of ["standard_mussel","quads","musselrama"]){
    const draft=session(serializeMusselRuns(hydrateMusselRuns(parsed.rows),"SITE"),type);
    const restored=parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(draft))),uid);
    const rows=serializeMusselRuns(hydrateMusselRuns(restored.specimens),"SITE");
    assert.equal(rows.length,1000);
    for(const [i,row] of rows.entries()){
      assert.equal(row.Quantity,2);
      assert.equal(row.Size,String(i+1));
      for(const key of SPECIMEN_DETAIL_FIELDS)assert.equal(row[key],details[key]);
    }
  }
});
test("next specimen never copies specimen-specific measurements, tags or provenance; fill leaves other fields intact",()=>{
  const next=nextMussel([base,emptyMusselRow()],true);
  assert.equal(next.rows[1].ScientificName,name);
  assert.equal(next.rows[1].MeasurementNotes,undefined);
  assert.equal(next.rows[1].SpecimenTagged,undefined);
  const filled=fillMusselColumn([base,{...emptyMusselRow(),MeasurementNotes:"independent"}],0,1,"SpecimenHabitat");
  assert.equal(filled[1].SpecimenHabitat,details.SpecimenHabitat);
  assert.equal(filled[1].MeasurementNotes,"independent");
});
test("Access release lookup tables preserve 437 distinct host species, 42 projects and all 15 tag types",()=>{
  assert.equal(ACCESS_HOST_SPECIES.length,437);
  assert.equal(new Set(ACCESS_HOST_SPECIES.map(r=>r.ScientificName.toLowerCase())).size,437);
  assert.equal(ACCESS_RELEASE_PROJECTS.length,42);
  assert.equal(ACCESS_RELEASE_TAG_TYPES.length,15);
  assert.deepEqual(TAG_TYPES,ACCESS_RELEASE_TAG_TYPES);
});
test("one release batch retains multiselect event fields, source fish names and every provenance field in flat staging",()=>{
  const location={SiteID:"SITE",SiteName:"Fixture",Waterbody:"River",DownstreamLat:37,DownstreamLong:-78,LatitudeDD:37,LongitudeDD:-78};
  const event=Object.fromEntries(RELEASE_EVENT_FIELDS.map(field=>[field,"Test "+field]));
  event["Release Date"]="2026-12-31";event["Release Crew"]=joinFlatChoices(["First","Second"]);
  const batch={...makeReleaseBatch(),...Object.fromEntries(RELEASE_BATCH_FIELDS.map(field=>[field,"Test "+field]))};
  Object.assign(batch,{"Scientific Name":name,"Release Count":"123","Release Type":"Tagged","Hatchery Name":"Fixture", "Broodstock Count":"0","Host Count":"25","Broodstock Collection Date":"2026-12-30","Host Collection Date":"2026-12-30","Broodstock Latitude":"37","Broodstock Longitude":"-78","Host Latitude":"37","Host Longitude":"-78","Host Sci Name":ACCESS_HOST_SPECIES[0].ScientificName,"Host Com Name":ACCESS_HOST_SPECIES[0].CommonName,"R Tag Type 1":TAG_TYPES[0]});
  const original={...session([batch],"release_batch"),recordKind:"release",location,survey:event};
  const restored=parseSurveyFile(JSON.parse(JSON.stringify(createSurveyFile(original))),uid);
  const row=projectReleaseRows(restored).rows[0];
  for(const field of RELEASE_EVENT_FIELDS)assert.ok(Object.hasOwn(row,field),field);
  for(const field of RELEASE_BATCH_FIELDS)assert.ok(Object.hasOwn(row,field),field);
  assert.equal(row["Release Count"],123);
  assert.equal(row["Host Count"],25);
  assert.equal(row["Host Sci Name"],batch["Host Sci Name"]);
  assert.equal(row["Release Crew"],event["Release Crew"]);
});


test("base columns hide taxon and measurement fields; enabled group exposes every retained entry field exactly once",()=>{
  assert.equal(new Set(MUSSEL_GRID_FIELDS).size,MUSSEL_GRID_FIELDS.length);
  assert.deepEqual(MUSSEL_GRID_FIELDS.slice(0,3),["ScientificName","Quantity","Condition"]);
  assert.ok(!MUSSEL_GRID_FIELDS.includes("SpecimenTaxa"));
  assert.ok(!MUSSEL_GRID_FIELDS.includes("Size"));
  assert.ok(!MUSSEL_GRID_FIELDS.includes("MeasurementType"));
  const expanded=visibleMusselFields(MUSSEL_GRID_FIELDS,true,true);
  assert.deepEqual(expanded.slice(3,3+MUSSEL_MEASUREMENT_FIELDS.length),MUSSEL_MEASUREMENT_FIELDS);
  assert.deepEqual([...expanded].sort(),MUSSEL_FIELDS.filter(key=>key!=="SpecimenTaxa").sort());
  assert.deepEqual(visibleMusselFields(MUSSEL_GRID_FIELDS,false,true),MUSSEL_GRID_FIELDS);
  assert.ok(MUSSEL_LEGACY_MEASUREMENT_FIELDS.every(key=>!visibleMusselFields(MUSSEL_GRID_FIELDS,true,false).includes(key)));
});
test("column fill ignores unrecorded optional values and retains existing measurements",()=>{
  const rows=[{...emptyMusselRow(),ScientificName:name},{...base}];
  assert.equal(fillMusselColumn(rows,0,1,"MeasurementType"),rows);
  const filled=fillMusselColumn([{...rows[0],SpecimenHabitat:"Run; Gravel"},rows[1]],0,1,"SpecimenHabitat");
  assert.equal(filled[1].SpecimenHabitat,"Run; Gravel");
  assert.equal(filled[1].MeasurementType,base.MeasurementType);
  assert.equal(filled[1].MeasurementNotes,base.MeasurementNotes);
});
