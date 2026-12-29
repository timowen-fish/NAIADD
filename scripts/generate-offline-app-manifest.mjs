import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOfflineManifest, MANIFEST_NAME } from "./offline-release-model.mjs";

const distPath=fileURLToPath(new URL("../dist/",import.meta.url));
const manifest=await buildOfflineManifest(distPath,process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA);
await writeFile(join(distPath,MANIFEST_NAME),JSON.stringify(manifest,null,2));
console.log(`Verified offline manifest: ${manifest.version} · ${manifest.files.length} assets · ${(manifest.files.reduce((n,f)=>n+f.size,0)/1048576).toFixed(1)} MiB.`);
