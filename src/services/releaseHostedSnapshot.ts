// A separate encrypted historical release base, using the survey snapshot's
// encrypt-then-MAC contract but a different key and versioned plaintext schema.
import { releaseBaseChecksum } from "./releaseSnapshotModel.ts";
import type { DataRow } from "./productionDataModel.ts";

export const RELEASE_ENCRYPTION_FORMAT = "NAIADD_AES_256_CBC_HMAC_SHA256_V1";
export const RELEASE_HOSTED_FORMAT = "NAIADD_RELEASE_BASE_V1";
export const RELEASE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export type HostedReleaseConfig = {
  schemaVersion: 1; active: true; format: typeof RELEASE_HOSTED_FORMAT;
  version: string; snapshotUrl: string; snapshotKey: string;
  baseChecksum: string; rowCount: number; payloadHmac: string;
};
const hex64 = /^[0-9a-f]{64}$/;
function validBase64(s: string): boolean {
  // Avoid a repeated-group regexp on multi-megabyte ciphertext.
  if (!s.length || s.length % 4 || /[^A-Za-z0-9+/=]/.test(s)) return false;
  const padding = s.indexOf("=");
  return padding === -1 || (padding === s.length - 1) || (padding === s.length - 2 && s.endsWith("=="));
}
function decode(s: unknown): Uint8Array<ArrayBuffer> {
  if (typeof s !== "string" || !validBase64(s)) throw new Error("Invalid hosted release encryption field.");
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
export function parseHostedReleaseConfig(value: unknown): HostedReleaseConfig {
  const c = value as HostedReleaseConfig;
  if (!c || c.schemaVersion !== 1 || c.active !== true || c.format !== RELEASE_HOSTED_FORMAT ||
      typeof c.version !== "string" || !RELEASE_VERSION_PATTERN.test(c.version) ||
      typeof c.snapshotKey !== "string" || !/^[0-9a-fA-F]{128}$/.test(c.snapshotKey) ||
      typeof c.baseChecksum !== "string" || !hex64.test(c.baseChecksum) ||
      !Number.isSafeInteger(c.rowCount) || c.rowCount <= 0 ||
      typeof c.payloadHmac !== "string" || decode(c.payloadHmac).length !== 32 ||
      typeof c.snapshotUrl !== "string")
    throw new Error("Hosted release configuration is incomplete or inactive.");
  let url: URL;
  try { url = new URL(c.snapshotUrl); } catch { throw new Error("Hosted release snapshot URL is invalid."); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Hosted release snapshot must use an HTTPS URL without credentials or a fragment.");
  return { schemaVersion:1, active:true, format:RELEASE_HOSTED_FORMAT, version:c.version,
    snapshotUrl:c.snapshotUrl, snapshotKey:c.snapshotKey.toLowerCase(), baseChecksum:c.baseChecksum,
    rowCount:c.rowCount, payloadHmac:c.payloadHmac };
}
export function sameHostedReleaseConfig(a: HostedReleaseConfig | null,b: HostedReleaseConfig | null): boolean {
  // Both objects are normalized in explicit field order by the parser.
  return JSON.stringify(a) === JSON.stringify(b);
}
export async function hostedReleaseFingerprint(c: HostedReleaseConfig): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(c)));
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}
export function assertValidReleaseBaseRows(rows: unknown): asserts rows is DataRow[] {
  if (!Array.isArray(rows) || !rows.length) throw new Error("Hosted release base has no rows.");
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid hosted release row.");
    const id = String(row.FlatRowID ?? "").trim();
    if (!id || ids.has(id)) throw new Error("Duplicate or missing release flat-row identity.");
    ids.add(id);
  }
}
export async function decryptHostedRelease(text: string,c: HostedReleaseConfig): Promise<DataRow[]> {
  const p = JSON.parse(text) as {format?:unknown;iv?:unknown;ciphertext?:unknown;hmac?:unknown};
  if (!p || p.format !== RELEASE_ENCRYPTION_FORMAT || p.hmac !== c.payloadHmac)
    throw new Error("Hosted release envelope does not match its configured HMAC or format.");
  const iv = decode(p.iv), ciphertext = decode(p.ciphertext), mac = decode(p.hmac);
  if (iv.length !== 16 || !ciphertext.length || ciphertext.length % 16 !== 0 || mac.length !== 32)
    throw new Error("Hosted release encryption envelope is malformed.");
  const bytes = Uint8Array.from(c.snapshotKey.match(/../g) ?? [],b=>parseInt(b,16));
  const hmacKey = await crypto.subtle.importKey("raw",bytes.slice(32),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  const header = new TextEncoder().encode(RELEASE_ENCRYPTION_FORMAT);
  const input = new Uint8Array(header.length + iv.length + ciphertext.length);
  input.set(header); input.set(iv,header.length); input.set(ciphertext,header.length+iv.length);
  if (!await crypto.subtle.verify("HMAC",hmacKey,mac,input))
    throw new Error("Hosted release snapshot integrity verification failed.");
  const aes = await crypto.subtle.importKey("raw",bytes.slice(0,32),{name:"AES-CBC"},false,["decrypt"]);
  const plain = await crypto.subtle.decrypt({name:"AES-CBC",iv},aes,ciphertext);
  const payload = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain)) as {format?:unknown;version?:unknown;rows?:unknown};
  if (!payload || payload.format !== RELEASE_HOSTED_FORMAT || payload.version !== c.version)
    throw new Error("Hosted release plaintext version or format does not match its configuration.");
  assertValidReleaseBaseRows(payload.rows);
  if (payload.rows.length !== c.rowCount || await releaseBaseChecksum(payload.rows) !== c.baseChecksum)
    throw new Error("Hosted release snapshot row count or checksum mismatch.");
  return payload.rows;
}
export async function downloadHostedRelease(c: HostedReleaseConfig): Promise<DataRow[]> {
  const response = await fetch(c.snapshotUrl,{cache:"no-store",credentials:"omit",signal:AbortSignal.timeout(120000)});
  if (!response.ok) throw new Error("Hosted release snapshot download failed ("+response.status+").");
  return decryptHostedRelease(await response.text(),c);
}
