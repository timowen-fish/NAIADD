// A named roster and the actual crew size are separate facts. Legacy drafts
// without an explicit count follow the roster; a larger saved count survives.
export function collectorTotal(value: unknown, namedCount: number): number | null {
  const raw=String(value??"").trim();
  if(!raw)return namedCount>0?namedCount:null;
  const n=Number(raw);
  return /^\d+$/.test(raw)&&Number.isSafeInteger(n)&&n>=Math.max(1,namedCount)?n:null;
}
export function personHours(totalTime:unknown, count:number|null):number|null {
  const raw=String(totalTime??"").trim();
  if(!raw||count===null)return null;
  const hours=Number(raw);
  const result=hours*count;
  return Number.isFinite(hours)&&hours>=0&&Number.isFinite(result)?Number(result.toFixed(2)):null;
}
