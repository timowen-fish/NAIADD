import { fileURLToPath } from "node:url";
import { stageVerifiedBundle } from "../scripts/offline-release-model.mjs";

// Building an installer must NEVER change C:\TSE\NAIADD. Only the verified
// resource directory is staged here; the installed helper handles deployment.
const source=fileURLToPath(new URL("../dist/",import.meta.url));
const target=fileURLToPath(new URL("./naiadd-app",import.meta.url));
const result=await stageVerifiedBundle(source,target);
console.log(`Bundled NAIADD ${result.manifest.version}: ${result.files} verified files (${(result.bytes/1048576).toFixed(1)} MiB).`);
