/*
 * Deterministic browser/service integration harness. No production Firebase,
 * network, or workspace is contacted. Uses the real snapshot service,
 * WebCrypto, production overlay reader and collection API with small fake
 * Firestore/Parquet/IndexedDB adapters.
 */
import {readFileSync} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {publishedChecksum} from "../src/services/productionDataModel.ts";
import {releaseBaseChecksum} from "../src/services/releaseSnapshotModel.ts";
import {RELEASE_HOSTED_FORMAT} from "../src/services/releaseHostedSnapshot.ts";

const server = {version:"v1", rows:[], index:[], deltas:[], releases:[], failIndex:false, failWrite:false, reads:0};
const key = "12".repeat(64);
const auth={currentUser:{uid:"test"}};
globalThis.__naiaddTest={server,auth};
const firestoreSource=`
const {server}=globalThis.__naiaddTest;
const md={hasPendingWrites:false,fromCache:false};
export const doc=(...p)=>p.at(-1);
export const collection=(...p)=>({parent:p.at(-2),name:p.at(-1)});
export const query=(c)=>c;
export const orderBy=()=>null;
export async function getDocFromServer(id){
 server.reads++;
 let data;
 if(id==="current") throw new Error("Ambiguous ref");
 if(id==="snapshotKeys/current") data={active:true,version:server.version,snapshotUrl:"https://fixture/snapshot",snapshotIndexUrl:"https://fixture/index",snapshotKey:"12".repeat(64)};
 else if(id==="snapshotKeys/release") data=server.releaseConfig;
 else if(id==="deltaIndex/current") data={schemaVersion:1,updatedAt:server.version,activeDeltaIds:server.deltas.map(d=>d.meta.deltaId),activeDeltas:server.deltas.map(d=>({deltaId:d.meta.deltaId,checksum:d.meta.checksum,rowCount:d.meta.rowCount}))};
 else if(id==="releaseDeltaIndex/current") data={schemaVersion:1,updatedAt:server.version,activeDeltaIds:server.releases.map(d=>d.meta.deltaId),activeDeltas:server.releases.map(d=>({deltaId:d.meta.deltaId,checksum:d.meta.checksum,rowCount:d.meta.rowCount}))};
 else data=(id.startsWith("publishedReleaseDeltas/")?server.releases:server.deltas).find(d=>d.meta.deltaId===id)?.meta;
 return {exists:()=>!!data,data:()=>data,metadata:md};
}
export async function getDocsFromServer(c){
 server.reads++;
 const list=c.name==="sites"?[]:(String(c.parent).startsWith("publishedReleaseDeltas/")?server.releases:server.deltas).find(d=>d.meta.deltaId===c.parent)?.chunks ?? [];
 return {metadata:md,size:list.length,docs:list.map((data,i)=>({id:String(i),data:()=>data}))};
}
`.replace('export const doc=(...p)=>p.at(-1);','export const doc=(...p)=>p.slice(-2).join("/");').replace('d.meta.deltaId===id','d.meta.deltaId===id.split("/").at(-1)').replace('d.meta.deltaId===c.parent','d.meta.deltaId===String(c.parent).split("/").at(-1)');
const mockModules=new Map([
  ["firebase/firestore",firestoreSource],
  ["fixture-firebase","export const auth=globalThis.__naiaddTest.auth; export const db={};"],
  ["hyparquet",`const read=file=>JSON.parse(new TextDecoder().decode(file)); export const parquetMetadataAsync=async file=>read(file); export const parquetSchema=rows=>({children:Object.keys(rows[0]??{}).map(name=>({element:{name}}))}); export const parquetReadObjects=async ({file,columns,rowStart,rowEnd})=>read(file).slice(rowStart??0,rowEnd).map(row=>columns?Object.fromEntries(columns.filter(c=>c in row).map(c=>[c,row[c]])):row);`],
  ["hyparquet-compressors","export const compressors={};"],
]);
const hook=registerHooks({
  resolve(specifier,context,next){
    if(specifier==="../firebase")specifier="fixture-firebase";
    if(mockModules.has(specifier))return {url:"data:text/javascript,"+encodeURIComponent(mockModules.get(specifier)),shortCircuit:true};
    if(specifier.startsWith(".")&&!/\.(?:ts|mjs|js)(?:\?|$)/.test(specifier))return next(specifier+".ts",context);
    return next(specifier,context);
  },
});
function installBrowser(){
  globalThis.window=new EventTarget();
  let data=new Map();
  globalThis.localStorage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)};
  Object.defineProperty(globalThis,"navigator",{value:{onLine:true},configurable:true});
  let records=new Map();
  globalThis.indexedDB={open(){
    const req={};
    setTimeout(()=>{
      req.result={objectStoreNames:{contains:()=>true},close(){},transaction(_,mode){
        let stage=new Map(records),pending=0,aborted=false,finished=false;
        const tx={error:null,abort(){if(finished)return;aborted=true;finished=true;tx.onabort?.();}};
        function complete(){setTimeout(()=>{if(!pending&&!finished){finished=true;if(!aborted){if(mode==="readwrite"){if(server.failWrite){tx.error=new Error("fixture quota failure");tx.onabort?.();return;}records=stage;}tx.oncomplete?.();}}},0);}
        function request(fn){pending++;const req={};setTimeout(()=>{if(aborted)return;req.result=fn();req.onsuccess?.();pending--;complete();},0);return req;}
        tx.objectStore=()=>({get:key=>request(()=>stage.get(key)),put:value=>request(()=>stage.set(value.id,value)),delete:key=>request(()=>stage.delete(key)),clear:()=>request(()=>stage.clear())});
        complete();return tx;
      }};
      req.onsuccess?.();
    },0);return req;
  }};
}
const encode=bytes=>Buffer.from(bytes).toString("base64");
async function encrypted(value,keyHex=key){
  const format="NAIADD_AES_256_CBC_HMAC_SHA256_V1",iv=crypto.getRandomValues(new Uint8Array(16));
  const bytes=Buffer.from(keyHex,"hex");
  const aes=await crypto.subtle.importKey("raw",bytes.subarray(0,32),{name:"AES-CBC"},false,["encrypt"]);
  const hmac=await crypto.subtle.importKey("raw",bytes.subarray(32),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const ciphertext=await crypto.subtle.encrypt({name:"AES-CBC",iv},aes,new TextEncoder().encode(JSON.stringify(value)));
  const mac=await crypto.subtle.sign("HMAC",hmac,Buffer.concat([Buffer.from(format),iv,Buffer.from(ciphertext)]));
  return JSON.stringify({format,iv:encode(iv),ciphertext:encode(ciphertext),hmac:encode(mac)});
}
let helperBundle=null,helperKey=null;
globalThis.fetch=async (url,opts={})=>{
  if(url==="/data/distributions/observations/release-output/part-0001.json")return new Response(readFileSync(new URL("../public/data/distributions/observations/release-output/part-0001.json",import.meta.url),"utf8"));
  if(url==="https://fixture/release"){server.releaseDownloads=(server.releaseDownloads??0)+1;return server.failRelease?new Response("",{status:503}):new Response(server.encryptedRelease);}
  if(url==="https://fixture/snapshot")return new Response(server.encryptedRows);
  if(url==="https://fixture/index")return server.failIndex?new Response("",{status:503}):new Response(server.encryptedIndex);
  const path=new URL(url).pathname;
  if(path==="/status")return Response.json({ok:true,productionBundleVersion:1});
  if(path==="/production-bundle-meta")return helperBundle?Response.json(helperBundle.meta):new Response("",{status:404});
  if(path==="/production-bundle-key")return helperBundle?Response.json({snapshotKey:helperKey,snapshotHmac:helperBundle.meta.snapshotHmac}):new Response("",{status:404});
  if(path==="/production-bundle"){
    if(opts.method==="PUT"){
      const b=JSON.parse(opts.body);
      helperKey=b.snapshotKey;delete b.snapshotKey;
      helperBundle={...helperBundle,...b};
      return Response.json({ok:true,legacyFilesSynced:true});
    }
    return helperBundle?Response.json(helperBundle):new Response("",{status:404});
  }
  return new Response("",{status:404});
};
async function stage(version,base,deltaRows){
  server.version=version;server.rows=base;
  server.index=base.map((r,i)=>({CollectionID:r.CollectionID,rowStart:i+1,rowEnd:i+1,rowCount:1,SiteID:r.SiteID}));
  server.encryptedRows=await encrypted(base);
  server.encryptedIndex=await encrypted(server.index);
  if(!deltaRows?.length){server.deltas=[];return;}
  const meta={deltaId:"d"+version,schemaVersion:1,firestoreDocumentIds:["sub"],submissionIds:["sub"],collectionIds:[deltaRows[0].CollectionID],rowCount:deltaRows.length,rowChunkCount:1,status:"Published"};
  meta.checksum=await publishedChecksum(meta,deltaRows);
  server.deltas=[{meta,chunks:[{chunkIndex:0,rows:deltaRows}]}];
}
test("atomic sync, persisted offline reads, malformed server data, quota failure, and fresh-origin helper recovery",async()=>{
  try {
    installBrowser();
    const svc=await import("../src/services/snapshotService.ts");
    const base={CollectionID:"base",SiteID:"A",Quantity:1},delta={CollectionID:"delta",SiteID:"B",Quantity:2};
    await stage("v1",[base],[delta]);
    const releaseRow={FlatRowID:"NAIADD_TEST_BATCH_1","Release Event":"NAIADD_TEST","Release Count":123,Dataset:"BrianReleaseDatabase"};
    const meta={deltaId:"release-delta",schemaVersion:1,firestoreDocumentIds:["release"],submissionIds:["release"],collectionIds:["release"],rowCount:1,rowChunkCount:1,status:"Published"};
    meta.checksum=await publishedChecksum(meta,[releaseRow]);
    server.releases=[{meta,chunks:[{chunkIndex:0,rows:[releaseRow]}]}];
    const result=await svc.forceSyncSnapshot();
    assert.equal(result.state,"updated");assert.equal(result.helperSynced,true);
    assert.deepEqual(await svc.readProductionRows(),[base,delta]);
    assert.equal((await svc.readReleaseSnapshotRows()).length,1796);
    assert.deepEqual((await svc.readReleaseSnapshotRows()).at(-1),releaseRow);
    assert.equal((await svc.getProductionCollectionIndex()).length,2);
    assert.deepEqual(await svc.readProductionCollectionRows("delta"),[delta]);
    // Migrate the exact 1,795 historical rows without retiring the active release delta.
    const historical=JSON.parse(readFileSync(new URL("../public/data/distributions/observations/release-output/part-0001.json",import.meta.url),"utf8"));
    const releaseKey="34".repeat(64), releaseVersion="access-hosted-test";
    server.encryptedRelease=await encrypted({format:RELEASE_HOSTED_FORMAT,version:releaseVersion,rows:historical},releaseKey);
    server.releaseConfig={schemaVersion:1,active:true,format:RELEASE_HOSTED_FORMAT,version:releaseVersion,snapshotUrl:"https://fixture/release",snapshotKey:releaseKey,
      baseChecksum:await releaseBaseChecksum(historical),rowCount:historical.length,payloadHmac:JSON.parse(server.encryptedRelease).hmac};
    const hosted=await svc.forceSyncSnapshot();
    assert.match(hosted.message,/access-hosted-test; hosted base/);
    const hostedDataset=await svc.readReleaseSnapshotDataset();
    assert.equal(hostedDataset.baseVersion,releaseVersion);
    assert.equal(hostedDataset.hosted,true);
    assert.equal(hostedDataset.publishedRowCount,1);
    assert.equal(hostedDataset.rows.length,1796);
    const beforeDownloads=server.releaseDownloads;
    const beforeRevision=svc.getProductionRevision();
    await svc.forceSyncSnapshot();
    assert.equal(server.releaseDownloads,beforeDownloads+1);
    assert.equal(svc.getProductionRevision(),beforeRevision);
    assert.deepEqual(await svc.readReleaseSnapshotRows(),[...historical,releaseRow]);
    const releaseConfig=server.releaseConfig;
    server.failRelease=true;
    await assert.rejects(svc.forceSyncSnapshot(),/503/);
    server.failRelease=false;
    server.releaseConfig=null;
    await assert.rejects(svc.forceSyncSnapshot(),/configuration is missing/);
    server.releaseConfig=releaseConfig;
    const validRelease=server.encryptedRelease;
    const forged=JSON.parse(validRelease);
    forged.ciphertext=(forged.ciphertext[0]==="A"?"B":"A")+forged.ciphertext.slice(1);
    server.encryptedRelease=JSON.stringify(forged);
    await assert.rejects(svc.forceSyncSnapshot(),/integrity verification/);
    server.encryptedRelease=validRelease;
    // A manifest that accidentally incorporates an active delta must not
    // duplicate biological data or commit a partial database.
    const overlapping=[...historical,releaseRow];
    server.encryptedRelease=await encrypted({format:RELEASE_HOSTED_FORMAT,version:releaseVersion,rows:overlapping},releaseKey);
    server.releaseConfig={...releaseConfig,baseChecksum:await releaseBaseChecksum(overlapping),rowCount:overlapping.length,payloadHmac:JSON.parse(server.encryptedRelease).hmac};
    await assert.rejects(svc.forceSyncSnapshot(),/Duplicate or missing release flat-row identity/);
    server.releaseConfig=releaseConfig;
    server.encryptedRelease=validRelease;
    assert.deepEqual(await svc.readReleaseSnapshotRows(),[...historical,releaseRow]);
    assert.equal(helperBundle.meta.version,"v1");
    const before=server.reads;
    navigator.onLine=false;auth.currentUser=null;
    assert.deepEqual(await svc.readProductionRows(),[base,delta]);
    assert.equal((await svc.forceSyncSnapshot()).state,"cached");
    assert.equal(server.reads,before);
    navigator.onLine=true;auth.currentUser={uid:"test"};
    await stage("v2",[{...base,Quantity:3}],[]);
    server.failIndex=true;
    await assert.rejects(svc.forceSyncSnapshot(),/503/);
    server.failIndex=false;
    assert.equal(svc.getCachedSnapshotMetadata().version,"v1");
    assert.deepEqual(await svc.readProductionRows(),[base,delta]);
    await stage("v2",[{...base,Quantity:3}],[delta]);
    server.deltas[0].chunks[0].rows=[{...delta,Quantity:99}];
    await assert.rejects(svc.forceSyncSnapshot(),/checksum/);
    assert.equal(svc.getCachedSnapshotMetadata().version,"v1");
    await stage("v2",[{...base,Quantity:3}],[]);
    server.failWrite=true;
    await assert.rejects(svc.forceSyncSnapshot(),/quota/);
    server.failWrite=false;
    assert.deepEqual(await svc.readProductionRows(),[base,delta]);
    assert.equal(helperBundle.meta.version,"v1");
    await svc.forceSyncSnapshot();
    assert.deepEqual(await svc.readProductionRows(),[{...base,Quantity:3}]);
    assert.equal(helperBundle.meta.version,"v2");
    // A separate browser origin starts with empty storage and no Firebase login.
    installBrowser();navigator.onLine=false;auth.currentUser=null;
    const readsBeforeRestore=server.reads;
    const releaseDownloadsBeforeRestore=server.releaseDownloads;
    const fresh=await import("../src/services/snapshotService.ts?offline-origin");
    assert.equal(await fresh.restoreSnapshotFromHelper(),true);
    assert.deepEqual(await fresh.readProductionRows(),[{...base,Quantity:3}]);
    assert.equal(fresh.getCachedSnapshotMetadata().version,"v2");
    assert.deepEqual((await fresh.readReleaseSnapshotRows()).at(-1),releaseRow);
    navigator.onLine=true;auth.currentUser={uid:"test"};
    server.releases=[];
    const oldRevision=fresh.getProductionRevision();
    await fresh.forceSyncSnapshot();
    assert.equal((await fresh.readReleaseSnapshotRows()).length,1795);
    assert.notEqual(fresh.getProductionRevision(),oldRevision);
    assert.deepEqual(await fresh.readProductionRows(),[{...base,Quantity:3}]);
  } finally {hook.deregister();delete globalThis.__naiaddTest;}
});
