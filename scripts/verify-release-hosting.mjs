// Fetch the deployed web app exactly as an unauthenticated client. Never print the key.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { parseHostedReleaseConfig, downloadHostedRelease } from "../src/services/releaseHostedSnapshot.ts";
if (process.argv.length !== 4) throw new Error("Usage: node scripts/verify-release-hosting.mjs <private-config-file> <Apps-Script-exec-URL>");
const filename=resolve(process.argv[2]);
const draft=JSON.parse(await readFile(filename,"utf8"));
const url=new URL(process.argv[3]);
if(url.protocol!=="https:" || url.hostname!=="script.google.com" || !/^\/macros\/s\/[^/]+\/exec$/.test(url.pathname) || url.username || url.password || url.hash)
  throw new Error("Use the HTTPS Apps Script Web App deployment /exec URL.");
url.search="";
url.searchParams.set("version",draft.version);
const config=parseHostedReleaseConfig({...draft,snapshotUrl:url.href});
const rows=await downloadHostedRelease(config);
const verified=join(dirname(filename),"release-firestore-VERIFIED.PRIVATE.json");
await writeFile(verified,JSON.stringify(config,null,2),{flag:"wx",mode:0o600});
console.log("Verified hosted release:",rows.length,"rows;",config.version);
console.log("Checksum:",config.baseChecksum);
console.log("Web App URL:",config.snapshotUrl);
console.log("Private verified manifest saved:",verified);
console.log("Use its fields in Firestore snapshotKeys/release only; never share or commit that file.");
