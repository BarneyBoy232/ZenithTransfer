// Durable record of in-progress large transfers, kept in IndexedDB (the
// browser's own on-disk database, which survives the tab closing and the PC
// restarting). We store the File System Access handle itself — these handles
// can be saved and re-opened in a later session — plus the metadata needed to
// match the two devices back up and carry on.
//
// The partial file already on disk is the real source of truth for "how much
// arrived", so we read its size on resume rather than trusting a saved counter.
// That makes resume correct even if the PC died in the middle of a write.

const DB_NAME = "zenithtransfer-resume";
const STORE = "transfers";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "transferId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Write (or overwrite) one transfer's durable record.
export async function saveTransfer(record) {
  try {
    const db = await openDb();
    await new Promise((res, rej) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ ...record, updatedAt: Date.now() });
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  } catch {
    // Durability is best-effort; a transfer still runs if this fails.
  }
}

// Every durable transfer record (newest first).
export async function listTransfers() {
  try {
    const db = await openDb();
    const all = await new Promise((res, rej) => {
      const tx = db.transaction(STORE, "readonly");
      const r = tx.objectStore(STORE).getAll();
      r.onsuccess = () => res(r.result || []);
      r.onerror = () => rej(r.error);
    });
    db.close();
    return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

// Forget a transfer (it finished, or was cancelled).
export async function deleteTransfer(transferId) {
  try {
    const db = await openDb();
    await new Promise((res, rej) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(transferId);
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}
