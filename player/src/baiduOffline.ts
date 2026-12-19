/**
 * Local persistence for the "导入同步文件夹" (C) flow.
 *
 * Baidu's desktop client downloads/syncs files to the user's disk. The user
 * then picks that folder here; the browser keeps a private copy of each media
 * Blob in IndexedDB so a refresh on the same origin can restore the queue
 * without touching the source folder again. Nothing is uploaded and no
 * absolute path is ever sent anywhere.
 */

const DB_NAME = "tingyu-sync-folder";
const DB_VERSION = 1;
const STORE_NAME = "files";

export interface SyncFolderRecord {
  /** Relative path inside the chosen folder (or the bare file name). */
  path: string;
  name: string;
  size: number;
  type: string;
  lastModified: number;
  video: boolean;
  savedAt: number;
  blob: Blob;
}

export interface SyncFolderInput {
  path: string;
  file: File;
}

const MEDIA_RE = /\.(mp3|m4a|aac|wav|flac|ogg|opus|mp4|mov|mkv|webm|avi)$/i;

export function isSyncMediaFile(name: string, type: string): boolean {
  return (
    type.startsWith("audio/") ||
    type.startsWith("video/") ||
    MEDIA_RE.test(name)
  );
}

export function isSyncVideoFile(name: string, type: string): boolean {
  return type.startsWith("video/") || /\.(mp4|mov|mkv|webm|avi)$/i.test(name);
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "path" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

/** Whether persistent browser storage can be opened at all. */
export async function isSyncFolderStorageAvailable(): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  db.close();
  return true;
}

/**
 * Materialize an independent Blob from a picked File.
 *
 * A `File` handed to us by an <input type="file"> is a live reference to the
 * source path. If the user renames or moves that folder afterwards, the
 * reference goes stale and any later read (including IndexedDB's structured
 * clone during `put`) may yield nothing. Reading the bytes now through a
 * stream (sequentially, one file at a time) copies the data into a fresh Blob
 * that IndexedDB can persist on its own.
 */
async function readIndependentBlob(file: File): Promise<Blob> {
  const type = file.type || "application/octet-stream";
  if (typeof file.stream === "function" && typeof Response === "function") {
    const response = new Response(file.stream(), {
      headers: { "Content-Type": type },
    });
    return response.blob();
  }
  const buffer = await file.arrayBuffer();
  return new Blob([buffer], { type });
}

/**
 * Save (or overwrite) the selected files keyed by relative path.
 *
 * Resolves with a map of path -> independent Blob on success so the caller can
 * build object URLs from the in-memory copies instead of the picked `File`
 * references. Resolves null when IndexedDB is unavailable, a source file can no
 * longer be read, or the write fails, so the caller can fall back to the
 * session-only queue backed by the original files.
 */
export async function saveSyncFolderFiles(
  entries: SyncFolderInput[],
): Promise<Map<string, Blob> | null> {
  if (entries.length === 0) return new Map();
  const db = await openDb();
  if (!db) return null;
  try {
    // Copy every file out of its (possibly stale) source path *before* opening
    // the IndexedDB transaction. IDB transactions auto-commit once the event
    // loop yields, so no file reads may happen inside the transaction callback.
    const savedAt = Date.now();
    const records: SyncFolderRecord[] = [];
    const copies = new Map<string, Blob>();
    for (const { path, file } of entries) {
      let blob: Blob;
      try {
        blob = await readIndependentBlob(file);
      } catch {
        return null;
      }
      // A byte-length mismatch means the copy is incomplete; never persist it.
      if (blob.size !== file.size) return null;
      copies.set(path, blob);
      records.push({
        path,
        name: file.name,
        size: file.size,
        type: file.type || blob.type || "application/octet-stream",
        lastModified: file.lastModified,
        video: isSyncVideoFile(file.name, file.type),
        savedAt,
        blob,
      });
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("sync-storage-error"));
      tx.onabort = () => reject(tx.error ?? new Error("sync-storage-aborted"));
      for (const record of records) {
        store.put(record);
      }
    });
    return copies;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** All persisted copies, used once on mount to restore the same-origin queue. */
export async function loadSyncFolderFiles(): Promise<SyncFolderRecord[]> {
  const db = await openDb();
  if (!db) return [];
  try {
    return await new Promise<SyncFolderRecord[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () =>
        resolve(Array.isArray(request.result) ? (request.result as SyncFolderRecord[]) : []);
      request.onerror = () => resolve([]);
      tx.onabort = () => resolve([]);
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Drop one persisted copy; called when the user removes that track. */
export async function deleteSyncFolderFile(path: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(path);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    /* removal is best-effort; a stale copy is still hidden from the queue */
  } finally {
    db.close();
  }
}
