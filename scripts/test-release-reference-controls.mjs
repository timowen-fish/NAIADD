import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { releaseSingleChoices, filterSingleChoices, customSingleChoice } from "../src/services/singleReferenceChoiceModel.ts";

test("release single choice preserves saved unknown values and raw codes", () => {
  assert.deepEqual(releaseSingleChoices(["Tagged","Untagged","Tagged",""],"Imported"), [
    {value:"",label:"Select…"},{value:"Imported",label:"Imported (saved)"},
    {value:"Tagged",label:"Tagged"},{value:"Untagged",label:"Untagged"},
  ]);
  assert.deepEqual(releaseSingleChoices(["000125","Unknown"],"000125").map(v=>v.value), ["","000125","Unknown"]);
});
test("filter matches labels and raw values without changing the original option", () => {
  const choices = [{value:"064000",label:"Mucket"}, {value:"00",label:"Unknown"}];
  assert.deepEqual(filterSingleChoices(choices,"  MUCK "), [choices[0]]);
  assert.deepEqual(filterSingleChoices(choices,"064"), [choices[0]]);
  assert.equal(filterSingleChoices(choices,""), choices);
  assert.deepEqual(filterSingleChoices(choices,"unlisted"), []);
});
test("custom single values are explicit and do not duplicate known choices", () => {
  const choices = releaseSingleChoices(["Active","Alive"],"");
  assert.equal(customSingleChoice(choices,"  Active "),"");
  assert.equal(customSingleChoice(choices,"alive"),"");
  assert.equal(customSingleChoice(choices,"   "),"");
  assert.equal(customSingleChoice(choices,"  Unlisted hatchery  "),"Unlisted hatchery");
});
test("release workflow uses the common styled controls, retaining fixed and editable picklist semantics", async () => {
  const source = await readFile(new URL("../src/pages/data-entry/ReleaseWorkflowSteps.tsx", import.meta.url),"utf8");
  assert.doesNotMatch(source, /<select\b|<datalist\b/);
  assert.match(source,/onCustomValue=\{spec.type !== "select" \? change : undefined\}/);
  assert.match(source,/spec.type === "multi" \? <MultiReferenceSelect/);
  assert.match(source,/label="Batch" value=\{String\(index\)\}/);
  assert.match(source,/Common Name \(auto-filled\)/);
  assert.match(source,/BOVA code \(auto-filled\)/);
  assert.match(source,/onSelect=\{selected=>edit\(\{"Scientific Name":selected\?\.ScientificName\?\?"","Common Name":selected\?\.CommonName\?\?"",BOVA:selected\?\.BOVA\?\?""\}\)\}/);
});
