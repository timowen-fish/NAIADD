// Run locally; writes an encrypted upload file and a PRIVATE local config.
// Initial migration deliberately accepts only the existing pinned historical base.
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, relative, sep, join, isAbsolute } from "node:path";
import { RELEASE_BASE_CHECKSUM, releaseBaseChecksum } from "../src/services/releaseSnapshotModel.ts";
import { RELEASE_ENCRYPTION_FORMAT, RELEASE_HOSTED_FORMAT, assertValidReleaseBaseRows, decryptHostedRelease, parseHostedReleaseConfig } from "../src/services/releaseHostedSnapshot.ts";

const VERSION = "access-2026-09-24-hosted-v1";
const project = fileURLToPath(new URL("..",import.meta.url));
const base = fileURLToPath(new URL("../public/data/distributions/observations/release-output/part-0001.json",import.meta.url));
if (process.argv.length !== 3) throw new Error("Usage: node scripts/build-release-snapshot.mjs <new-output-directory-outside-repo>");
const out = resolve(process.argv[2]);
const rel = relative(project,out);
if (!rel || (!isAbsolute(rel) && !rel.startsWith(".."+sep) && rel !== ".."))
  throw new Error("Choose an output folder outside the NAIADD repository.");
const rows = JSON.parse(await readFile(base,"utf8"));
assertValidReleaseBaseRows(rows);
const checksum = await releaseBaseChecksum(rows);
if (checksum !== RELEASE_BASE_CHECKSUM) throw new Error("Historical release file differs from the pinned migration source. Stop and investigate.");
const key = randomBytes(64), iv = randomBytes(16);
const cipher = createCipheriv("aes-256-cbc",key.subarray(0,32),iv);
const ciphertext = Buffer.concat([cipher.update(JSON.stringify({format:RELEASE_HOSTED_FORMAT,version:VERSION,rows}),"utf8"),cipher.final()]);
const hmac = createHmac("sha256",key.subarray(32)).update(RELEASE_ENCRYPTION_FORMAT).update(iv).update(ciphertext).digest("base64");
const envelope = JSON.stringify({format:RELEASE_ENCRYPTION_FORMAT,iv:iv.toString("base64"),ciphertext:ciphertext.toString("base64"),hmac});
const config = {schemaVersion:1,active:true,format:RELEASE_HOSTED_FORMAT,version:VERSION,
  snapshotUrl:"https://example.invalid/replace-with-verified-web-app",
  snapshotKey:key.toString("hex"),baseChecksum:checksum,rowCount:rows.length,payloadHmac:hmac};
await decryptHostedRelease(envelope,parseHostedReleaseConfig(config));
await mkdir(out,{recursive:false,mode:0o700}); // refuses any existing directory; never rotate a key accidentally
const encryptedName = "NAIADD_Release_"+VERSION+".json";
await writeFile(join(out,"release-firestore-config.PRIVATE.json"),JSON.stringify(config,null,2),{flag:"wx",mode:0o600});
await writeFile(join(out,encryptedName),envelope,{flag:"wx",mode:0o600});
console.log("Verified encrypted release base:",rows.length,"rows;",VERSION);
console.log("Checksum:",checksum);
console.log("Upload ONLY",encryptedName,"to private Drive.");
console.log("Keep release-firestore-config.PRIVATE.json private; do not upload, commit, or send it.");
console.log("Script property: NAIADD_RELEASE_FILE_"+VERSION);
