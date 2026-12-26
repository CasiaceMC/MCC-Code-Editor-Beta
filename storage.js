/*storage.js*/
/*
 * Persistence layer for the file/folder tree. Uses IndexedDB (async, no
 * main-thread blocking on every keystroke, no ~5-10MB localStorage ceiling).
 *
 * Files and folders live in ONE unified store, keyed by their full path
 * (e.g. "Sample Behavior Pack/entities/example.json"), each entry carrying
 * a `type` of "file" or "folder", a `parentPath` (null at root), an `order`
 * among siblings, and — for files only — `content`.
 */

window.editorStorage = (function () {
  const DB_NAME = "debugCodeEditorDB";
  const DB_VERSION = 3;
  const ENTRIES_STORE = "entries";
  const META_STORE = "meta";
  const PACKAGES_STORE = "packages";

  let dbPromise = null;

  function openDatabase() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB is not available in this browser."));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;

        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          db.createObjectStore(ENTRIES_STORE, { keyPath: "path" });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(PACKAGES_STORE)) {
          db.createObjectStore(PACKAGES_STORE, { keyPath: "id" });
        }

        // Migrating up from V1 (a flat "files" store keyed by "name", no
        // folders): copy every old file over into the new unified store as
        // a root-level file entry, then drop the old store.
        if (db.objectStoreNames.contains("files") && event.oldVersion < 2) {
          const oldStore = tx.objectStore("files");
          const newStore = tx.objectStore(ENTRIES_STORE);
          oldStore.getAll().onsuccess = (e) => {
            const oldFiles = e.target.result || [];
            oldFiles.forEach((f, i) => {
              newStore.put({
                path: f.name,
                name: f.name,
                parentPath: null,
                type: "file",
                content: f.content,
                order: i,
                updatedAt: f.updatedAt || Date.now()
              });
            });
          };
          db.deleteObjectStore("files");
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    return dbPromise;
  }

  function withStore(storeName, mode, callback) {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const result = callback(store);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    });
  }

  // Single-record read from any store. `fallback` is what's resolved when
  // the record doesn't exist yet; `pick` extracts the wanted value from a
  // found record.
  function readRecord(storeName, key, pick, fallback) {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const request = tx.objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result ? pick(request.result) : fallback);
        request.onerror = () => reject(request.error);
      });
    });
  }

  function init() {
    return openDatabase().then(() => undefined);
  }

  // ── Entries (files + folders) ────────────────────────────────────────────
  function getAllEntries() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(ENTRIES_STORE, "readonly");
        const request = tx.objectStore(ENTRIES_STORE).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    });
  }

  // Full upsert — pass the complete entry object every time (path, name,
  // parentPath, type, content [files only], order, updatedAt).
  function saveEntry(entry) {
    entry.updatedAt = Date.now();
    return withStore(ENTRIES_STORE, "readwrite", (store) => {
      store.put(entry);
    });
  }

  function saveEntries(entries) {
    return withStore(ENTRIES_STORE, "readwrite", (store) => {
      entries.forEach((entry) => {
        entry.updatedAt = Date.now();
        store.put(entry);
      });
    });
  }

  function deleteEntry(path) {
    return withStore(ENTRIES_STORE, "readwrite", (store) => {
      store.delete(path);
    });
  }

  function deleteEntries(paths) {
    return withStore(ENTRIES_STORE, "readwrite", (store) => {
      paths.forEach((path) => store.delete(path));
    });
  }

  // ── Meta pointers (single values, not tree data) ─────────────────────────
  function getMeta(key, fallback) {
    return readRecord(META_STORE, key, (rec) => rec.value, fallback);
  }

  function setMeta(key, value) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: key, value: value });
    });
  }

  function getActiveFile() { return getMeta("activeFile", null); }
  function setActiveFile(path) { return setMeta("activeFile", path); }

  function getExpandedFolders() { return getMeta("expandedFolders", null); }
  function setExpandedFolders(pathsArray) { return setMeta("expandedFolders", pathsArray); }

  // Which real folder (by path) acts as the project's pseudo-root —
  // everything the user creates/imports gets targeted at this folder
  // instead of true parentPath:null, so a manifest.json can never again
  // land at the actual tree root (see exportTestWorld()'s shallow
  // root-level filter).
  function getProjectRoot() { return getMeta("projectRoot", null); }
  function setProjectRoot(path) { return setMeta("projectRoot", path); }

  // Default-manifest pointers (for ambiguous same-type manifests). When 2+
  // manifest.json files resolve to the same pack type ("data" or
  // "resources"), export can't tell which one the person actually wants —
  // so each type tracks at most one "default" manifest path, and only that
  // one is used for export while the type stays ambiguous. Stored as a
  // single { data, resources } object since they're always read/written
  // together.
  function getDefaultManifests() { return getMeta("defaultManifests", { data: null, resources: null }); }
  function setDefaultManifests(value) { return setMeta("defaultManifests", value); }
  
  function getExportCount() { return getMeta("exportCount", 0); }
  function setExportCount(value) { return setMeta("exportCount", value); }
  
  // ── Downloaded packages (server.d.ts, server-ui.d.ts, schemas) ──────────
  // One record per package id: { id, current, previous }. Installing moves
  // the old "current" into "previous" so it can be reverted.
  function getPackage(id) {
    return readRecord(PACKAGES_STORE, id, (rec) => rec, null);
  }

  function installPackage(id, data) {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PACKAGES_STORE, "readwrite");
        const store = tx.objectStore(PACKAGES_STORE);
        const request = store.get(id);
        let record = null;
        request.onsuccess = () => {
          record = request.result || { id: id, current: null, previous: null };
          if (record.current) record.previous = record.current;
          record.current = data;
          store.put(record);
        };
        tx.oncomplete = () => resolve(record);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    });
  }

  function revertPackage(id) {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PACKAGES_STORE, "readwrite");
        const store = tx.objectStore(PACKAGES_STORE);
        const request = store.get(id);
        let record = null;
        request.onsuccess = () => {
          record = request.result;
          if (!record || !record.previous) { record = null; return; }
          const swap = record.current;
          record.current = record.previous;
          record.previous = swap;
          store.put(record);
        };
        tx.oncomplete = () => resolve(record);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    });
  }

  return {
    init: init,
    getAllEntries: getAllEntries,
    saveEntry: saveEntry,
    saveEntries: saveEntries,
    deleteEntry: deleteEntry,
    deleteEntries: deleteEntries,
    getActiveFile: getActiveFile,
    setActiveFile: setActiveFile,
    getExpandedFolders: getExpandedFolders,
    setExpandedFolders: setExpandedFolders,
    getProjectRoot: getProjectRoot,
    setProjectRoot: setProjectRoot,
    getDefaultManifests: getDefaultManifests,
    setDefaultManifests: setDefaultManifests,
    getExportCount: getExportCount,
    setExportCount: setExportCount,
    getPackage: getPackage,
    installPackage: installPackage,
    revertPackage: revertPackage
  };
})();
