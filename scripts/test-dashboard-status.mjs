import test from "node:test";
import assert from "node:assert/strict";
import { surveyDashboardStatus, releaseDashboardStatus, dashboardSyncNotice, combinedDatabaseCheckLabel } from "../src/services/dashboardStatusModel.ts";

test("compact database statuses distinguish ready, cached, migration, loading and failed",()=>{
  assert.equal(surveyDashboardStatus("ready",false,true).label,"Ready");
  assert.equal(surveyDashboardStatus("ready",false,false).label,"Cached");
  assert.equal(surveyDashboardStatus("error",false,true).tone,"error");
  assert.equal(surveyDashboardStatus("empty",false,true).tone,"warning");
  assert.equal(surveyDashboardStatus("ready",true,true).label,"Syncing");
  assert.equal(releaseDashboardStatus({synchronized:true,hosted:true},false,false,false,true).label,"Ready");
  assert.equal(releaseDashboardStatus({synchronized:true,hosted:true},false,false,false,false).label,"Cached");
  assert.equal(releaseDashboardStatus({synchronized:false,hosted:false},false,false,false,true).label,"Baseline only");
  assert.equal(releaseDashboardStatus({synchronized:true,hosted:false},false,false,false,true).label,"Bundled base");
  assert.equal(releaseDashboardStatus(null,true,false,false,true).label,"Loading");
  assert.equal(releaseDashboardStatus(null,false,true,false,true).tone,"error");
  assert.equal(releaseDashboardStatus(null,false,false,true,true).label,"Syncing");
});
test("hosted survey and release copies share readiness labels online and offline",()=>{
  const release={synchronized:true,hosted:true};
  for(const online of [true,false]){
    assert.deepEqual(releaseDashboardStatus(release,false,false,false,online),surveyDashboardStatus("ready",false,online));
    assert.deepEqual(releaseDashboardStatus(release,false,false,true,online),surveyDashboardStatus("ready",true,online));
    assert.deepEqual(releaseDashboardStatus(release,true,false,false,online),surveyDashboardStatus("loading",false,online));
    assert.deepEqual(releaseDashboardStatus(release,false,true,false,online),surveyDashboardStatus("error",false,online));
  }
});
test("a collapsed receipt cannot silently hide an incomplete or unconfirmed synchronization",()=>{
  assert.equal(dashboardSyncNotice({state:"updated",helperSynced:true},true),null);
  assert.equal(dashboardSyncNotice({state:"updated",helperSynced:false},true).label,"Workspace not confirmed");
  assert.equal(dashboardSyncNotice({state:"updated"},true).tone,"warning");
  assert.equal(dashboardSyncNotice({state:"updated",helperSynced:true},false).label,"Refresh incomplete");
  assert.equal(dashboardSyncNotice({state:"error"},true).tone,"error");
  assert.equal(dashboardSyncNotice({state:"cached"},true).label,"Cached data only");
  assert.equal(dashboardSyncNotice({state:"offline"},true).label,"Sync unavailable offline");
});
test("shared check time must be valid for both databases and use the older check",()=>{
  const now=new Date(2027,0,1,12,58);
  const earlier=new Date(2027,0,1,12,42).toISOString(), later=new Date(2027,0,1,12,55).toISOString();
  const label=combinedDatabaseCheckLabel(later,earlier,now);
  assert.equal(label,"Checked "+new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit"}).format(new Date(earlier)));
  assert.equal(combinedDatabaseCheckLabel(earlier,later,now),label);
  assert.equal(combinedDatabaseCheckLabel(undefined,later,now),null);
  assert.equal(combinedDatabaseCheckLabel(earlier,"invalid",now),null);
});
