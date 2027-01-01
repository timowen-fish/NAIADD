import test from "node:test";
import assert from "node:assert/strict";
import { readCoherentDashboard } from "../src/services/dashboardReadModel.ts";
import { buildReleaseDashboardAnalytics } from "../src/services/releaseDashboardModel.ts";

test("dashboard waits for both datasets, including a slower release read",async()=>{
  let finishRelease;
  let finished=false;
  const pending=readCoherentDashboard(()=>"r1",async()=>["survey"],()=>new Promise(resolve=>{finishRelease=resolve;})).then(data=>{finished=true;return data;});
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(finished,false);
  finishRelease(["release"]);
  const result=await pending;
  assert.deepEqual(result.survey,{status:"fulfilled",value:["survey"]});
  assert.deepEqual(result.release,{status:"fulfilled",value:["release"]});
});
test("dashboard does not mix old survey metrics with newly committed release data",async()=>{
  let revision="old",surveyReads=0,releaseReads=0;
  const result=await readCoherentDashboard(()=>revision,async()=>{surveyReads++;return revision;},async()=>{releaseReads++;revision="new";return revision;});
  assert.equal(surveyReads,2);assert.equal(releaseReads,2);
  assert.equal(result.revision,"new");
  assert.deepEqual(result.survey,{status:"fulfilled",value:"new"});
  assert.deepEqual(result.release,{status:"fulfilled",value:"new"});
});
test("a failed release read reports failure without losing the independently readable survey data",async()=>{
  const result=await readCoherentDashboard(()=>"r1",async()=>["survey"],async()=>{throw new Error("release read failed");});
  assert.equal(result.survey.status,"fulfilled");
  assert.equal(result.release.status,"rejected");
  assert.match(result.release.reason.message,/release read failed/);
});
test("multiple release batches share one event but all individual counts are preserved",()=>{
  const first={FlatRowID:"batch1","Release Event":"event1","Scientific Name":"Species A","Release Count":100};
  const second={FlatRowID:"batch2","Release Event":"event1","ScientificName":"Species B","Release Count":300};
  const other={FlatRowID:"batch3","Release Event":"event2","ScientificName":"Species A","Release Count":200};
  const analytics=buildReleaseDashboardAnalytics([first,second,other],[
    {scientificName:"Species A",latitude:37,longitude:-78,raw:first},
    {scientificName:"Species B",latitude:37,longitude:-78,raw:second},
    {scientificName:"Species A",latitude:0,longitude:0,raw:other},
  ]);
  assert.deepEqual(analytics.summary,{releasesCompleted:2,releaseLocations:1,speciesPropagated:2,musselsPropagated:600,highestPropagatedSpecies:"Species A"});
  assert.deepEqual(analytics.topSpecies,[{label:"Species A",value:300},{label:"Species B",value:300}]);
  assert.equal(analytics.unmappedRowCount,1);
  assert.equal(analytics.unmappedMussels,200);
  assert.equal(analytics.sitePoints[0].recordCount,2);
});
