/*storage.js*/
/*
 * Persistence layer for the file/folder tree. Uses IndexedDB (async, no
 * main-thread blocking on every keystroke, no ~5-10MB localStorage ceiling).
 *
 * Files and folders now live in ONE unified store, keyed by their full path
 * (e.g. "Sample Behavior Pack/entities/example.json"), each entry carrying
 * a `type` of "file" or "folder", a `parentPath` (null at root), an `order`
 * for manual drag-reordering among siblings, and — for files only —
 * `content`.
 */

window.editorStorage = (function () {
  const DB_NAME = "debugCodeEditorDB";
  const DB_VERSION = 2;
  const ENTRIES_STORE = "entries";
  const META_STORE = "meta";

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

  function init() {
    return openDatabase().then(() => undefined);
  }

  function getAllEntries() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(ENTRIES_STORE, "readonly");
        const store = tx.objectStore(ENTRIES_STORE);
        const request = store.getAll();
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

  function getActiveFile() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const request = store.get("activeFile");
        request.onsuccess = () => resolve(request.result ? request.result.value : null);
        request.onerror = () => reject(request.error);
      });
    });
  }

  function setActiveFile(path) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: "activeFile", value: path });
    });
  }

  function getExpandedFolders() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const request = store.get("expandedFolders");
        request.onsuccess = () => resolve(request.result ? request.result.value : null);
        request.onerror = () => reject(request.error);
      });
    });
  }

  function setExpandedFolders(pathsArray) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: "expandedFolders", value: pathsArray });
    });
  }

  function getSeeded() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const request = store.get("seeded");
        request.onsuccess = () => resolve(request.result ? request.result.value : false);
        request.onerror = () => reject(request.error);
      });
    });
  }

  function setSeeded(value) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: "seeded", value: value });
    });
  }

  // ── Project-root pseudo-folder ───────────────────────────────────────
  // Stores which real folder (by path) acts as the project's pseudo-root —
  // everything the user creates/imports gets targeted at this folder
  // instead of true parentPath:null, so a manifest.json can never again
  // land at the actual tree root (see exportTestWorld()'s shallow
  // root-level filter). Persisted separately from the entries themselves
  // since it's a single pointer, not tree data — same pattern as
  // activeFile/expandedFolders/seeded above.
  function getProjectRoot() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const request = store.get("projectRoot");
        request.onsuccess = () => resolve(request.result ? request.result.value : null);
        request.onerror = () => reject(request.error);
      });
    });
  }

  function setProjectRoot(path) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: "projectRoot", value: path });
    });
  }

  // ── Default-manifest pointers (for ambiguous same-type manifests) ───────
  // When 2+ manifest.json files resolve to the same pack type ("data" or
  // "resources"), export can't tell which one the person actually wants —
  // so each type tracks at most one "default" manifest path, and only that
  // one is used for export while the type stays ambiguous. Setting a new
  // default for a type replaces whatever was previously default for that
  // same type (never two active defaults for the same type at once); the
  // two types are tracked completely independently of each other. Stored
  // as a single { data, resources } object rather than two separate keys
  // since they're always read/written together.
  function getDefaultManifests() {
    return openDatabase().then((db) => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const request = store.get("defaultManifests");
        request.onsuccess = () => resolve(request.result ? request.result.value : { data: null, resources: null });
        request.onerror = () => reject(request.error);
      });
    });
  }

  function setDefaultManifests(value) {
    return withStore(META_STORE, "readwrite", (store) => {
      store.put({ key: "defaultManifests", value: value });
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
    getSeeded: getSeeded,
    setSeeded: setSeeded,
    getProjectRoot: getProjectRoot,
    setProjectRoot: setProjectRoot,
    getDefaultManifests: getDefaultManifests,
    setDefaultManifests: setDefaultManifests
  };
})();
