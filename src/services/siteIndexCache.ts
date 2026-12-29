// Rebuildable site indexes only; never stores or deletes survey drafts.
const DB_NAME = "naiadd-site-indexes";
const STORE = "indexes";
function openCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Site cache database is blocked."));
    request.onsuccess = () => resolve(request.result);
  });
}
async function cacheTransaction<T>(key: string, value?: T): Promise<T | undefined> {
  const db = await openCache();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore(STORE);
      const request = value === undefined ? store.get(key) : store.put(value, key);
      tx.oncomplete = () => resolve(value === undefined ? request.result as T | undefined : value);
      tx.onabort = () => reject(tx.error || new Error("Site cache transaction aborted."));
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}
export async function writeSiteIndex<T>(key: string, value: T, legacyKeys: string[] = []): Promise<boolean> {
  try { await cacheTransaction(key, value); }
  catch (error) { console.warn("Unable to persist site index:", error); return false; }
  for (const legacyKey of legacyKeys) {
    try { localStorage.removeItem(legacyKey); } catch { /* storage unavailable */ }
  }
  return true;
}
export async function readSiteIndex<T>(key: string, legacyKey: string | undefined, valid: (value: unknown) => value is T, extraKeys: string[] = []): Promise<T | undefined> {
  try {
    const stored = await cacheTransaction<T>(key);
    if (valid(stored)) return stored;
  } catch (error) { console.warn("Unable to read site index:", error); }
  if (!legacyKey) return undefined;
  try {
    const raw = localStorage.getItem(legacyKey);
    if (!raw) return undefined;
    const legacy: unknown = JSON.parse(raw);
    if (!valid(legacy)) return undefined;
    await writeSiteIndex(key, legacy, [legacyKey, ...extraKeys]);
    return legacy;
  } catch { return undefined; }
}
