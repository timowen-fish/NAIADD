// Read-only XLSX support using browser-native ZIP deflate and XML parsing.
// No formula execution, macros, external resource resolution, or new dependencies.
import { MAX_IMPORT_ROWS } from "./musselEntryModel.ts";

const MAX_FILE = 25 * 1024 * 1024;
const MAX_PART = 48 * 1024 * 1024;
const MAX_TOTAL = 80 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
type ZipPart = { method: number; compressed: number; size: number; offset: number; crc: number };
const decoder = new TextDecoder("utf-8", { fatal: true });

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

export function openWorkbookZip(buffer: ArrayBuffer) {
  if (buffer.byteLength > MAX_FILE) throw new Error("Excel workbook exceeds 25 MB.");
  const data = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const u16 = (offset: number) => data.getUint16(offset, true);
  const u32 = (offset: number) => data.getUint32(offset, true);
  let end = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === buffer.byteLength) { end = i; break; }
  }
  if (end < 0 || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) throw new Error("Invalid or unsupported XLSX archive.");
  const count = u16(end + 10), directorySize = u32(end + 12), directoryStart = u32(end + 16);
  if (count > MAX_ENTRIES || directoryStart + directorySize > end) throw new Error("Excel archive directory is invalid or too large.");
  const parts = new Map<string, ZipPart>();
  let cursor = directoryStart;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > directoryStart + directorySize || u32(cursor) !== 0x02014b50) throw new Error("Corrupt XLSX directory.");
    const flags = u16(cursor + 8), method = u16(cursor + 10);
    const crc = u32(cursor + 16), compressed = u32(cursor + 20), size = u32(cursor + 24);
    const nameLength = u16(cursor + 28), extra = u16(cursor + 30), comment = u16(cursor + 32);
    const offset = u32(cursor + 42), entryEnd = cursor + 46 + nameLength + extra + comment;
    if (entryEnd > directoryStart + directorySize || offset + 30 > directoryStart || flags & 1) throw new Error("Encrypted or corrupt XLSX entries are not supported.");
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (parts.has(name)) throw new Error("XLSX contains duplicate archive parts.");
    parts.set(name, { method, compressed, size, offset, crc });
    cursor = entryEnd;
  }
  let total = 0;
  return {
    has: (path: string) => parts.has(path),
    async read(path: string): Promise<string> {
      const entry = parts.get(path);
      if (!entry) throw new Error(`Excel workbook is missing ${path}.`);
      const { method, compressed, size, offset, crc } = entry;
      if (size > MAX_PART || total + size > MAX_TOTAL || u32(offset) !== 0x04034b50 || u16(offset + 8) !== method) {
        throw new Error("Excel workbook part is invalid or exceeds the decompression limit.");
      }
      const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
      if (start + compressed > directoryStart) throw new Error("Excel workbook data is truncated.");
      let output: Uint8Array;
      if (method === 0) {
        if (compressed !== size) throw new Error("Invalid uncompressed XLSX part.");
        output = bytes.subarray(start, start + size);
      } else if (method === 8) {
        // Bound output while reading, even if an archive lies about its size.
        const stream = new Blob([buffer.slice(start, start + compressed)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            length += next.value.byteLength;
            if (length > size || length > MAX_PART) throw new Error("Excel workbook exceeded its declared expanded size.");
            chunks.push(next.value);
          }
        } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
        finally { reader.releaseLock(); }
        output = new Uint8Array(length);
        let position = 0;
        for (const chunk of chunks) { output.set(chunk, position); position += chunk.byteLength; }
      } else throw new Error("Unsupported XLSX compression method.");
      if (output.byteLength !== size || crc32(output) !== crc) throw new Error("Excel workbook part failed its integrity check.");
      total += output.byteLength;
      return decoder.decode(output);
    },
  };
}

function xml(text: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("External or custom XML entities are not allowed in workbook files.");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("Invalid Excel XML.");
  return doc;
}
function nodes(parent: Document | Element, name: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS("*", name));
}
function targetPath(target: string): string {
  // The selected worksheet must be a local package part.
  if (!target || target.includes("\\") || /[:?#]/.test(target)) throw new Error("Unsupported worksheet relationship.");
  const path = target.startsWith("/") ? target.slice(1) : "xl/" + target;
  if (path.split("/").some(part => part === ".." || part === ".") || !path.startsWith("xl/")) throw new Error("Unsupported worksheet path.");
  return path;
}
function stringText(parent: Element) {
  // Exclude phonetic annotation text; concatenate rich-text runs.
  return nodes(parent, "t").filter(t => t.parentElement?.localName !== "rPh").map(t => t.textContent ?? "").join("");
}
function columnIndex(address: string) {
  const prefix = /^([A-Z]+)[1-9][0-9]*$/.exec(address)?.[1];
  if (!prefix) throw new Error("Invalid worksheet cell address.");
  let value = 0;
  for (const c of prefix) value = value * 26 + c.charCodeAt(0) - 64;
  return value - 1;
}

export async function readMusselWorkbook(file: File): Promise<{ matrix: string[][]; sheetName: string; sheetCount: number }> {
  if (file.size > MAX_FILE) throw new Error("Excel workbook exceeds 25 MB.");
  const zip = openWorkbookZip(await file.arrayBuffer());
  const workbook = xml(await zip.read("xl/workbook.xml"));
  const rels = xml(await zip.read("xl/_rels/workbook.xml.rels"));
  const allSheets = nodes(workbook, "sheet");
  const sheet = allSheets.find(s => !["hidden", "veryHidden"].includes(s.getAttribute("state") ?? ""));
  if (!sheet) throw new Error("No visible worksheet found.");
  const relationshipId = sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ||
    sheet.getAttributeNS("http://purl.oclc.org/ooxml/officeDocument/relationships", "id") || sheet.getAttribute("r:id");
  const relation = nodes(rels, "Relationship").find(r => r.getAttribute("Id") === relationshipId);
  if (!relation || relation.getAttribute("TargetMode") === "External" || !relation.getAttribute("Type")?.endsWith("/worksheet")) {
    throw new Error("The first visible sheet is not a supported local worksheet.");
  }
  const relationStrings = nodes(rels, "Relationship").find(r => r.getAttribute("Type")?.endsWith("/sharedStrings"));
  if (relationStrings?.getAttribute("TargetMode") === "External") throw new Error("External shared strings are not supported.");
  const stringsPath = relationStrings ? targetPath(relationStrings.getAttribute("Target") ?? "") : "xl/sharedStrings.xml";
  const shared = zip.has(stringsPath) ? nodes(xml(await zip.read(stringsPath)), "si").map(stringText) : [];
  const document = xml(await zip.read(targetPath(relation.getAttribute("Target") ?? "")));
  const matrix: string[][] = [];
  let lastRow = 0;
  for (const row of nodes(document, "row")) {
    const index = Number(row.getAttribute("r") || lastRow + 1);
    if (!Number.isSafeInteger(index) || index <= lastRow || index > MAX_IMPORT_ROWS + 100) throw new Error("Worksheet row numbers exceed the import limit or are out of order.");
    lastRow = index;
    const cells: string[] = [];
    for (const cell of nodes(row, "c")) {
      const value = nodes(cell, "v")[0]?.textContent ?? "";
      const type = cell.getAttribute("t");
      if (type === "e") throw new Error(`Excel row ${index} contains an error cell. Correct it before import.`);
      if (nodes(cell, "f").length) throw new Error(`Excel row ${index} contains a formula. Paste values into the workbook before import to avoid stale calculated values.`);
      let textValue = value;
      if (type === "inlineStr") textValue = stringText(cell);
      if (type === "s") {
        const sharedIndex = Number(value);
        if (!Number.isSafeInteger(sharedIndex) || sharedIndex < 0 || sharedIndex >= shared.length) throw new Error("Invalid Excel shared string index.");
        textValue = shared[sharedIndex];
      }
      if (type === "b") textValue = value === "1" ? "TRUE" : "FALSE";
      if (textValue === "") continue;
      const column = columnIndex(cell.getAttribute("r") ?? "");
      if (column >= 256) throw new Error(`Excel row ${index} exceeds the supported 256-column limit.`);
      if (cells[column] !== undefined) throw new Error("Duplicate Excel cell address.");
      cells[column] = textValue;
    }
    // Gaps preserve diagnostic worksheet row numbers; they allocate at most the import limit.
    while (matrix.length < index - 1) matrix.push([]);
    matrix.push(Array.from(cells, value => value ?? ""));
  }
  return { matrix, sheetName: sheet.getAttribute("name") ?? "Worksheet", sheetCount: allSheets.length };
}
