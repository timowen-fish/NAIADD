// A sync commits both databases atomically. A dashboard read which straddles
// that commit must retry rather than displaying metrics from mixed revisions.
export async function readCoherentDashboard<S,R>(
  revision: ()=>string, readSurvey: ()=>Promise<S>, readRelease: ()=>Promise<R>,
) {
  for (let attempt=0;attempt<3;attempt++) {
    const before=revision();
    const [survey,release]=await Promise.allSettled([
      Promise.resolve().then(readSurvey),Promise.resolve().then(readRelease),
    ]);
    if (before===revision()) return {revision:before,survey,release};
  }
  throw new Error("The production database changed while loading the dashboard. Retry Sync Database.");
}
