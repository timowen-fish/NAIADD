import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { RELEASE_ENCRYPTION_FORMAT, RELEASE_HOSTED_FORMAT, parseHostedReleaseConfig, sameHostedReleaseConfig, hostedReleaseFingerprint, decryptHostedRelease } from "../src/services/releaseHostedSnapshot.ts";
import { releaseBaseChecksum } from "../src/services/releaseSnapshotModel.ts";

const rows = [{FlatRowID:"fixture-1","Release Count":100},{FlatRowID:"fixture-2","Release Count":200}];
const key = Buffer.from("13".repeat(64),"hex");
async function fixture(payloadRows=rows,version="fixture-v1") {
  const iv=Buffer.alloc(16,37),cipher=createCipheriv("aes-256-cbc",key.subarray(0,32),iv);
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify({format:RELEASE_HOSTED_FORMAT,version,rows:payloadRows})),cipher.final()]);
  const hmac=createHmac("sha256",key.subarray(32)).update(RELEASE_ENCRYPTION_FORMAT).update(iv).update(ciphertext).digest("base64");
  return {config:{schemaVersion:1,active:true,format:RELEASE_HOSTED_FORMAT,version,snapshotUrl:"https://fixture/release",snapshotKey:key.toString("hex"),
    baseChecksum:await releaseBaseChecksum(payloadRows),rowCount:payloadRows.length,payloadHmac:hmac},
    envelope:{format:RELEASE_ENCRYPTION_FORMAT,iv:iv.toString("base64"),ciphertext:ciphertext.toString("base64"),hmac}};
}
test("hosted release manifest is strict, normalized and independently fingerprinted",async()=>{
  const {config}=await fixture();
  const c=parseHostedReleaseConfig(config);
  assert.deepEqual(c,config);
  assert.equal(sameHostedReleaseConfig(c,parseHostedReleaseConfig({...config,ignored:"field"})),true);
  assert.notEqual(await hostedReleaseFingerprint(c),await hostedReleaseFingerprint(parseHostedReleaseConfig({...config,snapshotKey:"42".repeat(64)})));
  for(const change of [{active:false},{schemaVersion:2},{format:"survey"},{version:"../bad"},{snapshotKey:"abc"},{baseChecksum:"abc"},{rowCount:0},{rowCount:1.5},{payloadHmac:"bad"},{snapshotUrl:"http://fixture"},{snapshotUrl:"https://a:b@fixture"},{snapshotUrl:"https://fixture/#fragment"}])
    assert.throws(()=>parseHostedReleaseConfig({...config,...change}));
});
test("hosted encrypted base authenticates payload, version, count and checksum",async()=>{
  const {config,envelope}=await fixture();
  const c=parseHostedReleaseConfig(config);
  assert.deepEqual(await decryptHostedRelease(JSON.stringify(envelope),c),rows);
  for(const bad of [{...c,snapshotKey:"44".repeat(64)},{...c,version:"different"},{...c,rowCount:5},{...c,baseChecksum:"0".repeat(64)}])
    await assert.rejects(decryptHostedRelease(JSON.stringify(envelope),bad));
  const tampered={...envelope,iv:Buffer.alloc(16,38).toString("base64")};
  await assert.rejects(decryptHostedRelease(JSON.stringify(tampered),c),/integrity/);
  await assert.rejects(decryptHostedRelease(JSON.stringify({ok:false,error:"Release snapshot unavailable"}),c),/envelope/);
  const duplicate=await fixture([rows[0],rows[0]]);
  await assert.rejects(decryptHostedRelease(JSON.stringify(duplicate.envelope),parseHostedReleaseConfig(duplicate.config)),/Duplicate/);
});
test("Apps Script serves only allowlisted encrypted version, never arbitrary IDs or private fields",async()=>{
  const {envelope}=await fixture();
  const code=await readFile(new URL("./release-hosting/Code.gs",import.meta.url),"utf8");
  let reads=0, file={...envelope,snapshotKey:"never expose this"};
  const ctx={
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>k==="NAIADD_RELEASE_FILE_fixture-v1"?"known-encrypted-file":null})},
    DriveApp:{getFileById:id=>{reads++;assert.equal(id,"known-encrypted-file");return {getBlob:()=>({getDataAsString:()=>JSON.stringify(file)})}}},
    ContentService:{MimeType:{JSON:"json"},createTextOutput:value=>({setMimeType:()=>value})}
  };
  runInNewContext(code,ctx);
  for(const parameters of [{},{version:"../bad"},{version:"missing",fileId:"arbitrary"}]) assert.equal(JSON.parse(ctx.doGet({parameter:parameters})).ok,false);
  assert.equal(reads,0);
  assert.deepEqual(JSON.parse(ctx.doGet({parameter:{version:"fixture-v1",fileId:"arbitrary"}})),envelope);
  file=rows;assert.equal(JSON.parse(ctx.doGet({parameter:{version:"fixture-v1"}})).ok,false);
});
