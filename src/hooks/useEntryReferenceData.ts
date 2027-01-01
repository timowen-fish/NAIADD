import { useEffect, useState } from "react";
import { loadCachedReferenceData, loadBundledReferenceData, loadReferenceDataResilient } from "../services/referenceDataService";
import type { ReferenceDataSnapshot } from "../types/referenceData";

// The same managed reference data for survey and release entry. Cached and
// bundled tables support offline work without waiting for a network timeout.
export function useEntryReferenceData(): ReferenceDataSnapshot | null {
  const [reference,setReference] = useState<ReferenceDataSnapshot|null>(()=>loadCachedReferenceData() ?? null);
  useEffect(()=>{
    let active=true;
    void loadBundledReferenceData().then(snapshot=>{if(active)setReference(previous=>previous?.species.length?previous:snapshot);}).catch(()=>{});
    void loadReferenceDataResilient().then(result=>{
      if(active && result.snapshot.species.length) setReference(result.snapshot);
    }).catch(()=>{});
    return ()=>{active=false;};
  },[]);
  return reference;
}
