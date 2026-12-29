import { useEffect, useState } from "react";
import { getProductionRevision, PRODUCTION_DATA_EVENT } from "../services/snapshotService";

// Same-origin tabs get storage events; the local page gets a commit event.
export function useProductionRevision(): string {
  const [revision,setRevision] = useState(getProductionRevision);
  useEffect(() => {
    const update = () => setRevision(getProductionRevision());
    window.addEventListener(PRODUCTION_DATA_EVENT,update);
    update();
    return () => window.removeEventListener(PRODUCTION_DATA_EVENT,update);
  },[]);
  return revision;
}
