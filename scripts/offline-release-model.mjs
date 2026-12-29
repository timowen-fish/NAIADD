// Shared manifest and staging contract used by both Vite and Tauri builds.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep, dirname } from "node:path";

export const MANIFEST_NAME = "offline-app-manifest.json";
export const MANIFEST_FORMAT = "NAIADD_OFFLINE_APP_MANIFEST_V1";
export const HELPER_VERSION = "1.0.1";
export const COMPATIBILITY_EPOCH = 1;
export const REQUIRED_FILES = [
  "index.html", "data/data_entry_lists.json", "data/species_list.json",
  "data/distributions/observations/manifest.json",
  "data/distributions/lookups/species-reference.json",
  "spatial/counties.geojson", "spatial/states.geojson",
  "spatial/huc06.geojson", "spatial/huc08.geojson",
  "spatial/physiographic_provinces.geojson",
  "spatial/distributions/huc10.geojson", "spatial/distributions/huc12.geojson",
  "spatial/distributions/te-waters.geojson",
];

export function validRelativePath(path) {
  return typeof path === "string" && !!path && !/[\\:%?#*<>|"\x00-\x1f]/.test(path) &&
    path.split("/").every(part => !!part && part !== "." && part !== ".." && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
function excluded(path) {
  path=path.toLowerCase();
  return path === MANIFEST_NAME || path === "downloads" || path.startsWith("downloads/");
}
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function enumerate(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes:true })) {
    const full = join(directory,entry.name);
    const path = relative(root,full).split(sep).join("/");
    if (excluded(path)) continue;
    if (!validRelativePath(path)) throw new Error(`Unsafe offline asset path: ${path}`);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in an offline release: ${path}`);
    if (entry.isDirectory()) files.push(...await enumerate(root,full));
    else if (entry.isFile()) files.push({ path, size:(await lstat(full)).size, sha256:await digest(full) });
  }
  return files.sort((a,b)=>a.path.localeCompare(b.path,"en"));
}

export function validateManifest(manifest) {
  if (manifest?.format!==MANIFEST_FORMAT || manifest.compatibilityEpoch!==COMPATIBILITY_EPOCH ||
    manifest.minimumHelperVersion!==HELPER_VERSION || typeof manifest.version!=="string" || !manifest.version ||
    !Number.isFinite(Date.parse(manifest.builtAt)) || !Array.isArray(manifest.files))
    throw new Error("Invalid or incompatible offline application manifest.");
  const names=new Set();
  const windowsNames=new Set();
  for (const file of manifest.files) {
    if (!validRelativePath(file?.path) || excluded(file.path) || windowsNames.has(file.path.toLowerCase()) ||
        !Number.isSafeInteger(file.size) || file.size<0 || !/^[0-9a-f]{64}$/.test(file.sha256))
      throw new Error(`Invalid or duplicate offline asset: ${file?.path}`);
    names.add(file.path);windowsNames.add(file.path.toLowerCase());
  }
  for (const path of REQUIRED_FILES) if(!names.has(path))throw new Error(`Missing required offline asset: ${path}`);
  return names;
}
async function validateReferencedResources(root, names) {
  const distribution = JSON.parse(await readFile(join(root,"data/distributions/observations/manifest.json"),"utf8"));
  if (!Array.isArray(distribution.datasets) || !distribution.datasets.length) throw new Error("Distribution manifest is empty.");
  const groups=new Set();
  for (const dataset of distribution.datasets) {
    const parts=Array.isArray(dataset.files) ? dataset.files : [dataset.files];
    if (!parts.length || parts.some(path=>!validRelativePath(path))) throw new Error("Distribution dataset contains invalid part paths.");
    groups.add(String(dataset.dataset).toLowerCase().replace(/[^a-z0-9]/g,""));
    for(const path of parts) if(!names.has("data/distributions/observations/"+path))throw new Error(`Missing distribution part: ${path}`);
  }
  if (![...groups].some(name=>["brianreleasedatabase","releaseoutput"].includes(name)))throw new Error("The mussel release dataset is missing.");
  const html=await readFile(join(root,"index.html"),"utf8");
  const assets=[...html.matchAll(/(?:src|href)=["']\/?(assets\/[^"'?#]+)["']/g)].map(m=>m[1]);
  if (!assets.some(path=>/\.js$/.test(path))) throw new Error("Built index.html does not reference a JavaScript entry bundle.");
  for(const path of assets)if(!names.has(path))throw new Error(`Built index references a missing asset: ${path}`);
}

export async function buildOfflineManifest(root, version, builtAt = new Date().toISOString()) {
  const files=await enumerate(root);
  const fingerprint=createHash("sha256").update(JSON.stringify(files)).digest("hex");
  const manifest={format:MANIFEST_FORMAT,version:version?.trim() || `local-${fingerprint.slice(0,24)}`,
    builtAt,compatibilityEpoch:COMPATIBILITY_EPOCH,minimumHelperVersion:HELPER_VERSION,files};
  const names=validateManifest(manifest);
  await validateReferencedResources(root,names);
  return manifest;
}
export async function verifyOfflineApp(root, manifest, { exact = false } = {}) {
  const names=validateManifest(manifest);
  for(const entry of manifest.files){
    const path=join(root,...entry.path.split("/"));
    const info=await lstat(path).catch(()=>null);
    if(!info?.isFile() || info.isSymbolicLink() || info.size!==entry.size || await digest(path)!==entry.sha256)
      throw new Error(`Offline file missing or checksum mismatch: ${entry.path}`);
  }
  await validateReferencedResources(root,names);
  if(exact){
    const actual=await enumerate(root);
    if(actual.length!==manifest.files.length || actual.some(f=>!names.has(f.path)))throw new Error("Unexpected files in bundled offline application.");
    for(const entry of await readdir(root))if(entry==="downloads")throw new Error("An installer was accidentally embedded in the offline application.");
  }
  return {files:manifest.files.length,bytes:manifest.files.reduce((n,f)=>n+f.size,0)};
}

export async function stageVerifiedBundle(source, target) {
  source=resolve(source);target=resolve(target);
  if(source===target || target.startsWith(source+sep) || source.startsWith(target+sep))throw new Error("Source and target must be separate build directories.");
  const manifest=JSON.parse(await readFile(join(source,MANIFEST_NAME),"utf8"));
  await verifyOfflineApp(source,manifest);
  const staging=target+".staging-"+randomUUID(),previous=target+".previous-"+randomUUID();
  let moved=false,installed=false;
  try{
    await mkdir(staging,{recursive:true});
    for(const entry of manifest.files){
      const dest=join(staging,...entry.path.split("/"));
      await mkdir(dirname(dest),{recursive:true});
      await cp(join(source,...entry.path.split("/")),dest);
    }
    await writeFile(join(staging,MANIFEST_NAME),JSON.stringify(manifest,null,2));
    const verified=await verifyOfflineApp(staging,manifest,{exact:true});
    try{await rename(target,previous);moved=true;}catch(error){if(error.code!=="ENOENT")throw error;}
    await rename(staging,target);installed=true;
    if(moved)await rm(previous,{recursive:true,force:true}).catch(error=>console.warn("Previous resource bundle retained:",error));
    return {manifest,...verified};
  }catch(error){
    if(moved&&!installed)await rename(previous,target).catch(rollback=>console.error("Rollback failed; previous bundle remains at",previous,rollback));
    throw error;
  }finally{await rm(staging,{recursive:true,force:true}).catch(()=>{});}
}
