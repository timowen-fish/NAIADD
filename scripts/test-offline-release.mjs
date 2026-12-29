import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { HELPER_VERSION, COMPATIBILITY_EPOCH, MANIFEST_NAME, REQUIRED_FILES,
  buildOfflineManifest, validateManifest, verifyOfflineApp, stageVerifiedBundle, validRelativePath,
} from "./offline-release-model.mjs";
import { compareVersions, confirmedApplicationUpdate, workstationProtectionReady } from "../src/services/offlineHelperRelease.ts";

async function put(root,path,contents) {
  const target=join(root,path); await mkdir(dirname(target),{recursive:true}); await writeFile(target,contents);
}
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),"naiadd-release-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const dist=join(root,"dist"), bundle=join(root,"bundle");
  for(const path of REQUIRED_FILES)await put(dist,path,"{}");
  await put(dist,"index.html",'<script type="module" src="/assets/index-abc.js"></script>');
  await put(dist,"assets/index-abc.js","export const ok = true;");
  const observations="data/distributions/observations/";
  await put(dist,observations+"manifest.json",JSON.stringify({version:3,datasets:[
    {dataset:"BrianReleaseDatabase",files:["release-output/part-0001.json"]},
    {dataset:"VAFWIS",files:["other/part-0001.json","other/part-0002.json"]},
  ]}));
  for(const file of ["release-output/part-0001.json","other/part-0001.json","other/part-0002.json"])
    await put(dist,observations+file,"[]");
  await put(dist,"downloads/old-installer.exe","never bundle this");
  const manifest=await buildOfflineManifest(dist,undefined,"2027-01-01T00:00:00.000Z");
  await put(dist,MANIFEST_NAME,JSON.stringify(manifest));
  return {dist,bundle,manifest,root};
}
test("full offline manifest includes release and geography; installer downloads excluded",async t=>{
  const {dist,manifest}=await fixture(t);
  assert.equal(manifest.compatibilityEpoch,COMPATIBILITY_EPOCH);
  assert.equal(manifest.minimumHelperVersion,HELPER_VERSION);
  assert.ok(manifest.version.startsWith("local-"));
  assert.ok(manifest.files.some(f=>f.path.includes("release-output")));
  assert.ok(!manifest.files.some(f=>f.path.startsWith("downloads/")));
  assert.equal((await verifyOfflineApp(dist,manifest)).files,manifest.files.length);
  assert.equal((await buildOfflineManifest(dist)).version,manifest.version);
});
test("an incomplete release or missing hashed JS asset fails the build",async t=>{
  const {dist}=await fixture(t);
  await rm(join(dist,"data/distributions/observations/release-output/part-0001.json"));
  await assert.rejects(buildOfflineManifest(dist),/Missing distribution part/);
  await put(dist,"data/distributions/observations/release-output/part-0001.json","[]");
  await rm(join(dist,"assets/index-abc.js"));
  await assert.rejects(buildOfflineManifest(dist),/missing asset/i);
});
test("staging verifies all asset hashes and replaces only designated bundle",async t=>{
  const {dist,bundle,manifest,root}=await fixture(t);
  await put(bundle,"index.html","old bundle");
  await put(root,"workstation/drafts/permanent.json","keep");
  await put(dist,"assets/index-abc.js","corrupt");
  await assert.rejects(stageVerifiedBundle(dist,bundle),/checksum mismatch/);
  assert.equal(await readFile(join(bundle,"index.html"),"utf8"),"old bundle");
  await put(dist,"assets/index-abc.js","export const ok = true;");
  const result=await stageVerifiedBundle(dist,bundle);
  assert.equal(result.files,manifest.files.length);
  assert.equal((await verifyOfflineApp(bundle,manifest,{exact:true})).files,manifest.files.length);
  await assert.rejects(stat(join(bundle,"downloads")));
  assert.equal(await readFile(join(root,"workstation/drafts/permanent.json"),"utf8"),"keep");
});
test("manifest rejects invalid epoch, missing files, unsafe and duplicate paths",async t=>{
  const {manifest}=await fixture(t);
  for(const path of ["../drafts/a.json","/absolute","a\\..\\b","a/%2e%2e/b","C:/other","a//b","a/./b"])
    assert.equal(validRelativePath(path),false,path);
  assert.throws(()=>validateManifest({...manifest,compatibilityEpoch:0}));
  assert.throws(()=>validateManifest({...manifest,files:manifest.files.filter(f=>f.path!=="index.html")}));
  assert.throws(()=>validateManifest({...manifest,files:[...manifest.files,{...manifest.files[0],path:manifest.files[0].path.toUpperCase()}]}));
  assert.throws(()=>validateManifest({...manifest,files:[...manifest.files,{...manifest.files[0],path:"../drafts/private.json"}]}));
});
test("release versions agree throughout npm, Cargo, Tauri and Preferences",async()=>{
  const json=async path=>JSON.parse(await readFile(new URL(path,import.meta.url),"utf8"));
  assert.equal((await json("../offline-helper/package.json")).version,HELPER_VERSION);
  const lock=await json("../offline-helper/package-lock.json");
  assert.equal(lock.version,HELPER_VERSION);assert.equal(lock.packages[""].version,HELPER_VERSION);
  assert.equal((await json("../offline-helper/tauri.conf.json")).version,HELPER_VERSION);
  for(const name of ["Cargo.toml","Cargo.lock"]){
    const source=await readFile(new URL("../offline-helper/"+name,import.meta.url),"utf8");
    assert.ok(source.replaceAll("\r","").includes(`name = "naiadd-offline-helper"\nversion = "${HELPER_VERSION}"`));
  }
  assert.equal(compareVersions("1.0.0",HELPER_VERSION),-1);
});
test("old helper or missing durable capabilities never claims protection is ready",()=>{
  const current={ok:true,version:HELPER_VERSION,workspaceWritable:true,offlineAppExists:true,
    offlineAppCompatibilityEpoch:1,productionBundleVersion:1,surveyArchiveVersion:1,submissionDeliveryVersion:1};
  assert.equal(workstationProtectionReady(current),true);
  for(const changes of [{version:"1.0.0"},{workspaceWritable:false},{surveyArchiveVersion:0},
    {submissionDeliveryVersion:0},{productionBundleVersion:0},{offlineAppCompatibilityEpoch:0},{offlineAppExists:false}])
    assert.equal(workstationProtectionReady({...current,...changes}),false);
});
test("only explicit verified update/current receipts report success",()=>{
  const current={ok:true,appUpdateInProgress:false,offlineAppVersion:"v1",offlineAppCompatibilityEpoch:1};
  assert.match(confirmedApplicationUpdate({...current,lastAppUpdateResult:"updated"}),/updated and verified/);
  assert.match(confirmedApplicationUpdate({...current,lastAppUpdateResult:"current"}),/already matches/);
  assert.throws(()=>confirmedApplicationUpdate({...current,lastAppUpdateResult:"failed",lastAppUpdateError:"HTTP 503"}),/HTTP 503/);
  assert.throws(()=>confirmedApplicationUpdate(current));
  assert.throws(()=>confirmedApplicationUpdate({...current,appUpdateInProgress:true,lastAppUpdateResult:"updated"}));
  assert.throws(()=>confirmedApplicationUpdate({...current,offlineAppCompatibilityEpoch:0,lastAppUpdateResult:"updated"}));
});
