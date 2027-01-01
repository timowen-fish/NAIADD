import test from "node:test";
import assert from "node:assert/strict";
import {
  applySelectedLocation, assertSurveyDeliveryRoute, historicalReleaseSites, isReleaseDraft, makeReleaseBatch,
  projectReleaseRows, recordKindOf, releaseCount, releaseTotal, releaseSpeciesCount,
  validRecordKind, validateReleaseDraft, validateReleaseBatch, validReleaseDate,
} from "../src/services/releaseEntryModel.ts";
import { createSurveyFile, parseSurveyFile } from "../src/services/surveyFileService.ts";
import { emptySurveyState,mergeSurveyStates } from "../src/services/surveyStateMerge.ts";
import { createCommitBody } from "../src/services/submissionDeliveryModel.ts";

const uid="fixture-owner",stamp="2026-12-29T12:00:00.000Z";
const location={SiteID:"SITE-7",SiteName:"Release Test",Waterbody:"Fixture River",LatitudeDD:37.1,LongitudeDD:-78.2,DownstreamLat:37.1,DownstreamLong:-78.2,County:"Fixture",State:"Virginia",RiverBasin:"Fixture Basin",EntryMode:"existing"};
const fresh=(id="fresh")=>({id,collectionId:"COLL-"+id,ownerUid:uid,currentStep:"location",location:null,survey:null,specimenFormType:null,specimens:[],createdAt:stamp,updatedAt:stamp,version:1});
function release(){
  const session=applySelectedLocation(fresh(),()=>fresh("other"),"release",location);
  const batch={...makeReleaseBatch(),"Scientific Name":"Elliptio complanata","Common Name":"Eastern Elliptio",BOVA:"060032","Release Count":"15000","Release Type":"Tagged","Hatchery Name":"Test hatchery","Batch Number":"B-1","Release Mussel Condition":"Live","Release Age":"6–12 months","Release Average Size (mm)":"12–18","R Tag Type 1":"Laser Engrave","R Tag 1- Details":"A001–A025","Broodstock River":"Fixture creek","Broodstock Count":"0","Host Sci Name":"Fixture fish","Host Count":"12","Host Comments":"Test note"};
  return {...session,currentStep:"review",survey:{"Release Date":"2026-12-29","Release Crew":"Fixture crew","Affiliated Projects":"Test Project","Release Method":"Broadcast"},specimens:[batch]};
}
test("legacy survey draft remains survey; explicit release selection never converts existing observations",()=>{
  const old={...fresh("legacy"),location,survey:{Survey_Date:"2026-12-28"},specimenFormType:"quads",specimens:[{ScientificName:"Test",Quantity:8}]};
  assert.equal(recordKindOf(old),"survey");
  assert.equal(validRecordKind(old),true);
  const selected=applySelectedLocation(old,()=>fresh("release"),"release",location);
  assert.equal(selected.id,"release");
  assert.equal(selected.recordKind,"release");
  assert.equal(selected.specimenFormType,"release_batch");
  assert.deepEqual(selected.specimens,[]);
  assert.equal(selected.survey,null);
  assert.equal(old.specimens[0].Quantity,8);
});
test("switching back to survey creates a distinct draft and returned corrections cannot switch destinations",()=>{
  const old=release(), selected=applySelectedLocation(old,()=>fresh("survey"),"survey",location);
  assert.equal(selected.id,"survey"); assert.equal(selected.specimenFormType,null);assert.equal(selected.specimens.length,0);
  assert.equal(old.specimens.length,1);
  const correction={...fresh(),specimenFormType:"quads",returnedSubmission:{submissionId:"old",revision:1,returnedAt:stamp,reason:"Fix",returnedBy:"DBA"}};
  assert.throws(()=>applySelectedLocation(correction,()=>fresh(),"release",location),/returned survey/);
});
test("editing the location within a release retains its date, all batches and ID",()=>{
  const old=release();
  const next=applySelectedLocation(old,()=>{throw new Error("Must not allocate a new draft");},"release",{...location,SiteName:"Changed"});
  assert.equal(next.id,old.id); assert.equal(next.location.SiteName,"Changed");assert.equal(next.survey,old.survey);assert.equal(next.specimens,old.specimens);
});
test("release counts are positive safe integers and age, tags, provenance remain lossless",()=>{
  for(const v of ["",0,-1,1.2,"1.0","-2","1e3","9,000","9007199254740993"])assert.equal(releaseCount(v),null);
  assert.equal(releaseCount("15000"),15000);
  const old=release();assert.deepEqual(validateReleaseDraft(old),[]);
  assert.equal(releaseTotal(old.specimens),15000);
  assert.equal(releaseSpeciesCount(old.specimens),1);
  const projected=projectReleaseRows(old);
  assert.equal(projected.recordKind,"release");
  const row=projected.rows[0];
  assert.equal(row["Release Count"],15000);
  assert.equal(row["Release River"],location.Waterbody);
  assert.equal(row["Release Latitude - DS Limit"],37.1);
  assert.equal(row["Release Age"],"6–12 months");
  assert.equal(row["Release Average Size (mm)"],"12–18");
  assert.equal(row["R Tag 1- Details"],"A001–A025");
  assert.equal(row["Host Sci Name"],"Fixture fish");
  assert.equal(row["Broodstock Count"],0);
  assert.equal(row.BOVA,"060032");
  assert.equal(row["Release Event"],undefined);
  assert.equal(row.FlatRowID,undefined);
});
test("different release batches preserve distinct details and shared event fields, including per-batch overrides",()=>{
  const s=release();s.specimens.push({...s.specimens[0],ReleaseBatchID:crypto.randomUUID(),"Release Count":"400","Release Method":"Hand placement","Batch Number":"B-2","Scientific Name":"Lampsilis pectorosa"});
  assert.deepEqual(validateReleaseDraft(s),[]);
  assert.equal(releaseTotal(s.specimens),15400);
  assert.equal(releaseSpeciesCount(s.specimens),2);
  const {rows}=projectReleaseRows(s);
  assert.equal(rows[0]["Release Method"],"Broadcast");
  assert.equal(rows[1]["Release Method"],"Hand placement");
  assert.equal(rows[0]["Release Date"],rows[1]["Release Date"]);
  assert.notEqual(rows[0].LocalReleaseBatchID,rows[1].LocalReleaseBatchID);
});
test("blank, invalid dates, missing species/type/hatchery, invalid coordinates and duplicate batch IDs cannot validate",()=>{
  assert.equal(validReleaseDate("2026-02-30"),false);assert.equal(validReleaseDate("2024-02-29"),true);
  const s=release();s.survey["Release Date"]="2026-02-30";s.specimens[0]["Release Count"]="-3";
  s.specimens[0]["Release Type"]="invented";s.specimens[0]["Scientific Name"]="";s.specimens[0]["Hatchery Name"]="";
  s.specimens[0]["Host Latitude"]="37";s.specimens.push({...s.specimens[0]});
  assert.ok(validateReleaseDraft(s).length>=6);
  assert.throws(()=>projectReleaseRows(s));
  assert.ok(validateReleaseBatch(makeReleaseBatch(),0).length>=3);
});
test("portable release JSON is distinct, recovers all batches and rejects route or owner tampering",()=>{
  const s=release();
  s.specimens=Array.from({length:5000},(_,i)=>({...s.specimens[0],ReleaseBatchID:`lot-${i}`,"Batch Number":`B-${i}`,"Release Count":String(i+1)}));
  const portable=createSurveyFile(s);
  assert.equal(portable.format,"NAIADD_RELEASE_FILE");
  assert.deepEqual(parseSurveyFile(JSON.parse(JSON.stringify(portable)),uid),s);
  assert.deepEqual(parseSurveyFile(s,uid),s);
  assert.throws(()=>parseSurveyFile(portable,"foreign"),/another account/);
  assert.throws(()=>parseSurveyFile({...portable,format:"NAIADD_SURVEY_FILE"},uid),/database type/);
  assert.throws(()=>parseSurveyFile({...portable,session:{...s,recordKind:"survey"}},uid),/database type/);
  assert.throws(()=>parseSurveyFile({...portable,session:{...s,specimenFormType:"quads"}},uid),/database type/);
});
test("release and survey drafts coexist through durable state merge",()=>{
  const s=release(), survey={...fresh("separate"),location,survey:{Survey_Date:"2026-12-29"},specimenFormType:"quads",specimens:[{ScientificName:"Test",Quantity:1}]};
  const state=mergeSurveyStates(uid,emptySurveyState(),{drafts:[survey,s],activeSession:s,activeUpdatedAt:s.updatedAt,deletedDrafts:{}});
  assert.equal(state.drafts.length,2);
  assert.ok(isReleaseDraft(state.activeSession));
  assert.equal(state.drafts.find(x=>x.id===survey.id).specimens[0].Quantity,1);
  assert.equal(state.drafts.find(x=>x.id===s.id).specimens[0]["Release Count"],"15000");
});
test("survey submission boundaries reject a valid release or a disguised release; legacy survey still permitted",()=>{
  const s=release();
  assert.throws(()=>assertSurveyDeliveryRoute(s),/Survey Database/);
  assert.throws(()=>assertSurveyDeliveryRoute({...s,recordKind:"survey",specimenFormType:"standard_mussel"}),/Survey Database/);
  assert.throws(()=>assertSurveyDeliveryRoute({...s,recordKind:"survey",specimenFormType:"standard_mussel",specimens:[]}),/Survey Database/);
  assert.doesNotThrow(()=>assertSurveyDeliveryRoute({...fresh(),specimenFormType:"quads",specimens:[{ScientificName:"Test",Quantity:2}]}));
  const sub={metadata:{submissionId:"SUB_NAIADD_"+"a".repeat(64),specimenFormType:"release_batch"},payload:{specimens:s.specimens}};
  assert.throws(()=>createCommitBody("demo",sub),/Release data/);
});
test("historical release sites deduplicate by stable real location and skip invalid or unnamed points",()=>{
  const raw={"Release Site Location":"Test site","Release River":"Test river","Release County":"Test county","Release Drainage":"Test basin","Release State":"Virginia","Release Latitude - US Limit":37.2,"Release Longitude - US Limit":-78.3};
  const valid={raw,latitude:37.1,longitude:-78.2};
  const rows=[valid,{...valid,raw:{...raw,"Release Count":100}}, {...valid,latitude:0}, {...valid,raw:{...raw,"Release Site Location":""}}, {...valid,latitude:37.3}];
  const sites=historicalReleaseSites(rows);
  assert.equal(sites.length,2);assert.notEqual(sites[0].SiteID,sites[1].SiteID);
  assert.equal(historicalReleaseSites([valid])[0].SiteID,sites[0].SiteID);
  assert.equal(sites[0].Waterbody,"Test river");assert.equal(sites[0].UpstreamLat,37.2);assert.equal(sites[0].UpstreamLong,-78.3);
});


test("each required batch field is independently enforced, including translocations and whitespace",()=>{
  const keys=["Hatchery Name","Batch Number","Release Mussel Condition"];
  for(const type of ["Tagged","Translocated"]){
    const valid={...release().specimens[0],"Release Type":type};
    assert.deepEqual(validateReleaseBatch(valid,0),[]);
    for(const key of keys){
      const incomplete={...valid,[key]:"  "};
      assert.ok(validateReleaseBatch(incomplete,0).some(e=>e.field==="specimens.0."+key));
      const draft={...release(),specimens:[incomplete]};
      assert.throws(()=>projectReleaseRows(draft));
      assert.deepEqual(parseSurveyFile(createSurveyFile(draft),uid),draft);
    }
  }
});
