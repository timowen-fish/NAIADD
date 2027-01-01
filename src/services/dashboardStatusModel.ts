import type { SnapshotSyncStatus } from "./snapshotService";

export type DashboardStatus = {
  label: string;
  tone: "ready" | "pending" | "warning" | "error";
};
export function surveyDashboardStatus(state:"loading"|"ready"|"empty"|"error",syncing:boolean,online:boolean):DashboardStatus {
  if(syncing) return {label:"Syncing",tone:"pending"};
  if(state==="loading") return {label:"Loading",tone:"pending"};
  if(state==="error") return {label:"Read failed",tone:"error"};
  if(state==="empty") return {label:"No records",tone:"warning"};
  return {label:online ? "Ready" : "Cached",tone:"ready"};
}
export function releaseDashboardStatus(
  view:{synchronized:boolean;hosted:boolean}|null,loading:boolean,failed:boolean,syncing:boolean,online:boolean,
):DashboardStatus {
  if(syncing) return {label:"Syncing",tone:"pending"};
  if(loading) return {label:"Loading",tone:"pending"};
  if(failed) return {label:"Read failed",tone:"error"};
  if(!view) return {label:"Not loaded",tone:"warning"};
  if(!view.synchronized) return {label:"Baseline only",tone:"warning"};
  if(!view.hosted) return {label:"Bundled base",tone:"warning"};
  // A hosted base describes provenance, not the live read path. Both
  // databases are loaded from the same local production cache.
  return surveyDashboardStatus("ready",false,online);
}
// Keep actionable warnings visible even while verbose receipts are collapsed.
export function dashboardSyncNotice(result:Pick<SnapshotSyncStatus,"state"|"helperSynced">,dashboardReady:boolean):DashboardStatus|null {
  if(result.state==="error") return {label:"Sync failed",tone:"error"};
  if(!dashboardReady) return {label:"Refresh incomplete",tone:"error"};
  if(result.state==="updated") return result.helperSynced===true ? null : {label:"Workspace not confirmed",tone:"warning"};
  if(result.state==="cached") return {label:"Cached data only",tone:"warning"};
  if(result.state==="offline") return {label:"Sync unavailable offline",tone:"warning"};
  return {label:"Sync not confirmed",tone:"warning"};
}
// A shared check time must describe BOTH databases, not the newer of two.
export function combinedDatabaseCheckLabel(survey:string|undefined,release:string|undefined,now:Date):string|null {
  if(!survey || !release) return null;
  const a=Date.parse(survey),b=Date.parse(release);
  if(!Number.isFinite(a)||!Number.isFinite(b)) return null;
  const date=new Date(Math.min(a,b));
  const time=new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit"}).format(date);
  const day=date.toDateString()===now.toDateString() ? "" :
    new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",...(date.getFullYear()!==now.getFullYear()?{year:"numeric"}:{})}).format(date)+" · ";
  return "Checked "+day+time;
}
