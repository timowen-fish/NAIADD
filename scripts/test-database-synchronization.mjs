import test from "node:test";
import assert from "node:assert/strict";
import {
  activeRows, assertOverlay, collectionId, combineCollectionIndex, deltaSignature,
  projectRows, publishedChecksum, validateActiveIndex, validateCollectionIndex,
} from "../src/services/productionDataModel.ts";
import {collectPrivateSites,mergeSites,normalizeLocationRecord,snapshotRowsToSites} from "../src/services/siteIndexModel.ts";

const entry={deltaId:"d1",checksum:"abc",rowCount:2,publishedAt:"",createdByUid:"",createdByName:"",submissionCount:1};
const index={schemaVersion:1,updatedAt:"2027-01-01",activeDeltaIds:["d1"],activeDeltas:[entry]};
const rows=[{CollectionID:"new",SiteID:"S-new",ScientificName:"A",Quantity:1},{CollectionID:"new",SiteID:"S-new",ScientificName:"A",Quantity:1}];
const bundle={format:"NAIADD_PRODUCTION_OVERLAY_V1",snapshotVersion:"v1",snapshotHmac:"h1",indexHmac:"i1",checkedAt:"2027-01-01T00:00:00.000Z",index,deltas:[{deltaId:"d1",checksum:"abc",rows}],registeredSites:[]};
test("valid published package binds base, index, version and all active rows",()=>{
  assert.doesNotThrow(()=>assertOverlay(bundle,"v1","h1","i1"));
  for(const args of [["v2","h1","i1"],["v1","h2","i1"],["v1","h1","i2"]])assert.throws(()=>assertOverlay(bundle,...args));
  assert.throws(()=>assertOverlay({...bundle,deltas:[]},"v1","h1","i1"));
  assert.throws(()=>assertOverlay({...bundle,deltas:[{...bundle.deltas[0],rows:rows.slice(1)}]},"v1","h1","i1"));
});
test("no partial, duplicate or unindexed deltas are accepted",()=>{
  for(const bad of [
    {...index,activeDeltaIds:["d1","d2"]},
    {...index,activeDeltaIds:["d1","d1"]},
    {...index,activeDeltas:[entry,entry]},
    {...index,activeDeltas:[{...entry,checksum:""}]},
    {...index,activeDeltas:[{...entry,rowCount:-1}]},
  ]) assert.throws(()=>validateActiveIndex(bad));
});
test("retired published deltas disappear without losing repeated biological rows",()=>{
  assert.equal(activeRows(bundle).length,2);
  const empty={...bundle,index:{...index,activeDeltaIds:[],activeDeltas:[]},deltas:[]};
  assert.doesNotThrow(()=>assertOverlay(empty,"v1","h1","i1"));
  assert.equal(activeRows(empty).length,0);
});
test("identity is stable across index ordering but changes with active contents",()=>{
  const second={...entry,deltaId:"d2"};
  assert.equal(deltaSignature({...index,activeDeltas:[entry,second]}),deltaSignature({...index,activeDeltas:[second,entry]}));
  assert.notEqual(deltaSignature(index),deltaSignature({...index,activeDeltas:[{...entry,checksum:"changed"}]}));
});
test("publication checksum detects altered quantity and is field-order independent",async()=>{
  const meta={deltaId:"d1",schemaVersion:1,firestoreDocumentIds:["s"],submissionIds:["s"],collectionIds:["new"]};
  assert.equal(await publishedChecksum(meta,rows),await publishedChecksum(meta,rows.map(r=>Object.fromEntries(Object.entries(r).reverse()))));
  assert.notEqual(await publishedChecksum(meta,rows),await publishedChecksum(meta,[{...rows[0],Quantity:2},rows[1]]));
});
test("raw collection catalog includes delta-only surveys, counts overlapping IDs without dropping rows",()=>{
  const base=[{CollectionID:"old",rowStart:1,rowEnd:3,rowCount:3},{CollectionID:"old",rowStart:4,rowEnd:4,rowCount:1}];
  const result=combineCollectionIndex(base,[...rows,{CollectionID:"old"}]);
  assert.deepEqual(result.map(r=>[r.CollectionID,r.rowCount]),[["old",5],["new",2]]);
  assert.equal(base[0].rowCount,3);
});
test("collection offsets must be valid 1-based inclusive ranges",()=>{
  assert.equal(validateCollectionIndex([{CollectionID:"A",rowStart:1,rowEnd:5}])[0].rowCount,5);
  assert.throws(()=>validateCollectionIndex([{CollectionID:"A",rowStart:0,rowEnd:5}]));
  assert.throws(()=>validateCollectionIndex([{CollectionID:"A",rowStart:5,rowEnd:4}]));
  assert.throws(()=>validateCollectionIndex([{CollectionID:"A",rowStart:1,rowEnd:5,rowCount:2}]));
});
test("column projections support published mixed-case aliases without altering source",()=>{
  const row={collectionId:"new",scientificName:"A",Quantity:2,other:"keep"};
  assert.deepEqual(projectRows([row],["CollectionID","ScientificName","Quantity"]),[{CollectionID:"new",ScientificName:"A",Quantity:2}]);
  assert.equal(collectionId(row),"new");
  assert.equal(row.other,"keep");
});
const site=(id,name=id)=>({SiteID:id,SiteName:name,Waterbody:"River",LatitudeDD:37.5,LongitudeDD:-78.5,DownstreamLat:37.5,DownstreamLong:-78.5});
test("location normalization falls through null downstream to valid decimal degrees",()=>{
  const loc=normalizeLocationRecord({...site("S"),DownstreamLat:null,DownstreamLong:"",UpstreamLat:null});
  assert.equal(loc.DownstreamLat,37.5);
  assert.equal(loc.DownstreamLong,-78.5);
  assert.equal(loc.UpstreamLat,null);
  assert.equal(normalizeLocationRecord({...site("S"),DownstreamLat:0}),null);
});
test("production sites collapse duplicate specimens by SiteID, retain different IDs sharing desktop coordinates",()=>{
  assert.equal(snapshotRowsToSites([site("S1"),site("S1"),site("S2")]).length,2);
});
test("local and registered sites cannot override published coordinates",()=>{
  const published=site("S1","Current");const draft={...site("S1","Stale"),DownstreamLat:38};
  const result=mergeSites([published],[draft,site("S2")]);
  assert.equal(result.length,2);
  assert.equal(result.find(s=>s.SiteID==="S1").SiteName,"Current");
  assert.equal(result.find(s=>s.SiteID==="S1").DownstreamLat,37.5);
});
const draft=(uid,id)=>({ownerUid:uid,specimenFormType:null,location:site(id)});
const submission=(uid,id,status)=>({metadata:{ownerUid:uid,submissionId:id,status},processing:{businessStatus:status},payload:{location:site(id)}});
const delivery=(uid,id,remote=null)=>({uid,id,submission:submission(uid,id,"Queued"),remoteSubmission:remote});
test("draft and delivery overlays include only the signed-in owner",()=>{
  const result=collectPrivateSites("tim",[draft("tim","local"),draft("other","foreign")],[delivery("tim","queued"),delivery("other","foreignQueue")],[submission("other","foreignHistory","Queued"),submission("tim","approved","Approved")]);
  assert.deepEqual(result.map(s=>s.SiteID).sort(),["approved","local","queued"]);
  assert.equal(result.find(s=>s.SiteID==="local").DraftSource,"draft");
});
test("current merged, rejected, archived history supersedes stale queued receipts",()=>{
  const ids=["merged","rejected","archived"];
  const result=collectPrivateSites("tim",[],ids.map(id=>delivery("tim",id,submission("tim",id,"Queued"))),ids.map((id,i)=>submission("tim",id,["Merged","Rejected","Archived"][i])));
  assert.deepEqual(result,[]);
});
