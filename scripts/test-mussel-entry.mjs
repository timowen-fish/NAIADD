// Pure model and spreadsheet transport checks; no Firebase or browser required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import {
  EDITOR_PAGE_SIZE, PREVIEW_PAGE_SIZE, emptyMusselRow, rowHasData, nextMussel,
  fillMusselColumn, updateMusselField, pageBounds, rowPage, hydrateMusselRuns,
  serializeMusselRuns, resizeMusselRuns, mergeImportedRuns, incompleteRows,
} from "../src/services/musselEntryModel.ts";
import { parseDelimited, parseMusselSpreadsheet } from "../src/services/musselSpreadsheet.ts";
import { openWorkbookZip } from "../src/services/musselWorkbook.ts";
const specimen = (n = 1) => ({ ...emptyMusselRow(), ScientificName: "Test mussel", BOVA: "00123", Quantity: n, Condition: "Live", Size: String(n), SexMaturity: "Unknown", SpecimenNotes: `Record ${n}` });

test("Next Mussel reuses a blank preallocated row instead of appending", () => {
  const rows = [specimen(), ...Array.from({length: 50}, emptyMusselRow)];
  const result = nextMussel(rows, true);
  assert.equal(result.index, 1);
  assert.equal(result.rows.length, 51);
  assert.equal(result.rows[1].ScientificName, "Test mussel");
  assert.equal(result.rows[1].BOVA, "00123");
  assert.equal(result.rows[1].Size, "");
  assert.equal(result.rows[1].SpecimenNotes, "");
  assert.equal(result.field, "Quantity");
  assert.equal(rows[1].ScientificName, "");
});

test("Next Mussel never overwrites a partially entered row and appends only when necessary", () => {
  const partial = { ...emptyMusselRow(), SpecimenNotes: "Keep me", Quantity: 0 };
  const rows = [specimen(), partial];
  assert.equal(rowHasData(partial), true);
  const next = nextMussel(rows, true);
  assert.equal(next.index, 2);
  assert.equal(next.rows[1], partial);
  assert.equal(next.rows.length, 3);
  assert.equal(incompleteRows(next.rows), 1);
});

test("New Mussel targets a blank row without copying biological values", () => {
  const rows = [specimen(), emptyMusselRow(), emptyMusselRow()];
  const result = nextMussel(rows, false);
  assert.equal(result.index, 1);
  assert.equal(result.rows.length, 3);
  assert.deepEqual(result.rows[1], emptyMusselRow());
});

test("editor and preview use bounded pages for thousands of observations", () => {
  for (const size of [EDITOR_PAGE_SIZE, PREVIEW_PAGE_SIZE]) {
    const length = 10001;
    for (let page = 0; page < Math.ceil(length/size); page++) {
      const bounds = pageBounds(length, page, size);
      assert.ok(bounds.end - bounds.start <= size);
    }
    assert.equal(pageBounds(length, 99999, size).end, length);
  }
  assert.equal(rowPage(49), 0);
  assert.equal(rowPage(50), 1);
});

test("column fill across pages changes only the chosen field, preserving other rows", () => {
  const all = Array.from({length: 120}, (_, i) => specimen(i + 1));
  all[0].Condition = "Fresh Dead";
  const filled = fillMusselColumn(all, 0, 101, "Condition");
  assert.equal(filled[101].Condition, "Fresh Dead");
  assert.equal(filled[102], all[102]);
  assert.equal(filled[101].Size, all[101].Size);
  assert.equal(all[101].Condition, "Live");
  assert.equal(fillMusselColumn(all, 2, 1, "Condition"), all);
});

test("species fill copies matching BOVA and leaves existing quantities and notes", () => {
  const original = [specimen(), { ...emptyMusselRow(), Quantity: 9, SpecimenNotes: "preserve" }, emptyMusselRow()];
  const filled = fillMusselColumn(original, 0, 2, "ScientificName");
  assert.equal(filled[1].BOVA, "00123");
  assert.equal(filled[1].Quantity, 9);
  assert.equal(filled[1].SpecimenNotes, "preserve");
  assert.equal(filled[2].Quantity, 1);
});

test("an unchanged scientific name never loses imported BOVA on blur", () => {
  const rows = [specimen()];
  assert.equal(updateMusselField(rows, 0, "ScientificName", "Test mussel"), rows);
  const changed = updateMusselField(rows, 0, "ScientificName", "New mussel", "54321");
  assert.equal(changed[0].BOVA, "54321");
  assert.equal(updateMusselField(changed, 0, "ScientificName", "Custom name")[0].BOVA, "");
});

test("equal group names do not merge distinct numbered sample groups", () => {
  const row = specimen();
  const runs = hydrateMusselRuns([
    {...row, RunN: 1, CustomRunName: "Same name", SamplePass: 1},
    {...row, RunN: 2, CustomRunName: "Same name", SamplePass: 1},
  ]);
  assert.equal(runs.length, 2);
  assert.deepEqual(serializeMusselRuns(runs).map(r => r.RunN), [1,2]);
});

test("sparse and unusually high group/pass numbers never allocate huge arrays", () => {
  const runs = hydrateMusselRuns([{...specimen(), RunN: 99000000, SamplePass: 90000000}]);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].passes.length, 1);
  const serialized = serializeMusselRuns(runs);
  assert.equal(serialized[0].RunN, 99000000);
  assert.equal(serialized[0].SamplePass, 90000000);
});

test("partial rows and empty-pass effort survive a complete workflow roundtrip", () => {
  const inputs = [
    {...specimen(), CustomRunName: "A", RunN: 1, SamplePass: 1, RunEffort: 1.25},
    {...emptyMusselRow(), SpecimenNotes: "partial note", RunN: 1, CustomRunName: "A", SamplePass: 1, RunEffort: 1.25},
    {...emptyMusselRow(), ScientificName: "No Specimen", Quantity: 0, RunN: 1, CustomRunName:"A", SamplePass: 2, RunEffort: 3},
  ];
  const saved = serializeMusselRuns(hydrateMusselRuns(inputs), "S123");
  assert.equal(saved.length, 3);
  assert.equal(saved[1].SpecimenNotes, "partial note");
  assert.equal(saved[2].RunEffort, 3);
  assert.equal(saved[2].ScientificName, "No Specimen");
  assert.deepEqual(serializeMusselRuns(hydrateMusselRuns(saved), "S123"), saved);
});

test("adding a sample group does not add artificial passes to existing sparse groups", () => {
  const runs = hydrateMusselRuns([
    {...specimen(),RunN:1,SamplePass:1},
    {...specimen(),RunN:2,SamplePass:1},
    {...specimen(),RunN:2,SamplePass:2},
  ]);
  const next = resizeMusselRuns(runs, 3, 2, false);
  assert.deepEqual(next.map(run => run.passes.length), [1,2,2]);
  assert.equal(next[0], runs[0]);
});

test("CSV and Excel clipboard preserve embedded quotes, newlines, commas and BOVA zeros", () => {
  const csv = '\uFEFFScientificName,Quantity,Size,BOVA,SpecimenNotes\r\n"Test mussel",2,"10,5",00123,"Line 1\nLine ""2"""\r\n';
  const data = parseMusselSpreadsheet(parseDelimited(csv));
  assert.equal(data.rows[0].BOVA, "00123");
  assert.equal(data.rows[0].Size, "10,5");
  assert.equal(data.rows[0].SpecimenNotes, 'Line 1\nLine "2"');
  assert.equal(parseMusselSpreadsheet(parseDelimited("ScientificName\tQuantity\r\nTest mussel\t7")).rows[0].Quantity, 7);
  assert.throws(() => parseDelimited('ScientificName,Quantity\n"unclosed,3'), /not closed/);
});

test("spreadsheet errors reject the batch instead of silently dropping rows/fields", () => {
  const invalid = [
    [["ScientificName","Quantity"],["Test", 2],["", 8]],
    [["ScientificName","Quantity"],["Test", 0]],
    [["ScientificName","Quantity"],["Test", 2.5]],
    [["ScientificName","Quantity","Extra"],["Test", 3, "important"]],
    [["ScientificName","Quantity","SiteID"],["Test", 3, "different"]],
    [["ScientificName","Quantity","RunN","CustomRunName"],["Test", 2, 1, "a"],["Test", 3, 1, "b"]],
  ];
  for (const matrix of invalid) assert.throws(() => parseMusselSpreadsheet(matrix, "current"), /Spreadsheet row/);
});

test("spreadsheet append preserves existing rows and rejects incompatible group names or effort", () => {
  const existing = hydrateMusselRuns([{...specimen(),RunN:1,CustomRunName:"X",RunEffort:2,SamplePass:1}]);
  const extra = hydrateMusselRuns([{...specimen(2),RunN:1,CustomRunName:"X",RunEffort:2,SamplePass:1}]);
  assert.equal(serializeMusselRuns(mergeImportedRuns(existing,extra)).length,2);
  assert.equal(existing[0].passes[0].mussels.length,1);
  assert.throws(() => mergeImportedRuns(existing, hydrateMusselRuns([{...specimen(),RunN:1,CustomRunName:"Y"}])), /different name/);
  assert.throws(() => mergeImportedRuns(existing, hydrateMusselRuns([{...specimen(),RunN:1,CustomRunName:"X",RunEffort:3}])), /Effort differs/);
});

for (const form of ["standard_mussel", "quads", "musselrama"]) {
  test(`5,000-row spreadsheet roundtrip through shared ${form} model preserves every record`, () => {
    const matrix = [["RunN","CustomRunName","SamplePass","RunEffort","ScientificName","BOVA","Quantity","Size","SexMaturity","Condition","QualAbundance","SpecimenNotes"]];
    for (let i=0;i<5000;i++) matrix.push([i%2+1,"Same name",i%3+1,5,"Test mussel","00123",i+1,String(i), "Unknown","Live","Common",`ID-${i}`]);
    const imported = parseMusselSpreadsheet(matrix,"S1");
    const saved = serializeMusselRuns(hydrateMusselRuns(imported.rows),"S1");
    assert.equal(saved.length,5000);
    const restored = serializeMusselRuns(hydrateMusselRuns(JSON.parse(JSON.stringify(saved))),"S1");
    assert.deepEqual(restored,saved);
    assert.equal(new Set(saved.map(r=>r.SpecimenNotes)).size,5000);
    assert.equal(saved.reduce((s,r)=>s+r.Quantity,0),12502500);
    assert.equal(saved[0].BOVA,"00123");
  });
}

function crc(bytes) {
  let value=0xffffffff;
  for (const b of bytes) { value ^= b; for(let i=0;i<8;i++) value=(value>>>1)^((value&1)?0xedb88320:0); }
  return (value^0xffffffff)>>>0;
}
function zipPart(name, text, badCRC=false, sizeOverride) {
  const filename=Buffer.from(name), raw=Buffer.from(text), compressed=deflateRawSync(raw);
  const checksum=badCRC ? 0 : crc(raw), size=sizeOverride??raw.length;
  const local=Buffer.alloc(30); local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(8,8);
  local.writeUInt32LE(checksum,14); local.writeUInt32LE(compressed.length,18); local.writeUInt32LE(size,22); local.writeUInt16LE(filename.length,26);
  const central=Buffer.alloc(46); central.writeUInt32LE(0x02014b50,0); central.writeUInt16LE(20,4); central.writeUInt16LE(20,6); central.writeUInt16LE(8,10);
  central.writeUInt32LE(checksum,16); central.writeUInt32LE(compressed.length,20); central.writeUInt32LE(size,24); central.writeUInt16LE(filename.length,28);
  const end=Buffer.alloc(22); end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(1,8); end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+filename.length,12); end.writeUInt32LE(local.length+filename.length+compressed.length,16);
  return Uint8Array.from(Buffer.concat([local,filename,compressed,central,filename,end])).buffer;
}
test("native XLSX ZIP reader handles deflated parts and verifies integrity", async () => {
  const content="<worksheet>sample</worksheet>";
  assert.equal(await openWorkbookZip(zipPart("xl/worksheets/sheet1.xml",content)).read("xl/worksheets/sheet1.xml"), content);
  await assert.rejects(openWorkbookZip(zipPart("xl/worksheets/sheet1.xml",content,true)).read("xl/worksheets/sheet1.xml"), /integrity/);
});
test("native XLSX ZIP reader rejects false or excessive expanded sizes and malformed ZIP", async () => {
  await assert.rejects(openWorkbookZip(zipPart("part","a".repeat(100),false,1)).read("part"), /expanded size/);
  await assert.rejects(openWorkbookZip(zipPart("part","abc",false,99*1024*1024)).read("part"), /decompression limit/);
  assert.throws(() => openWorkbookZip(new ArrayBuffer(20)), /Invalid/);
});

test("a no-specimen marker cannot erase or conflict with actual specimens in the same pass", () => {
  assert.throws(() => parseMusselSpreadsheet([["ScientificName","Quantity"],["No Specimen",0],["Test mussel",1]]), /cannot be mixed/);
  const real = hydrateMusselRuns([{...specimen(),RunN:1,SamplePass:1}]);
  const empty = hydrateMusselRuns([{...emptyMusselRow(),ScientificName:"No Specimen",Quantity:0,RunN:1,SamplePass:1}]);
  assert.throws(() => mergeImportedRuns(real,empty), /contains observations/);
});
test("name-only rows with numbered groups resolve to a unique matching group", () => {
  const data = parseMusselSpreadsheet([["RunN","CustomRunName","ScientificName","Quantity"],["","A","Test",1],[7,"A","Test",1]]);
  assert.deepEqual(data.rows.map(r=>r.RunN),[7,7]);
  assert.throws(() => parseMusselSpreadsheet([["RunN","CustomRunName","ScientificName","Quantity"],[1,"A","Test",1],[2,"A","Test",1],["","A","Test",1]]), /more than one numbered group/);
});
