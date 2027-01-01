import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
globalThis.qRevision="revision-1";
globalThis.window=new EventTarget();
const data=new Map();
window.localStorage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
registerHooks({resolve(specifier,context,next){
 if(specifier==="../firebase" && context.parentURL?.endsWith("/queryDataSessionService.ts"))return {shortCircuit:true,url:"data:text/javascript,export const auth={currentUser:null};"};
 if(specifier==="./snapshotService" && context.parentURL?.endsWith("/queryDataSessionService.ts"))return {shortCircuit:true,url:"data:text/javascript,export const getProductionRevision=()=>globalThis.qRevision;export const PRODUCTION_DATA_EVENT='datachanged';"};
 return next(specifier,context);
}});
const {saveAppliedQueryData,loadAppliedQueryData,loadQueryDataSession}=await import("../src/services/queryDataSessionService.ts");
test("release-only applied results are versioned and legacy static results require reapplying",()=>{
 const session={...loadQueryDataSession(),dataSources:["release"]};
 saveAppliedQueryData(session,[],[{id:"published"}]);
 assert.equal(loadAppliedQueryData().releaseRecords[0].id,"published");
 assert.equal(loadAppliedQueryData().releaseSource,"hosted");
 const key=[...data.keys()].find(k=>JSON.parse(data.get(k))?.appliedAt);
 const result=JSON.parse(data.get(key));
 delete result.releaseSource;
 data.set(key,JSON.stringify(result));
 assert.equal(loadAppliedQueryData(),null);
 saveAppliedQueryData(session,[],[{id:"published"}]);
 globalThis.qRevision="revision-2";
 assert.equal(loadAppliedQueryData(),null);
 saveAppliedQueryData(session,[],[{id:"new"}]);
 assert.equal(loadAppliedQueryData().releaseRecords[0].id,"new");
});
