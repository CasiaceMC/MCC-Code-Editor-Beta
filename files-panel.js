/*files-panel.js*/
/*
 * Owns the entire Files panel / file-tree module: state, IndexedDB sync,
 * tree rendering, every "⋮" dropdown and dialog, drag-to-reorder, select
 * mode, the project-root pseudo-folder + migration, import/download, and
 * .mcworld export gathering.
 *
 * Exposed as window.filesPanel with a single init() entry point that
 * main.js's boot() calls once the Monaco editor instance exists, handing
 * over the two editor-core things this module needs back
 * (hideSelectionHandles, updateUndoRedo) rather than reaching into
 * main.js's own closure directly — same arm's-length pattern already used
 * for window.editorStorage / window.worldArchiver.
 */

window.filesPanel = (function () {
  const SCHEMA_ROOT = "assets/languages/json/schema/";

  // Set by init() — this module never creates its own Monaco/editor
  // instance, it's handed the ones main.js already created.
  let monacoInstance = null;
  let editorInstance = null;
  let hideSelectionHandles = () => {};
  let updateUndoRedo = () => {};

  // ── Path helpers ─────────────────────────────────────────────────────────
  function joinPath(parentPath, name) {
    return parentPath ? parentPath + "/" + name : name;
  }
  function parentOf(path) {
    const idx = path.lastIndexOf("/");
    return idx === -1 ? null : path.slice(0, idx);
  }
  function baseName(path) {
    const idx = path.lastIndexOf("/");
    return idx === -1 ? path : path.slice(idx + 1);
  }
  function getLanguageForPath(path) {
    const lower = path.toLowerCase();
    if (lower.endsWith(".json")) return "json";
    if (lower.endsWith(".js")) return "javascript";
    return "plaintext";
  }
  function collectDirPaths(relPath, dirSet) {
    const parts = relPath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? cur + "/" + parts[i] : parts[i];
      dirSet.add(cur);
    }
  }

  // ── State ────────────────────────────────────────────────────────────────
  let importedFiles = [];
  let importedFolders = [];
  let activeFilePath = null;
  let expandedFolders = new Set();

  // Project-root pseudo-folder — a real folder that always sits at true
  // root, and that every create/import target now points at instead of
  // true parentPath:null. This exists specifically so a manifest.json can
  // never again land at genuine root (see exportTestWorld()'s shallow
  // root-level filter, which only recurses into subfolders when the
  // manifest sits inside one).
  const DEFAULT_PROJECT_NAME = "Project";
  let projectRootPath = null;
  let fileImportTarget = null; // folder path the per-folder "Import File" was opened for

  // Per-type default-manifest pointers — used to resolve which manifest to
  // export when 2+ manifest.json files resolve to the same pack type (see
  // getResolvedManifestsForExport / setManifestAsDefault below). Keys
  // match modules[].type directly ("data", "resources") rather than the
  // internal "behavior"/"resource" packType naming used elsewhere in this
  // file, since that's the vocabulary the person actually uses.
  let defaultManifests = { data: null, resources: null };

  const autosaveTimers = new Map();
  const AUTOSAVE_DEBOUNCE_MS = 500;

  let fileOptionsTarget = null;
  let dialogMode         = "create";
  let createTargetParent = null;
  let createTargetType   = "file";
  let renameTargetPath   = null;
  let renameTargetType   = "file";
  let fileClipboard      = null;
  let selectMode         = false;
  let selectedFiles      = new Set();
  let dragState           = null;

  // ── Per-file Monaco models ──────────────────────────────────────────────
  const fileModels = new Map();

  function getModelUriForPath(path) {
    return monacoInstance.Uri.parse("inmemory://model/" + encodeURIComponent(path));
  }

  function getOrCreateModel(path, content) {
    if (fileModels.has(path)) return fileModels.get(path);
    const uri = getModelUriForPath(path);
    const model = monacoInstance.editor.createModel(content, getLanguageForPath(path), uri);
    fileModels.set(path, model);

    model.onDidChangeContent(() => {
      scheduleAutosaveForPath(path);
      updateUndoRedo();
      if (baseName(path) === "manifest.json") scheduleSchemaRebuild();
    });

    return model;
  }

  function disposeModelForPath(path) {
    const model = fileModels.get(path);
    if (model) {
      model.dispose();
      fileModels.delete(path);
    }
    clearTimeout(autosaveTimers.get(path));
    autosaveTimers.delete(path);
  }

  function scheduleAutosaveForPath(path) {
    clearTimeout(autosaveTimers.get(path));
    autosaveTimers.set(path, setTimeout(() => {
      const model = fileModels.get(path);
      if (!model) return;
      const content = model.getValue();
      const file = importedFiles.find((f) => f.path === path);
      if (file) file.content = content;
      const entry = file || { path, name: baseName(path), parentPath: parentOf(path), type: "file", content, order: 0 };
      window.editorStorage?.saveEntry(entry).catch((err) => console.warn("Autosave failed", err));
      if (path.toLowerCase().endsWith(".js")) syncLanguageHelperFiles();
    }, AUTOSAVE_DEBOUNCE_MS));
  }

  // ── JSON schema resolution ──────────────────────────────────────────────
  const FILENAME_SCHEMA_OVERRIDES = {
    "manifest.json":              "manifest.json",
    "languages.json":             "languages.json",
    "world_behavior_packs.json":  "world_x_packs.json",
    "world_resource_packs.json":  "world_x_packs.json",
    "music_definitions.json":     "resources/music_definitions.json",
    "sound_definitions.json":     "resources/sound_definitions.json",
    "biomes_client.json":         "resources/biomes_client.json",
    "terrain_texture.json":       "resources/terrain_texture.json",
    "texture_set.json":           "resources/texture_set.json",
    "textures_list.json":         "resources/textures_list.json",
    "item_texture.json":          "resources/item_texture.json",
    "flipbook_textures.json":     "resources/flipbook_textures.json"
  };

  const FOLDER_SCHEMA_MAP = {
    behavior: {
      entities:               "behavior/entities.json",
      items:                  "behavior/items.json",
      blocks:                 "behavior/blocks.json",
      recipes:                "behavior/recipes.json",
      loot_tables:             "behavior/loot_tables.json",
      spawn_rules:             "behavior/spawn_rules.json",
      trading:                "behavior/trading.json",
      animations:              "behavior/animations.json",
      animation_controllers:    "behavior/animation_controller.json",
      item_catalog:            "behavior/crafting_item_catalog.json"
    },
    resource: {
      entity:                  "resources/entity.json",
      items:                   "resources/items.json",
      blocks:                  "resources/blocks.json",
      animations:              "resources/actor_animation.json",
      animation_controllers:    "resources/animation_controller.json",
      attachables:             "resources/attachables.json",
      biomes:                  "resources/biomes.json",
      particles:               "resources/particles.json",
      materials:               "resources/materials.json",
      render_controllers:       "resources/render_controllers.json",
      fog:                     "resources/fog.json"
    }
  };

  function findNearestManifest(filePath) {
    let dir = parentOf(filePath);
    while (dir !== null) {
      const manifestFile = importedFiles.find((f) => f.path === joinPath(dir, "manifest.json"));
      if (manifestFile) return manifestFile;
      dir = parentOf(dir);
    }
    return importedFiles.find((f) => f.path === "manifest.json") || null;
  }

  function getPackTypeFromManifest(manifestFile) {
    if (!manifestFile) return null;
    const content = fileModels.has(manifestFile.path)
      ? fileModels.get(manifestFile.path).getValue()
      : manifestFile.content;
    try {
      const data = JSON.parse(content);
      const modules = data.modules || [];
      for (const mod of modules) {
        if (mod.type === "data") return "behavior";
        if (mod.type === "resources") return "resource";
      }
    } catch (e) {
      // Invalid JSON mid-edit — just fall through to "unknown".
    }
    return null;
  }

  function resolveSchemaForFile(filePath) {
    const name = baseName(filePath);
    if (FILENAME_SCHEMA_OVERRIDES[name]) return FILENAME_SCHEMA_OVERRIDES[name];

    const parentDir = parentOf(filePath);
    const folderName = parentDir ? baseName(parentDir) : null;
    if (!folderName) return null;

    const grandParentDir = parentDir ? parentOf(parentDir) : null;
    if (folderName === "entity" && grandParentDir && baseName(grandParentDir) === "models") {
      return "resources/model_entity.json";
    }

    const packType = getPackTypeFromManifest(findNearestManifest(filePath));
    if (packType && FOLDER_SCHEMA_MAP[packType][folderName]) {
      return FOLDER_SCHEMA_MAP[packType][folderName];
    }

    const behaviorMatch = FOLDER_SCHEMA_MAP.behavior[folderName];
    const resourceMatch = FOLDER_SCHEMA_MAP.resource[folderName];
    if (behaviorMatch && !resourceMatch) return behaviorMatch;
    if (resourceMatch && !behaviorMatch) return resourceMatch;
    return null;
  }

  const schemaContentCache = new Map();

  const SCHEMA_PATCHES = {
    "manifest.json": (schema) => {
      schema.properties = schema.properties || {};
      schema.properties.settings = {
        type: "array",
        description: "Optional user-visible pack settings screen entries (label, toggle, or slider). Documented as a format_version 3 feature, but also works under format_version 2 in practice.",
        items: {
          type: "object",
          oneOf: [
            {
              properties: { type: { const: "label" }, text: { type: "string" } },
              required: ["type", "text"]
            },
            {
              properties: {
                type: { const: "toggle" },
                text: { type: "string" },
                name: { type: "string" },
                default: { type: "boolean" }
              },
              required: ["type", "text", "name"]
            },
            {
              properties: {
                type: { const: "slider" },
                text: { type: "string" },
                name: { type: "string" },
                default: { type: "number" },
                min: { type: "number" },
                max: { type: "number" },
                step: { type: "number" }
              },
              required: ["type", "text", "name", "min", "max"]
            }
          ]
        }
      };
      return schema;
    }
  };

  function fetchSchemaContent(relPath) {
    if (schemaContentCache.has(relPath)) return schemaContentCache.get(relPath);
    const promise = fetch(SCHEMA_ROOT + relPath)
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then((schema) => (SCHEMA_PATCHES[relPath] ? SCHEMA_PATCHES[relPath](schema) : schema))
      .catch((err) => { console.warn("Could not load JSON schema", relPath, err); return null; });
    schemaContentCache.set(relPath, promise);
    return promise;
  }

  let schemaRebuildTimer = null;
  function scheduleSchemaRebuild() {
    clearTimeout(schemaRebuildTimer);
    schemaRebuildTimer = setTimeout(rebuildJsonSchemaRegistrations, 600);
  }

  async function rebuildJsonSchemaRegistrations() {
    if (!monacoInstance) return;

    const bySchema = new Map();
    importedFiles.forEach((file) => {
      if (!file.path.toLowerCase().endsWith(".json")) return;
      const relPath = resolveSchemaForFile(file.path);
      if (!relPath) return;
      const uriStr = getModelUriForPath(file.path).toString();
      if (!bySchema.has(relPath)) bySchema.set(relPath, []);
      bySchema.get(relPath).push(uriStr);
    });

    const relPaths = Array.from(bySchema.keys());
    const contents = await Promise.all(relPaths.map(fetchSchemaContent));

    const schemas = [];
    relPaths.forEach((relPath, i) => {
      const content = contents[i];
      if (!content) return;
      schemas.push({ uri: "bc-schema://" + relPath, fileMatch: bySchema.get(relPath), schema: content });
    });

    monacoInstance.languages.json.jsonDefaults.setDiagnosticsOptions({
      validate: true,
      allowComments: false,
      schemaValidation: "warning",
      schemas: schemas
    });

    // Structural tree changes (create/rename/delete/paste/import) are
    // exactly the moments jsCode-Helper.js's relative-import resolution
    // and "./"/"../" file suggestions need to know about too — piggybacking
    // on this function's own trigger points means every existing call site
    // (there are many, scattered across create/rename/delete/paste/import)
    // doesn't need its own separate sync call added.
    syncLanguageHelperFiles();
  }

  // Read-only snapshot of every file currently in the project — exposed as
  // window.filesPanel.getProjectFiles() so jsCode-Helper.js's relative-
  // import resolution and "./"/"../" completion provider can see the real
  // project structure without this module needing to know anything about
  // how that consumer uses the data.
  function getProjectFiles() {
    return importedFiles.map((f) => ({ path: f.path, content: getFileLiveContent(f) }));
  }

  function syncLanguageHelperFiles() {
    window.languageHelpers?.javascript?.syncProjectFiles?.(getProjectFiles());
  }

  // ── Tree helpers ─────────────────────────────────────────────────────────
  function getChildren(parentPath) {
    const folders = importedFolders.filter((f) => f.parentPath === parentPath).sort((a, b) => a.order - b.order);
    const files = importedFiles.filter((f) => f.parentPath === parentPath).sort((a, b) => a.order - b.order);
    return { folders, files };
  }

  function nextOrder(parentPath) {
    const { folders, files } = getChildren(parentPath);
    const all = folders.concat(files);
    return all.length ? Math.max(...all.map((i) => i.order)) + 1 : 0;
  }

  // ── Project-root migration ───────────────────────────────────────────────
  // Rewrites every path/parentPath in the current in-memory tree (plus
  // expandedFolders) so the whole thing becomes nested one level inside a
  // folder named `projectName`. Every existing true-root item's old path
  // equals its own name (since its old parentPath was null), so prefixing
  // every path/parentPath uniformly with `projectName + "/"` — with null
  // itself mapping to `projectName` — preserves every parent/child
  // relationship in the tree without needing to walk it structurally.
  function migratePathsUnderProjectRoot(projectName) {
    const rewrite = (oldPath) => (oldPath === null ? projectName : joinPath(projectName, oldPath));

    importedFolders.forEach((f) => {
      f.path = rewrite(f.path);
      f.parentPath = rewrite(f.parentPath);
    });
    importedFiles.forEach((f) => {
      f.path = rewrite(f.path);
      f.parentPath = rewrite(f.parentPath);
    });

    const newExpanded = new Set();
    expandedFolders.forEach((p) => newExpanded.add(rewrite(p)));
    expandedFolders = newExpanded;
  }

  // Ensures a real project-root folder exists at true root and that
  // projectRootPath points at it. Runs once per load: if editorStorage
  // already has a projectRoot pointer that matches a real true-root
  // folder, adopts it as-is; otherwise wraps every current true-root item
  // inside a brand-new folder (named "Project", deduped if that name is
  // somehow already taken) and persists the result. Returns whether a
  // migration actually happened plus the resolved project name, since the
  // caller needs that to also rewrite anything it's tracking outside the
  // tree itself (currently just the active file pointer).
  function ensureProjectRoot() {
    if (!window.editorStorage) {
      projectRootPath = projectRootPath || DEFAULT_PROJECT_NAME;
      return Promise.resolve({ migrated: false, prefix: null });
    }

    return window.editorStorage.getProjectRoot().then((existingPath) => {
      if (existingPath && importedFolders.some((f) => f.path === existingPath && f.parentPath === null)) {
        projectRootPath = existingPath;
        return { migrated: false, prefix: null };
      }

      const oldPaths = importedFolders.map((f) => f.path).concat(importedFiles.map((f) => f.path));

      const { folders: rootFolders, files: rootFiles } = getChildren(null);
      const rootNames = new Set(rootFolders.map((f) => f.name).concat(rootFiles.map((f) => f.name)));
      let name = DEFAULT_PROJECT_NAME;
      if (rootNames.has(name)) name = generateCopyName(rootNames, name);

      migratePathsUnderProjectRoot(name);

      const projectRootRecord = { path: name, name, parentPath: null, type: "folder", order: 0 };
      importedFolders.push(projectRootRecord);
      expandedFolders.add(name);
      projectRootPath = name;

      const allEntries = importedFolders.concat(importedFiles);

      return window.editorStorage.deleteEntries(oldPaths).catch(() => {})
        .then(() => window.editorStorage.saveEntries(allEntries))
        .then(() => window.editorStorage.setExpandedFolders(Array.from(expandedFolders)))
        .then(() => window.editorStorage.setProjectRoot(name))
        .then(() => ({ migrated: true, prefix: name }));
    });
  }

  function updateProjectNameBar() {
    const textEl = document.getElementById("project-name-text");
    if (textEl) textEl.textContent = projectRootPath ? baseName(projectRootPath) : DEFAULT_PROJECT_NAME;
  }

  function restorePersistedFiles() {
    if (!window.editorStorage) return;

    window.editorStorage.init()
      .then(() => Promise.all([
        window.editorStorage.getAllEntries(),
        window.editorStorage.getExpandedFolders(),
        window.editorStorage.getActiveFile(),
        window.editorStorage.getSeeded(),
        window.editorStorage.getDefaultManifests()
      ]))
      .then(([entries, expanded, activePath, seeded, defaults]) => {
        defaultManifests = defaults || { data: null, resources: null };

        if (!seeded && (!entries || entries.length === 0)) {
          seedSampleProject();
          return ensureProjectRoot().then(() => {
            renderFilesList();
            updateProjectNameBar();
            syncLanguageHelperFiles();
          });
        }

        const all = entries || [];
        importedFiles = all.filter((e) => e.type === "file");
        importedFolders = all.filter((e) => e.type === "folder");
        expandedFolders = new Set(expanded || []);

        return ensureProjectRoot().then(({ migrated, prefix }) => {
          renderFilesList();
          rebuildJsonSchemaRegistrations();
          updateProjectNameBar();

          let resolvedActivePath = activePath;
          if (migrated && activePath) {
            resolvedActivePath = joinPath(prefix, activePath);
            window.editorStorage?.setActiveFile(resolvedActivePath).catch(() => {});
          }

          if (resolvedActivePath && importedFiles.some((f) => f.path === resolvedActivePath)) {
            const file = importedFiles.find((f) => f.path === resolvedActivePath);
            restoreFileWithoutClosingPanel(resolvedActivePath, file.content);
          }
        });
      })
      .catch((err) => console.warn("Could not restore persisted files", err));
  }

  function restoreFileWithoutClosingPanel(path, content) {
    if (!editorInstance) return;
    activeFilePath = path;
    const model = getOrCreateModel(path, content);
    editorInstance.setModel(model);
    editorInstance.updateOptions({ readOnly: false });
    updateCurrentFileBar(path);
    document.getElementById("no-file-state")?.classList.add("hidden");
    renderFilesList();
    updateUndoRedo();
  }

  // ── Download (single file / folder-as-zip / multi-select-as-zip) ────────
  function getFileLiveContent(file) {
    return fileModels.has(file.path) ? fileModels.get(file.path).getValue() : file.content;
  }

  function triggerTextDownload(content, filename) {
    const blob = new Blob([content], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // Single file: no zip needed, just download the raw text as-is.
  function downloadSingleFile(path) {
    const file = importedFiles.find((f) => f.path === path);
    if (!file) return;
    triggerTextDownload(getFileLiveContent(file), file.name);
  }

  // Folder: zip the folder's own contents (all files/subfolders inside it,
  // any depth), rooted at the folder itself so unzipping reproduces the
  // folder by name.
  function downloadFolderAsZip(folderPath) {
    const folder = importedFolders.find((f) => f.path === folderPath);
    if (!folder) return;

    const prefix = folderPath + "/";
    const filesInFolder = importedFiles.filter((f) => f.path.startsWith(prefix));
    const dirPaths = new Set();
    const entries = [];

    filesInFolder.forEach((f) => {
      const relPath = f.path.slice(prefix.length);
      collectDirPaths(relPath, dirPaths);
      entries.push({ name: relPath, content: getFileLiveContent(f) });
    });

    const dirEntries = Array.from(dirPaths)
      .sort((a, b) => a.split("/").length - b.split("/").length)
      .map((p) => ({ name: p, isDir: true }));

    window.worldArchiver?.downloadZip(dirEntries.concat(entries), folder.name + ".zip");
  }

  // Multi-select: bundles every selected file/folder into one zip.
  // Selected folders are rooted at their own name inside the zip;
  // selected loose files sit at the zip root.
  function downloadSelectedAsZip() {
    if (selectedFiles.size === 0) return;

    const dirPaths = new Set();
    const entries = [];

    selectedFiles.forEach((p) => {
      const folder = importedFolders.find((f) => f.path === p);
      if (folder) {
        dirPaths.add(folder.name);
        const prefix = p + "/";
        importedFiles.filter((f) => f.path.startsWith(prefix)).forEach((f) => {
          const relPath = folder.name + "/" + f.path.slice(prefix.length);
          collectDirPaths(relPath, dirPaths);
          entries.push({ name: relPath, content: getFileLiveContent(f) });
        });
      } else {
        const file = importedFiles.find((f) => f.path === p);
        if (file) entries.push({ name: file.name, content: getFileLiveContent(file) });
      }
    });

    const dirEntries = Array.from(dirPaths)
      .sort((a, b) => a.split("/").length - b.split("/").length)
      .map((p) => ({ name: p, isDir: true }));

    window.worldArchiver?.downloadZip(dirEntries.concat(entries), "selected_files.zip");
    exitSelectMode();
  }

  // Resolves a manifest file's pack type the same way exportTestWorld
  // itself does — "behavior" for a modules[].type of "data", "resource"
  // for "resources", null if neither/invalid JSON. Small parse-and-check
  // helper shared by the ambiguity detection below and the export path
  // itself, so both agree on exactly what counts as a valid pack type.
  function getManifestPackType(file) {
    if (!file) return null;
    let data;
    try {
      data = JSON.parse(getFileLiveContent(file));
    } catch (e) {
      return null;
    }
    const modules = data.modules || [];
    for (const mod of modules) {
      if (mod.type === "data") return "behavior";
      if (mod.type === "resources") return "resource";
    }
    return null;
  }

  // "behavior"/"resource" are this file's own internal naming (matches
  // FOLDER_SCHEMA_MAP etc); "data"/"resources" are the storage keys and
  // match modules[].type directly, since that's the vocabulary the
  // default-manifest feature was specified in.
  function defaultKeyForPackType(packType) {
    return packType === "behavior" ? "data" : "resources";
  }

  // True only when there's genuine ambiguity to resolve — i.e. this path
  // is a real manifest.json with a valid pack type, AND at least one other
  // manifest.json elsewhere in the project resolves to that same type.
  // A manifest with a unique type across the whole project is never
  // ambiguous, since export can use it automatically with nothing to pick
  // between.
  function isManifestTypeAmbiguous(path) {
    if (baseName(path) !== "manifest.json") return false;
    const file = importedFiles.find((f) => f.path === path);
    const packType = getManifestPackType(file);
    if (!packType) return false;

    let count = 0;
    importedFiles.forEach((f) => {
      if (baseName(f.path) !== "manifest.json") return;
      if (getManifestPackType(f) === packType) count++;
    });
    return count > 1;
  }

  function isManifestDefault(path) {
    const file = importedFiles.find((f) => f.path === path);
    const packType = getManifestPackType(file);
    if (!packType) return false;
    return defaultManifests[defaultKeyForPackType(packType)] === path;
  }

  // Setting a new default for a type replaces whatever was previously
  // default for that same type — the two types (behavior/resource) are
  // tracked completely independently, so at most one active default per
  // type at any time.
  function setManifestAsDefault(path) {
    const file = importedFiles.find((f) => f.path === path);
    const packType = getManifestPackType(file);
    if (!packType) return;
    const key = defaultKeyForPackType(packType);
    defaultManifests = { ...defaultManifests, [key]: path };
    window.editorStorage?.setDefaultManifests(defaultManifests).catch(() => {});
    renderFilesList();
  }

  // Groups every valid manifest.json in the project by pack type, then
  // resolves each type down to the manifest files that should actually be
  // exported:
  //   - a type with exactly one manifest → use it automatically
  //   - a type with 2+ manifests → use only the one marked default for
  //     that type; if none is marked yet, that whole type is skipped
  //     entirely (rather than guessing which one was intended)
  function getResolvedManifestsForExport() {
    const byType = { behavior: [], resource: [] };

    importedFiles.forEach((f) => {
      if (baseName(f.path) !== "manifest.json") return;
      const packType = getManifestPackType(f);
      if (!packType) return;
      byType[packType].push(f);
    });

    const resolved = [];
    ["behavior", "resource"].forEach((packType) => {
      const candidates = byType[packType];
      if (candidates.length === 0) return;
      if (candidates.length === 1) {
        resolved.push(candidates[0]);
        return;
      }
      const defaultPath = defaultManifests[defaultKeyForPackType(packType)];
      const match = defaultPath && candidates.find((f) => f.path === defaultPath);
      if (match) resolved.push(match);
      // else: ambiguous with no default set yet — this type contributes
      // nothing to the export until the person picks one via "Set as
      // Default" on the manifest they want.
    });

    return resolved;
  }

  // ── .mcworld export ────────────────────────────────────────────────────
  // The actual zip/NBT building happens off the main thread in
  // archiver/world-Archiver-worker.js (via archiver/world-Archiver.js) so
  // a large project can never freeze the page. This function's only job is
  // scanning the project's own file-tree state — which only this module
  // has — for packs (and now db files) to hand off.
  function sanitizePackFolderName(name) {
    return (name || "").replace(/[^a-zA-Z0-9_\-]/g, "_") || "pack";
  }

  // Fixed-path db files: these live on the same local server that serves
  // main.html itself (in Acode, the project folder *is* the real local
  // filesystem — this is genuinely on-disk content, not something that
  // needs importing into the app's own tracked file tree first). They're
  // real LevelDB files (000003.log, CURRENT, MANIFEST-000002 are binary,
  // not text), so they're fetched here as raw bytes via fetch() +
  // arrayBuffer() and handed straight to the worker untouched — pulling
  // them through the app's text-based import/model pipeline (readAsText,
  // Monaco text models) would corrupt them. This deliberately does not
  // depend on anything being present in importedFiles/importedFolders;
  // the fixed relative path is on the actual server regardless of
  // whatever the app's own in-memory project tree looks like.
  const DB_FIXED_DIR = "test_world/db/";
  const DB_FIXED_FILES = ["000003.log", "CURRENT", "MANIFEST-000002"];

  function fetchFixedDbFiles() {
    return Promise.all(DB_FIXED_FILES.map((name) =>
      fetch(DB_FIXED_DIR + name)
        .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
        .then((buf) => ({ relPath: name, bytes: new Uint8Array(buf) }))
        .catch((err) => { console.warn("Could not fetch fixed db file", name, err); return null; })
    )).then((results) => results.filter(Boolean));
  }

  // Scans the project for every manifest.json, resolves ambiguous
  // same-type collisions down to the marked default for each type (see
  // getResolvedManifestsForExport), and gathers each resolved pack's
  // whole folder (recursively, from wherever that manifest sits — handles
  // packs nested arbitrarily deep) to be placed under
  // behavior_packs/<name>/ or resource_packs/<name>/ in the exported
  // world. <name> is currently derived from the pack's own containing
  // folder name; this is the "will be implemented later" project-name
  // hook the person flagged. Also fetches the fixed db files straight
  // from the server (see fetchFixedDbFiles) so those carry over into the
  // exported world's own db/ instead of it staying an empty placeholder.
  function exportTestWorld() {
    const manifestFiles = getResolvedManifestsForExport();
    const packs = [];
    const usedFolderNames = new Set();

    manifestFiles.forEach((mf) => {
      let data;
      try {
        data = JSON.parse(getFileLiveContent(mf));
      } catch (e) {
        return; // invalid JSON mid-edit — skip this pack
      }

      const modules = data.modules || [];
      let packType = null;
      for (const mod of modules) {
        if (mod.type === "data") { packType = "behavior"; break; }
        if (mod.type === "resources") { packType = "resource"; break; }
      }
      if (!packType) return;

      const uuid = data.header && data.header.uuid;
      const version = data.header && data.header.version;
      if (!uuid || !Array.isArray(version)) return;

      const packRootDir = parentOf(mf.path); // null if manifest sits at project root
      const prefix = packRootDir ? packRootDir + "/" : "";

      let folderName = sanitizePackFolderName(packRootDir ? baseName(packRootDir) : "pack");
      const dedupeKey = (packType === "behavior" ? "b:" : "r:");
      let uniqueName = folderName;
      let n = 2;
      while (usedFolderNames.has(dedupeKey + uniqueName)) { uniqueName = folderName + "_" + n; n++; }
      usedFolderNames.add(dedupeKey + uniqueName);

      const packFiles = importedFiles.filter((f) => packRootDir ? f.path.startsWith(prefix) : f.parentPath === null);
      const files = packFiles.map((f) => ({
        relPath: packRootDir ? f.path.slice(prefix.length) : f.path,
        content: getFileLiveContent(f)
      }));

      packs.push({ packType, folderName: uniqueName, uuid, version, files });
    });

    if (packs.length === 0) {
      showConfirmDialog({
        title: "Export Test World",
        message: "No manifest.json found",
        confirmLabel: "OK",
        onConfirm: () => {}
      });
      return;
    }

    fetchFixedDbFiles().then((dbFiles) => {
      window.worldArchiver?.exportWorld(packs, "test_world", dbFiles);
    });
  }

  // ── Sample project seed ─────────────────────────────────────────────────
  function seedSampleProject() {
    const entries = [];
    let order = 0;

    function addFolder(path) {
      entries.push({ path, name: baseName(path), parentPath: parentOf(path), type: "folder", order: order++ });
    }
    function addFile(path, dataObj) {
      const content = typeof dataObj === "string" ? dataObj : JSON.stringify(dataObj, null, 2);
      entries.push({ path, name: baseName(path), parentPath: parentOf(path), type: "file", content, order: order++ });
    }

    // ---------- Behavior Pack ----------
    addFolder("Sample Behavior Pack");
    addFile("Sample Behavior Pack/manifest.json", {
      format_version: 2,
      header: { name: "Sample Behavior Pack", description: "Demonstrates the folder + schema system.", uuid: "b6a1a1a0-0000-4000-8000-000000000001", version: [1, 0, 0], min_engine_version: [1, 21, 0] },
      modules: [{ type: "data", uuid: "b6a1a1a0-0000-4000-8000-000000000002", version: [1, 0, 0] }]
    });

    addFolder("Sample Behavior Pack/entities");
    addFile("Sample Behavior Pack/entities/example.json", {
      format_version: "1.21.0",
      "minecraft:entity": {
        description: { identifier: "sample:example", is_spawnable: true, is_summonable: true, is_experimental: false },
        components: { "minecraft:health": { value: 20, max: 20 }, "minecraft:collision_box": { width: 0.6, height: 1.8 } }
      }
    });

    addFolder("Sample Behavior Pack/items");
    addFile("Sample Behavior Pack/items/example.json", {
      format_version: "1.21.0",
      "minecraft:item": {
        description: { identifier: "sample:example_item", category: "Items" },
        components: { "minecraft:max_stack_size": 64, "minecraft:icon": "example_item" }
      }
    });

    addFolder("Sample Behavior Pack/blocks");
    addFile("Sample Behavior Pack/blocks/example.json", {
      format_version: "1.21.0",
      "minecraft:block": {
        description: { identifier: "sample:example_block" },
        components: { "minecraft:destructible_by_mining": { seconds_to_destroy: 1.5 }, "minecraft:friction": 0.6 }
      }
    });

    addFolder("Sample Behavior Pack/recipes");
    addFile("Sample Behavior Pack/recipes/example.json", {
      format_version: "1.21.0",
      "minecraft:recipe_shapeless": {
        description: { identifier: "sample:example_recipe" },
        tags: ["crafting_table"],
        ingredients: [{ item: "minecraft:stick", count: 2 }],
        result: { item: "sample:example_item" }
      }
    });

    addFolder("Sample Behavior Pack/loot_tables");
    addFile("Sample Behavior Pack/loot_tables/example.json", {
      pools: [{ rolls: 1, entries: [{ type: "item", name: "minecraft:apple", weight: 1 }] }]
    });

    addFolder("Sample Behavior Pack/spawn_rules");
    addFile("Sample Behavior Pack/spawn_rules/example.json", {
      format_version: "1.21.0",
      "minecraft:spawn_rules": {
        description: { identifier: "sample:example", population_control: "animal" },
        conditions: [{ "minecraft:spawns_on_surface": {}, "minecraft:brightness_filter": { min: 7, max: 15 } }]
      }
    });

    addFolder("Sample Behavior Pack/trading");
    addFile("Sample Behavior Pack/trading/example.json", {
      tiers: [{ total_exp_required: 0, groups: [{ num_to_select: 1, trades: [{ wants: [{ item: "minecraft:emerald", quantity: 1 }], gives: [{ item: "sample:example_item" }] }] }] }]
    });

    addFolder("Sample Behavior Pack/animations");
    addFile("Sample Behavior Pack/animations/example.json", {
      format_version: "1.10.0",
      animations: { "animation.example.idle": { loop: true, bones: {} } }
    });

    addFolder("Sample Behavior Pack/animation_controllers");
    addFile("Sample Behavior Pack/animation_controllers/example.json", {
      format_version: "1.10.0",
      animation_controllers: { "controller.animation.example": { initial_state: "default", states: { default: { animations: ["idle"] } } } }
    });

    addFolder("Sample Behavior Pack/item_catalog");
    addFile("Sample Behavior Pack/item_catalog/example.json", {
      format_version: "1.17.0",
      "minecraft:crafting_items_catalog": { category: { Items: { group: { "sample:example_item": {} } } } }
    });

    // ---------- Resource Pack ----------
    addFolder("Sample Resource Pack");
    addFile("Sample Resource Pack/manifest.json", {
      format_version: 2,
      header: { name: "Sample Resource Pack", description: "Demonstrates the folder + schema system.", uuid: "b6a1a1a0-0000-4000-8000-000000000003", version: [1, 0, 0], min_engine_version: [1, 21, 0] },
      modules: [{ type: "resources", uuid: "b6a1a1a0-0000-4000-8000-000000000004", version: [1, 0, 0] }]
    });

    addFolder("Sample Resource Pack/entity");
    addFile("Sample Resource Pack/entity/example.json", {
      format_version: "1.10.0",
      "minecraft:client_entity": {
        description: {
          identifier: "sample:example",
          materials: { default: "entity_alphatest" },
          textures: { default: "textures/entity/example" },
          geometry: { default: "geometry.example" },
          animations: { idle: "animation.example.idle" },
          render_controllers: ["controller.render.example"]
        }
      }
    });

    addFolder("Sample Resource Pack/items");
    addFile("Sample Resource Pack/items/example.json", {
      format_version: "1.20.80",
      "minecraft:item": { description: { identifier: "sample:example_item", category: "Equipment" }, components: { "minecraft:icon": "example_item" } }
    });

    addFolder("Sample Resource Pack/blocks");
    addFile("Sample Resource Pack/blocks/example.json", { "sample:example_block": { textures: "example_block" } });

    addFolder("Sample Resource Pack/animations");
    addFile("Sample Resource Pack/animations/example.json", {
      format_version: "1.8.0",
      animations: { "animation.example.idle": { loop: true, bones: {} } }
    });

    addFolder("Sample Resource Pack/animation_controllers");
    addFile("Sample Resource Pack/animation_controllers/example.json", {
      format_version: "1.10.0",
      animation_controllers: { "controller.animation.example": { initial_state: "default", states: { default: { animations: ["idle"] } } } }
    });

    addFolder("Sample Resource Pack/attachables");
    addFile("Sample Resource Pack/attachables/example.json", {
      format_version: "1.10.0",
      "minecraft:attachable": {
        description: {
          identifier: "sample:example_attachable",
          materials: { default: "entity_alphatest" },
          textures: { default: "textures/attachable/example" },
          geometry: { default: "geometry.example" }
        }
      }
    });

    addFolder("Sample Resource Pack/biomes");
    addFile("Sample Resource Pack/biomes/example.json", {
      format_version: "1.13.0",
      "minecraft:biome": { description: { identifier: "sample_biome" }, components: {} }
    });
    addFile("Sample Resource Pack/biomes/biomes_client.json", {
      format_version: "1.1.0",
      biomes: { sample_biome: { water_surface_color: "#44AFF5" } }
    });

    addFolder("Sample Resource Pack/models");
    addFolder("Sample Resource Pack/models/entity");
    addFile("Sample Resource Pack/models/entity/example.json", {
      format_version: "1.16.0",
      "minecraft:geometry": [{ description: { identifier: "geometry.example", texture_width: 64, texture_height: 64 }, bones: [] }]
    });

    addFolder("Sample Resource Pack/particles");
    addFile("Sample Resource Pack/particles/example.json", {
      format_version: "1.10.0",
      particle_effect: { description: { identifier: "sample:example_particle", basic_render_parameters: { material: "particles_alpha", texture: "textures/particle/example" } }, components: {} }
    });

    addFolder("Sample Resource Pack/materials");
    addFile("Sample Resource Pack/materials/example.json", { materials: { version: "1.0", example: { "+states": ["Blending"] } } });

    addFolder("Sample Resource Pack/render_controllers");
    addFile("Sample Resource Pack/render_controllers/example.json", {
      format_version: "1.10.0",
      render_controllers: { "controller.render.example": { geometry: "Geometry.default", materials: [{ "*": "Material.default" }], textures: ["Texture.default"] } }
    });

    addFolder("Sample Resource Pack/sounds");
    addFile("Sample Resource Pack/sounds/sound_definitions.json", {
      format_version: "1.14.0",
      sound_definitions: { "example.sound": { category: "neutral", sounds: ["sounds/example/hit1"] } }
    });
    addFile("Sample Resource Pack/sounds/music_definitions.json", {
      "sample:example": { event_name: "sample:example_music", max_delay: 60, min_delay: 30 }
    });

    addFolder("Sample Resource Pack/textures");
    addFile("Sample Resource Pack/textures/terrain_texture.json", {
      resource_pack_name: "sample_resource_pack", texture_name: "atlas.terrain",
      texture_data: { example_block: { textures: "textures/blocks/example_block" } }
    });
    addFile("Sample Resource Pack/textures/item_texture.json", {
      resource_pack_name: "sample_resource_pack", texture_name: "atlas.items",
      texture_data: { example_item: { textures: "textures/items/example_item" } }
    });
    addFile("Sample Resource Pack/textures/texture_set.json", {
      format_version: "1.16.100",
      "minecraft:texture_set": { color: "example_block" }
    });
    addFile("Sample Resource Pack/textures/textures_list.json", ["textures/blocks/example_block", "textures/items/example_item"]);
    addFile("Sample Resource Pack/textures/flipbook_textures.json", [{ flipbook_texture: "textures/blocks/example_flip", atlas_tile: "example_flip", ticks_per_frame: 4 }]);

    addFolder("Sample Resource Pack/fog");
    addFile("Sample Resource Pack/fog/example.json", {
      format_version: "1.16.100",
      "minecraft:fog_settings": { description: { identifier: "sample:example_fog" }, distance: {} }
    });

    // ---------- General ----------
    addFile("languages.json", ["en_US"]);
    addFile("world_behavior_packs.json", [{ pack_id: "b6a1a1a0-0000-4000-8000-000000000001", version: [1, 0, 0] }]);

    importedFolders = entries.filter((e) => e.type === "folder");
    importedFiles = entries.filter((e) => e.type === "file");
    expandedFolders = new Set(["Sample Behavior Pack", "Sample Resource Pack"]);

    window.editorStorage?.saveEntries(entries).catch((err) => console.warn("Could not persist sample project", err));
    window.editorStorage?.setSeeded(true).catch(() => {});
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});

    renderFilesList();
    rebuildJsonSchemaRegistrations();
  }

  function openFilesPanel() {
    const panel   = document.getElementById("files-panel");
    const overlay = document.getElementById("files-overlay");
    if (!panel || !overlay) return;

    document.activeElement?.blur?.();
    hideSelectionHandles();

    overlay.classList.add("visible");
    panel.classList.add("visible");
  }

  function closeFilesPanel() {
    const panel   = document.getElementById("files-panel");
    const overlay = document.getElementById("files-overlay");
    overlay?.classList.remove("visible");
    panel?.classList.remove("visible");
    closeFileOptionsMenu();
    closePanelMoreMenu();
    closeSelectModeMenu();
    exitSelectMode();
  }

  function toggleFilesPanel() {
    const panel = document.getElementById("files-panel");
    if (!panel) return;
    if (panel.classList.contains("visible")) {
      closeFilesPanel();
    } else {
      openFilesPanel();
    }
  }

  // ── Generic confirm dialog (delete warnings, replace-conflict prompts) ──
  function showConfirmDialog(options) {
    const overlay = document.getElementById("confirm-overlay");
    const dialog  = document.getElementById("confirm-dialog");
    const titleEl = document.getElementById("confirm-title");
    const msgEl   = document.getElementById("confirm-message");
    const okBtn   = document.getElementById("confirm-ok-btn");
    if (!overlay || !dialog || !titleEl || !msgEl || !okBtn) return;

    titleEl.textContent = options.title || "";
    msgEl.textContent   = options.message || "";
    okBtn.textContent   = options.confirmLabel || "Confirm";
    okBtn.classList.toggle("danger", !!options.danger);

    const freshOkBtn = okBtn.cloneNode(true);
    okBtn.parentNode.replaceChild(freshOkBtn, okBtn);
    freshOkBtn.addEventListener("click", () => {
      hideConfirmDialog();
      options.onConfirm?.();
    });

    overlay.classList.add("visible");
    dialog.classList.add("visible");
  }

  function hideConfirmDialog() {
    document.getElementById("confirm-overlay")?.classList.remove("visible");
    document.getElementById("confirm-dialog")?.classList.remove("visible");
  }

  // ── Unified create/rename dialog (files AND folders) ────────────────────
  function positionRenameDialog() {
    const dialog = document.getElementById("rename-dialog");
    if (!dialog || !dialog.classList.contains("visible")) return;

    const vv = window.visualViewport;
    const visibleHeight = vv ? vv.height : window.innerHeight;
    const visibleTop    = vv ? vv.offsetTop : 0;
    const dialogHeight  = dialog.getBoundingClientRect().height || 160;
    const margin = 16;
    const headerBottom = 64;

    let top = visibleTop + visibleHeight - dialogHeight - margin;
    top = Math.max(headerBottom + margin, top);
    dialog.style.top = top + "px";
  }

  function openNameDialog(title, okLabel, initialValue) {
    const overlay = document.getElementById("rename-overlay");
    const dialog  = document.getElementById("rename-dialog");
    const input   = document.getElementById("rename-input");
    const titleEl = document.getElementById("rename-title");
    const okBtn   = document.getElementById("rename-ok-btn");
    if (!overlay || !dialog || !input) return;

    if (titleEl) titleEl.textContent = title;
    if (okBtn) okBtn.textContent = okLabel;
    input.value = initialValue;
    overlay.classList.add("visible");
    dialog.classList.add("visible");
    positionRenameDialog();
    input.focus();
    if (initialValue) input.select();
  }

  function hideRenameDialog() {
    document.getElementById("rename-overlay")?.classList.remove("visible");
    document.getElementById("rename-dialog")?.classList.remove("visible");
  }

  function showCreateDialog(parentPath, type) {
    dialogMode = "create";
    createTargetParent = parentPath;
    createTargetType = type;
    openNameDialog(type === "folder" ? "New Folder" : "New File", "Create", "");
  }

  function showRenameDialogFor(path, type) {
    dialogMode = "rename";
    renameTargetPath = path;
    renameTargetType = type;
    const current = type === "folder"
      ? importedFolders.find((f) => f.path === path)
      : importedFiles.find((f) => f.path === path);
    openNameDialog(type === "folder" ? "Rename Folder" : "Rename File", "Rename", current?.name || "");
  }

  function alertAlreadyExists(name) {
    showConfirmDialog({
      title: "Already exists",
      message: 'An item named "' + name + '" already exists here.',
      confirmLabel: "OK",
      onConfirm: () => {}
    });
  }

  function submitNameDialog() {
    const input = document.getElementById("rename-input");
    if (!input) return;

    let name = input.value.trim();
    if (!name || name.includes("/")) return;

    const type = dialogMode === "create" ? createTargetType : renameTargetType;
    if (type === "file" && !name.includes(".")) {
      name += ".txt";
    }

    if (dialogMode === "create") {
      const parentPath = createTargetParent;
      const { folders, files } = getChildren(parentPath);
      if (folders.some((f) => f.name === name) || files.some((f) => f.name === name)) {
        alertAlreadyExists(name);
        return;
      }
      if (type === "folder") performCreateFolder(parentPath, name);
      else performCreateFile(parentPath, name);
      hideRenameDialog();
      return;
    }

    const path = renameTargetPath;
    const item = type === "folder" ? importedFolders.find((f) => f.path === path) : importedFiles.find((f) => f.path === path);
    if (!item) { hideRenameDialog(); return; }
    if (name === item.name) { hideRenameDialog(); return; }

    const { folders, files } = getChildren(item.parentPath);
    const collision = folders.some((f) => f.name === name && f.path !== path) || files.some((f) => f.name === name && f.path !== path);
    if (collision) {
      alertAlreadyExists(name);
      return;
    }

    if (type === "folder") performRenameFolder(path, name);
    else performRenameFile(path, name);
    hideRenameDialog();
  }

  // ── File action undo/redo (create/delete/rename/move/reorder) ───────────
  // Separate from Monaco's per-file text undo/redo — this tracks structural
  // actions on the file tree itself. Each pushed action carries its own
  // undo/redo closures rather than a generic "diff" format, since the
  // existing perform* functions already know how to apply every state
  // transition; reusing them (guarded against re-recording themselves)
  // keeps this from duplicating that logic.
  let fileUndoStack = [];
  let fileRedoStack = [];
  let isApplyingFileUndoRedo = false;
  const FILE_UNDO_LIMIT = 50;

  function pushFileAction(action) {
    if (isApplyingFileUndoRedo) return; // don't record actions caused by undo/redo itself
    fileUndoStack.push(action);
    if (fileUndoStack.length > FILE_UNDO_LIMIT) fileUndoStack.shift();
    fileRedoStack = [];
  }

  function fileActionUndo() {
    const action = fileUndoStack.pop();
    if (!action) return;
    isApplyingFileUndoRedo = true;
    try { action.undo(); } finally { isApplyingFileUndoRedo = false; }
    fileRedoStack.push(action);
  }

  function fileActionRedo() {
    const action = fileRedoStack.pop();
    if (!action) return;
    isApplyingFileUndoRedo = true;
    try { action.redo(); } finally { isApplyingFileUndoRedo = false; }
    fileUndoStack.push(action);
  }

  // Snapshot-based restore/remove, used by both delete-undo and create-redo
  // (and the move/paste actions below) — restores exact path/parent/order/
  // content rather than re-deriving it, so undo always lands on precisely
  // what existed before.
  function restoreEntries(entries) {
    if (!entries || entries.length === 0) return;
    const sorted = entries.slice().sort((a, b) => a.path.split("/").length - b.path.split("/").length);
    sorted.forEach((e) => {
      if (e.type === "folder") {
        importedFolders = importedFolders.filter((f) => f.path !== e.path);
        importedFolders.push({ ...e });
      } else {
        importedFiles = importedFiles.filter((f) => f.path !== e.path);
        importedFiles.push({ ...e });
      }
    });
    window.editorStorage?.saveEntries(sorted).catch((err) => console.warn("Could not persist restored entries", err));
    renderFilesList();
    rebuildJsonSchemaRegistrations();
  }

  function removeEntriesByPath(paths) {
    if (!paths || paths.length === 0) return;
    paths.forEach((p) => {
      if (fileModels.has(p)) {
        disposeModelForPath(p);
        if (activeFilePath === p) { activeFilePath = null; showNoFileState(); }
      }
      importedFiles = importedFiles.filter((f) => f.path !== p);
      importedFolders = importedFolders.filter((f) => f.path !== p);
    });
    window.editorStorage?.deleteEntries(paths).catch((err) => console.warn("Could not remove entries", err));
    renderFilesList();
    rebuildJsonSchemaRegistrations();
  }

  function liveFileSnapshot(file) {
    const content = fileModels.has(file.path) ? fileModels.get(file.path).getValue() : file.content;
    return { ...file, content };
  }

  // ── Create ───────────────────────────────────────────────────────────────
  function performCreateFile(parentPath, name) {
    const path = joinPath(parentPath, name);
    importedFiles = importedFiles.filter((f) => f.path !== path);
    const record = { path, name, parentPath, type: "file", content: "", order: nextOrder(parentPath) };
    importedFiles.push(record);
    window.editorStorage?.saveEntry(record).catch((err) => console.warn("Could not persist new file", err));
    if (parentPath) { expandedFolders.add(parentPath); window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {}); }
    switchToFile(path);
    renderFilesList();
    rebuildJsonSchemaRegistrations();
    pushFileAction({
      undo: () => {
        const live = importedFiles.find((f) => f.path === path);
        record.content = live ? liveFileSnapshot(live).content : record.content;
        removeEntriesByPath([path]);
      },
      redo: () => restoreEntries([{ ...record }])
    });
  }

  function performCreateFolder(parentPath, name) {
    const path = joinPath(parentPath, name);
    importedFolders = importedFolders.filter((f) => f.path !== path);
    const record = { path, name, parentPath, type: "folder", order: nextOrder(parentPath) };
    importedFolders.push(record);
    window.editorStorage?.saveEntry(record).catch((err) => console.warn("Could not persist new folder", err));
    if (parentPath) expandedFolders.add(parentPath);
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    renderFilesList();
    pushFileAction({
      undo: () => removeEntriesByPath([path]),
      redo: () => restoreEntries([{ ...record }])
    });
  }

  // ── Rename ───────────────────────────────────────────────────────────────
  function performRenameFile(oldPath, newName) {
    const file = importedFiles.find((f) => f.path === oldPath);
    if (!file) return;
    const newPath = joinPath(file.parentPath, newName);
    const oldName = file.name;

    const model = fileModels.get(oldPath);
    const content = model ? model.getValue() : file.content;
    disposeModelForPath(oldPath);

    window.editorStorage?.deleteEntry(oldPath).catch(() => {});
    file.path = newPath;
    file.name = newName;
    file.content = content;
    window.editorStorage?.saveEntry(file).catch(() => {});

    if (fileClipboard) {
      fileClipboard.items.forEach((item) => { if (item.path === oldPath) item.path = newPath; });
    }

    if (activeFilePath === oldPath) {
      activeFilePath = newPath;
      const newModel = getOrCreateModel(newPath, content);
      editorInstance.setModel(newModel);
      updateCurrentFileBar(newPath);
      window.editorStorage?.setActiveFile(newPath).catch(() => {});
    }

    renderFilesList();
    rebuildJsonSchemaRegistrations();
    pushFileAction({
      undo: () => performRenameFile(newPath, oldName),
      redo: () => performRenameFile(oldPath, newName)
    });
  }

  function performRenameFolder(oldPath, newName) {
    const folder = importedFolders.find((f) => f.path === oldPath);
    if (!folder) return;
    const oldName = folder.name;
    const newPath = joinPath(folder.parentPath, newName);
    const prefix = oldPath + "/";
    const newPrefix = newPath + "/";

    const oldPaths = [oldPath];
    const newEntries = [];

    importedFolders.forEach((f) => {
      if (f.path === oldPath || !f.path.startsWith(prefix)) return;
      oldPaths.push(f.path);
      const np = newPrefix + f.path.slice(prefix.length);
      if (expandedFolders.has(f.path)) { expandedFolders.delete(f.path); expandedFolders.add(np); }
      f.path = np;
      f.parentPath = parentOf(np);
    });

    importedFiles.forEach((f) => {
      if (!f.path.startsWith(prefix)) return;
      oldPaths.push(f.path);
      const oldFPath = f.path;
      const np = newPrefix + f.path.slice(prefix.length);
      const model = fileModels.get(oldFPath);
      const content = model ? model.getValue() : f.content;
      disposeModelForPath(oldFPath);
      f.path = np;
      f.parentPath = parentOf(np);
      f.content = content;
      if (activeFilePath === oldFPath) activeFilePath = np;
    });

    if (expandedFolders.has(oldPath)) { expandedFolders.delete(oldPath); expandedFolders.add(newPath); }
    folder.path = newPath;
    folder.name = newName;

    newEntries.push(folder);
    importedFolders.forEach((f) => { if (f.path.startsWith(newPrefix)) newEntries.push(f); });
    importedFiles.forEach((f) => { if (f.path.startsWith(newPrefix)) newEntries.push(f); });

    window.editorStorage?.deleteEntries(oldPaths).catch(() => {});
    window.editorStorage?.saveEntries(newEntries).catch(() => {});

    if (activeFilePath && activeFilePath.startsWith(newPrefix)) {
      const activeFile = importedFiles.find((f) => f.path === activeFilePath);
      const model = getOrCreateModel(activeFilePath, activeFile ? activeFile.content : "");
      editorInstance.setModel(model);
      updateCurrentFileBar(activeFilePath);
      window.editorStorage?.setActiveFile(activeFilePath).catch(() => {});
    }

    // If this was the project-root pseudo-folder itself, keep the header
    // name bar and the pointer editorStorage keeps in sync — this is the
    // only path (besides first-run migration) that ever changes what
    // projectRootPath points at.
    if (oldPath === projectRootPath) {
      projectRootPath = newPath;
      window.editorStorage?.setProjectRoot(newPath).catch(() => {});
      updateProjectNameBar();
    }

    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    renderFilesList();
    rebuildJsonSchemaRegistrations();
    pushFileAction({
      undo: () => performRenameFolder(newPath, oldName),
      redo: () => performRenameFolder(oldPath, newName)
    });
  }

  // ── Delete (recursive for folders) ──────────────────────────────────────
  function deleteItem(path, type) {
    const label = type === "folder" ? "This folder and everything inside it" : 'The file "' + baseName(path) + '"';
    showConfirmDialog({
      title: type === "folder" ? "Delete folder?" : "Delete file?",
      message: label + " will be permanently deleted. This can't be undone.",
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => (type === "folder" ? performDeleteFolder(path) : performDeleteFile(path))
    });
  }

  function performDeleteFile(path) {
    const existing = importedFiles.find((f) => f.path === path);
    const snapshot = existing ? liveFileSnapshot(existing) : null;

    disposeModelForPath(path);
    importedFiles = importedFiles.filter((f) => f.path !== path);
    window.editorStorage?.deleteEntry(path).catch((err) => console.warn("Could not delete persisted file", err));

    if (activeFilePath === path) {
      activeFilePath = null;
      showNoFileState();
    }
    if (fileClipboard && fileClipboard.items.some((item) => item.path === path)) fileClipboard = null;
    selectedFiles.delete(path);
    renderFilesList();
    rebuildJsonSchemaRegistrations();

    if (snapshot) {
      pushFileAction({
        undo: () => restoreEntries([snapshot]),
        redo: () => performDeleteFile(path)
      });
    }
  }

  function performDeleteFolder(path) {
    const prefix = path + "/";
    const descendantFolders = importedFolders.filter((f) => f.path === path || f.path.startsWith(prefix));
    const descendantFiles = importedFiles.filter((f) => f.path.startsWith(prefix));

    const snapshot = descendantFolders.map((f) => ({ ...f }))
      .concat(descendantFiles.map((f) => liveFileSnapshot(f)));

    descendantFiles.forEach((f) => {
      disposeModelForPath(f.path);
      if (activeFilePath === f.path) activeFilePath = null;
    });
    descendantFolders.forEach((f) => expandedFolders.delete(f.path));

    const deleteFolderPaths = new Set(descendantFolders.map((f) => f.path));
    const deleteFilePaths = new Set(descendantFiles.map((f) => f.path));
    const allPaths = Array.from(deleteFolderPaths).concat(Array.from(deleteFilePaths));
    window.editorStorage?.deleteEntries(allPaths).catch((err) => console.warn("Could not delete persisted folder", err));

    importedFolders = importedFolders.filter((f) => !deleteFolderPaths.has(f.path));
    importedFiles = importedFiles.filter((f) => !deleteFilePaths.has(f.path));
    selectedFiles.forEach((p) => { if (deleteFilePaths.has(p) || deleteFolderPaths.has(p)) selectedFiles.delete(p); });
    if (fileClipboard && fileClipboard.items.some((item) => deleteFilePaths.has(item.path) || deleteFolderPaths.has(item.path))) fileClipboard = null;

    if (!activeFilePath) showNoFileState();

    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    renderFilesList();
    rebuildJsonSchemaRegistrations();

    if (snapshot.length) {
      pushFileAction({
        undo: () => restoreEntries(snapshot),
        redo: () => performDeleteFolder(path)
      });
    }
  }

  // ── Delete ALL files and folders ────────────────────────────────────────
  function deleteAllFiles() {
    if (importedFiles.length === 0 && importedFolders.length === 0) return;
    showConfirmDialog({
      title: "Delete all files?",
      message: "Every file and folder in this project will be permanently deleted. This can't be undone.",
      confirmLabel: "Delete All",
      danger: true,
      onConfirm: performDeleteAllFiles
    });
  }

  function performDeleteAllFiles() {
    const snapshot = importedFolders.map((f) => ({ ...f }))
      .concat(importedFiles.map((f) => liveFileSnapshot(f)));

    importedFiles.forEach((f) => disposeModelForPath(f.path));

    const allPaths = importedFiles.map((f) => f.path).concat(importedFolders.map((f) => f.path));

    importedFiles = [];
    importedFolders = [];
    expandedFolders.clear();
    selectedFiles.clear();
    fileClipboard = null;
    activeFilePath = null;

    showNoFileState();

    window.editorStorage?.deleteEntries(allPaths).catch((err) => console.warn("Could not delete all persisted files", err));
    window.editorStorage?.setExpandedFolders([]).catch(() => {});

    if (selectMode) exitSelectMode();

    // "Delete All" wipes the project-root folder along with everything
    // else inside it — recreate a fresh one immediately (instead of
    // waiting for the next page load) so the app stays usable in this
    // same session.
    projectRootPath = null;
    window.editorStorage?.setProjectRoot(null).catch(() => {});
    ensureProjectRoot().then(() => {
      renderFilesList();
      rebuildJsonSchemaRegistrations();
      updateProjectNameBar();
    });

    if (snapshot.length) {
      pushFileAction({
        undo: () => restoreEntries(snapshot),
        redo: () => performDeleteAllFiles()
      });
    }
  }

  // ── Copy / Cut / Paste (recursive for folders) ──────────────────────────
  function copyItem(path, type) { fileClipboard = { items: [{ path, type }], mode: "copy" }; updatePasteVisibility(); }
  function cutItem(path, type)  { fileClipboard = { items: [{ path, type }], mode: "cut" };  updatePasteVisibility(); }

  function getSelectedItemDescriptors() {
    return Array.from(selectedFiles).map((p) => ({
      path: p,
      type: importedFolders.some((f) => f.path === p) ? "folder" : "file"
    }));
  }

  function copySelectedEntries() {
    if (selectedFiles.size === 0) return;
    fileClipboard = { items: getSelectedItemDescriptors(), mode: "copy" };
    exitSelectMode();
  }

  function cutSelectedEntries() {
    if (selectedFiles.size === 0) return;
    fileClipboard = { items: getSelectedItemDescriptors(), mode: "cut" };
    exitSelectMode();
  }

  function deleteSelectedEntries() {
    if (selectedFiles.size === 0) return;
    const paths = Array.from(selectedFiles);
    showConfirmDialog({
      title: paths.length > 1 ? "Delete " + paths.length + " items?" : "Delete item?",
      message: "The selected files and folders will be permanently deleted. This can't be undone.",
      confirmLabel: "Delete",
      danger: true,
      onConfirm: () => performDeleteSelectedEntries(paths)
    });
  }

  function performDeleteSelectedEntries(paths) {
    const seen = new Set();
    const snapshot = [];

    paths.forEach((p) => {
      const folder = importedFolders.find((f) => f.path === p);
      if (folder) {
        const prefix = p + "/";
        importedFolders.forEach((f) => {
          if ((f.path === p || f.path.startsWith(prefix)) && !seen.has(f.path)) { seen.add(f.path); snapshot.push({ ...f }); }
        });
        importedFiles.forEach((f) => {
          if (f.path.startsWith(prefix) && !seen.has(f.path)) { seen.add(f.path); snapshot.push(liveFileSnapshot(f)); }
        });
      } else {
        const file = importedFiles.find((f) => f.path === p);
        if (file && !seen.has(p)) { seen.add(p); snapshot.push(liveFileSnapshot(file)); }
      }
    });

    isApplyingFileUndoRedo = true;
    try {
      paths.forEach((p) => {
        if (importedFolders.some((f) => f.path === p)) performDeleteFolder(p);
        else if (importedFiles.some((f) => f.path === p)) performDeleteFile(p);
      });
    } finally {
      isApplyingFileUndoRedo = false;
    }

    exitSelectMode();

    if (snapshot.length) {
      pushFileAction({
        undo: () => restoreEntries(snapshot),
        redo: () => performDeleteSelectedEntries(paths)
      });
    }
  }

  function collectSubtree(folderPath) {
    const prefix = folderPath + "/";
    return {
      folders: importedFolders.filter((f) => f.path !== folderPath && f.path.startsWith(prefix)),
      files: importedFiles.filter((f) => f.path.startsWith(prefix))
    };
  }

  function generateCopyName(existingNames, name) {
    const dot = name.lastIndexOf(".");
    const stem = dot > -1 ? name.slice(0, dot) : name;
    const ext = dot > -1 ? name.slice(dot) : "";
    let candidate = stem + " copy" + ext;
    let n = 2;
    while (existingNames.has(candidate)) { candidate = stem + " copy " + n + ext; n++; }
    return candidate;
  }

  function pasteInto(targetParentPath) {
    if (!fileClipboard || !fileClipboard.items || fileClipboard.items.length === 0) return;
    const { items, mode } = fileClipboard;

    const createdEntries = [];
    const srcSnapshot = [];
    let lastCreatedFilePath = null;

    items.forEach((clipItem) => {
      const { path: srcPath, type } = clipItem;
      const { folders: sibFolders, files: sibFiles } = getChildren(targetParentPath);
      const siblingNames = new Set(sibFolders.map((i) => i.name).concat(sibFiles.map((i) => i.name)));

      if (type === "file") {
        const src = importedFiles.find((f) => f.path === srcPath);
        if (!src) return;
        if (mode === "cut" && targetParentPath === src.parentPath) return;

        let newName = src.name;
        if (siblingNames.has(newName)) newName = generateCopyName(siblingNames, newName);
        const newPath = joinPath(targetParentPath, newName);
        const content = fileModels.has(srcPath) ? fileModels.get(srcPath).getValue() : src.content;
        const record = { path: newPath, name: newName, parentPath: targetParentPath, type: "file", content, order: nextOrder(targetParentPath) };
        importedFiles.push(record);
        createdEntries.push(record);
        lastCreatedFilePath = newPath;

        if (mode === "cut") {
          srcSnapshot.push(liveFileSnapshot(src));
          isApplyingFileUndoRedo = true;
          try { performDeleteFile(srcPath); } finally { isApplyingFileUndoRedo = false; }
        }
      } else {
        const src = importedFolders.find((f) => f.path === srcPath);
        if (!src) return;
        if (mode === "cut" && targetParentPath === src.parentPath) return;
        if (src.path === projectRootPath) return; // never cut/move the project-root folder itself

        let newName = src.name;
        if (siblingNames.has(newName)) newName = generateCopyName(siblingNames, newName);
        const newFolderPath = joinPath(targetParentPath, newName);
        if (newFolderPath === srcPath || newFolderPath.startsWith(srcPath + "/")) return;

        const { folders, files } = collectSubtree(srcPath);
        const pathMap = new Map();
        pathMap.set(srcPath, newFolderPath);
        folders.forEach((f) => pathMap.set(f.path, newFolderPath + "/" + f.path.slice(srcPath.length + 1)));

        const newFolderRecord = { path: newFolderPath, name: newName, parentPath: targetParentPath, type: "folder", order: nextOrder(targetParentPath) };
        importedFolders.push(newFolderRecord);
        createdEntries.push(newFolderRecord);

        folders.forEach((f) => {
          const np = pathMap.get(f.path);
          const rec = { path: np, name: f.name, parentPath: parentOf(np), type: "folder", order: f.order };
          importedFolders.push(rec);
          createdEntries.push(rec);
        });

        files.forEach((f) => {
          const newParent = pathMap.get(f.parentPath);
          const np = newParent + "/" + f.name;
          const content = fileModels.has(f.path) ? fileModels.get(f.path).getValue() : f.content;
          const rec = { path: np, name: f.name, parentPath: newParent, type: "file", content, order: f.order };
          importedFiles.push(rec);
          createdEntries.push(rec);
        });

        if (mode === "cut") {
          srcSnapshot.push({ ...src });
          folders.forEach((f) => srcSnapshot.push({ ...f }));
          files.forEach((f) => srcSnapshot.push(liveFileSnapshot(f)));
          isApplyingFileUndoRedo = true;
          try { performDeleteFolder(srcPath); } finally { isApplyingFileUndoRedo = false; }
        }

        expandedFolders.add(targetParentPath || newFolderPath);
      }
    });

    window.editorStorage?.saveEntries(createdEntries).catch(() => {});
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});

    fileClipboard = null;
    updatePasteVisibility();
    renderFilesList();
    rebuildJsonSchemaRegistrations();
    if (lastCreatedFilePath) switchToFile(lastCreatedFilePath);

    if (createdEntries.length || srcSnapshot.length) {
      const createdEntriesCopy = createdEntries.map((e) => ({ ...e }));
      pushFileAction({
        undo: () => {
          removeEntriesByPath(createdEntriesCopy.map((e) => e.path));
          if (mode === "cut") restoreEntries(srcSnapshot);
        },
        redo: () => {
          if (mode === "cut") removeEntriesByPath(srcSnapshot.map((e) => e.path));
          restoreEntries(createdEntriesCopy);
        }
      });
    }
  }

  // Visibility for both Paste entry points (the panel-wide "more" dropdown
  // and each item's own "⋮" menu) is set at open-time instead — see
  // openPanelMoreMenu's pm-paste toggle and openFileOptionsMenu's
  // pasteItem toggle — so this no-op is kept only in case anything still
  // calls it after a clipboard-mutating action.
  function updatePasteVisibility() {}

  // ── Select mode ──────────────────────────────────────────────────────────
  function updateSelectionHeader() {
    const title = document.getElementById("files-panel-title");
    if (title) title.textContent = selectMode ? (selectedFiles.size + " Selected") : "Files";

    const moreBtn       = document.getElementById("btn-panel-more");
    const testBtn       = document.getElementById("btn-test-export");
    const selectMoreBtn = document.getElementById("btn-select-more");
    if (moreBtn)       moreBtn.style.display       = selectMode ? "none" : "flex";
    if (testBtn)       testBtn.style.display       = selectMode ? "none" : "flex";
    if (selectMoreBtn) selectMoreBtn.style.display = selectMode ? "flex" : "none";
  }

  function enterSelectMode(initialPath) {
    selectMode = true;
    selectedFiles = new Set([initialPath]);
    updateSelectionHeader();
    renderFilesList();
  }

  function exitSelectMode() {
    selectMode = false;
    selectedFiles.clear();
    updateSelectionHeader();
    renderFilesList();
  }

  function toggleFileSelection(path) {
    if (selectedFiles.has(path)) selectedFiles.delete(path);
    else selectedFiles.add(path);
    if (selectedFiles.size === 0) { exitSelectMode(); return; }
    updateSelectionHeader();
    renderFilesList();
  }

  // ── Select-mode "⋮" dropdown (word-only — same pattern as the per-item
  //    and panel "more" dropdowns) ─────────────────────────────────────
  function openSelectModeMenu() {
    const menu = document.getElementById("select-mode-menu");
    const btn  = document.getElementById("btn-select-more");
    if (!menu || !btn) return;
    menu.classList.add("visible");
    const rect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    let left = rect.right - menuRect.width;
    left = Math.max(margin, Math.min(left, window.innerWidth - menuRect.width - margin));
    menu.style.left = left + "px";
    menu.style.top  = (rect.bottom + 4) + "px";
    document.getElementById("select-mode-scrim")?.classList.add("visible");
  }
  function closeSelectModeMenu() {
    document.getElementById("select-mode-menu")?.classList.remove("visible");
    document.getElementById("select-mode-scrim")?.classList.remove("visible");
  }
  function toggleSelectModeMenu() {
    const menu = document.getElementById("select-mode-menu");
    if (menu && menu.classList.contains("visible")) closeSelectModeMenu();
    else openSelectModeMenu();
  }

  // ── Drag to reorder ──────────────────────────────────────────────────────
  const LONG_PRESS_MS = 450;
  const DRAG_MOVE_CANCEL_PX = 8;

  function beginDrag(path, itemEl, pointerId, startX, startY, parentPath) {
    const list = document.getElementById("files-list");
    if (!list) return;

    const parentKey = parentPath || "";
    const { files: siblingFilesBefore } = getChildren(parentPath);
    const orderBefore = siblingFilesBefore.map((f) => ({ path: f.path, order: f.order }));

    dragState = { path, suppressNextClick: true };
    itemEl.classList.add("dragging");
    itemEl.style.transform = "translate(6px, -6px) scale(1.02)";
    try { itemEl.setPointerCapture(pointerId); } catch (err) {}

    function siblingsOnly() {
      return Array.from(list.children).filter((el) =>
        el !== itemEl && el.classList.contains("file-item") && el.dataset.parent === parentKey && el.dataset.type === "file"
      );
    }

    function onMove(e) {
      if (e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      itemEl.style.transform = `translate(${dx + 6}px, ${dy - 6}px) scale(1.02)`;

      const siblings = siblingsOnly();
      for (let i = 0; i < siblings.length; i++) {
        const rect = siblings[i].getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (e.clientY < midY) {
          if (itemEl.nextSibling !== siblings[i]) list.insertBefore(itemEl, siblings[i]);
          return;
        }
      }
      const last = siblings[siblings.length - 1];
      if (last && last.nextSibling !== itemEl) list.insertBefore(itemEl, last.nextSibling);
    }

    function applyOrder(snapshot) {
      const updated = [];
      snapshot.forEach(({ path: p, order }) => {
        const file = importedFiles.find((f) => f.path === p);
        if (file) { file.order = order; updated.push(file); }
      });
      if (updated.length) window.editorStorage?.saveEntries(updated).catch(() => {});
      renderFilesList();
    }

    function onUp(e) {
      if (e.pointerId !== pointerId) return;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      itemEl.classList.remove("dragging");
      itemEl.style.transform = "";

      const orderedPaths = Array.from(list.children)
        .filter((el) => el.classList.contains("file-item") && el.dataset.parent === parentKey && el.dataset.type === "file")
        .map((el) => el.dataset.path);

      const updated = [];
      const orderAfter = [];
      orderedPaths.forEach((p, idx) => {
        const file = importedFiles.find((f) => f.path === p);
        if (file) { file.order = idx; updated.push(file); }
        orderAfter.push({ path: p, order: idx });
      });
      if (updated.length) window.editorStorage?.saveEntries(updated).catch(() => {});

      const actuallyMoved = orderBefore.length === orderAfter.length &&
        orderBefore.some((o, i) => o.path !== orderAfter[i].path);
      if (actuallyMoved) {
        pushFileAction({
          undo: () => applyOrder(orderBefore),
          redo: () => applyOrder(orderAfter)
        });
      }
    }

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
  }

  function attachDragToReorder(item, path, parentPath) {
    let longPressTimer = null;
    let startX = 0, startY = 0;

    const clearPending = () => { clearTimeout(longPressTimer); item.removeEventListener("pointermove", onPreMove); };
    const onPreMove = (e) => {
      if (Math.abs(e.clientX - startX) > DRAG_MOVE_CANCEL_PX || Math.abs(e.clientY - startY) > DRAG_MOVE_CANCEL_PX) clearPending();
    };

    item.addEventListener("pointerdown", (e) => {
      if (selectMode) return;
      if (e.target.closest(".file-options-btn")) return;
      startX = e.clientX; startY = e.clientY;
      item.addEventListener("pointermove", onPreMove);
      item.addEventListener("pointerup", clearPending, { once: true });
      item.addEventListener("pointercancel", clearPending, { once: true });
      longPressTimer = setTimeout(() => { clearPending(); beginDrag(path, item, e.pointerId, startX, startY, parentPath); }, LONG_PRESS_MS);
    });
  }

  // ── Tree rendering ───────────────────────────────────────────────────────
  function getFileTypeLabelInfo(name) {
    const ext = name.split(".").pop().toLowerCase();
    if (ext === "json") return { className: "file-type-label-json", text: "JSON" };
    if (ext === "js") return { className: "file-type-label-js", text: "JS" };
    return { className: "file-type-label-txt", text: "TXT" };
  }

  function buildIndentGuides(depth) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < depth; i++) {
      const guide = document.createElement("span");
      guide.className = "tree-indent";
      frag.appendChild(guide);
    }
    return frag;
  }

  function buildFolderRow(folder, depth) {
    const isExpanded = expandedFolders.has(folder.path);
    const row = document.createElement("div");
    row.className = "file-item is-folder" +
      (selectMode ? " select-mode" : "") +
      (selectedFiles.has(folder.path) ? " selected" : "");
    row.dataset.path = folder.path;
    row.dataset.parent = folder.parentPath || "";
    row.dataset.type = "folder";

    row.appendChild(buildIndentGuides(depth));

    const toggle = document.createElement("span");
    toggle.className = "folder-toggle" + (isExpanded ? " expanded" : "");
    toggle.textContent = "\u203A";
    row.appendChild(toggle);

    const selectDot = document.createElement("span");
    selectDot.className = "file-select-dot";
    row.appendChild(selectDot);

    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.textContent = folder.name;
    row.appendChild(nameEl);

    const optionsBtn = document.createElement("button");
    optionsBtn.className = "file-options-btn";
    optionsBtn.title = "Folder options";
    optionsBtn.innerHTML = "&#8942;";
    row.appendChild(optionsBtn);

    row.addEventListener("click", () => {
      if (selectMode) { toggleFileSelection(folder.path); return; }
      toggleFolderExpanded(folder.path);
    });

    optionsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openFileOptionsMenu(folder.path, "folder", optionsBtn);
    });

    return row;
  }

  function buildFileRow(file, depth) {
    const isActive = file.path === activeFilePath;
    const isSelected = selectedFiles.has(file.path);
    const row = document.createElement("div");
    row.className = "file-item" +
      (isActive ? " active" : "") +
      (selectMode ? " select-mode" : "") +
      (isSelected ? " selected" : "");
    row.dataset.path = file.path;
    row.dataset.parent = file.parentPath || "";
    row.dataset.type = "file";

    row.appendChild(buildIndentGuides(depth));

    const toggleSpacer = document.createElement("span");
    toggleSpacer.className = "folder-toggle";
    toggleSpacer.style.visibility = "hidden";
    row.appendChild(toggleSpacer);

    const selectDot = document.createElement("span");
    selectDot.className = "file-select-dot";
    row.appendChild(selectDot);

    const textBlock = document.createElement("span");
    textBlock.className = "file-text-block";

    const labelInfo = getFileTypeLabelInfo(file.name);
    const typeLabel = document.createElement("span");
    typeLabel.className = "file-type-label " + labelInfo.className;
    typeLabel.textContent = labelInfo.text;
    textBlock.appendChild(typeLabel);

    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.textContent = file.name;
    textBlock.appendChild(nameEl);

    // Only shown while the manifest is actually ambiguous (another
    // same-type manifest exists elsewhere) — a manifest with a unique
    // type is used automatically and has nothing to visibly "win", so no
    // badge for it.
    if (file.name === "manifest.json" && isManifestTypeAmbiguous(file.path) && isManifestDefault(file.path)) {
      const badge = document.createElement("span");
      badge.className = "file-default-badge";
      badge.textContent = "Default";
      textBlock.appendChild(badge);
    }

    row.appendChild(textBlock);

    const optionsBtn = document.createElement("button");
    optionsBtn.className = "file-options-btn";
    optionsBtn.title = "File options";
    optionsBtn.innerHTML = "&#8942;";
    row.appendChild(optionsBtn);

    row.addEventListener("click", () => {
      if (dragState && dragState.suppressNextClick) { dragState.suppressNextClick = false; dragState = null; return; }
      if (selectMode) { toggleFileSelection(file.path); return; }
      switchToFile(file.path);
    });

    optionsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openFileOptionsMenu(file.path, "file", optionsBtn);
    });

    attachDragToReorder(row, file.path, file.parentPath);

    return row;
  }

  function renderTreeLevel(container, parentPath, depth) {
    const { folders, files } = getChildren(parentPath);
    folders.forEach((folder) => {
      container.appendChild(buildFolderRow(folder, depth));
      if (expandedFolders.has(folder.path)) renderTreeLevel(container, folder.path, depth + 1);
    });
    files.forEach((file) => container.appendChild(buildFileRow(file, depth)));
  }

  function toggleFolderExpanded(path) {
    if (expandedFolders.has(path)) expandedFolders.delete(path);
    else expandedFolders.add(path);
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    renderFilesList();
  }

  // The project-root folder itself is intentionally never rendered as a
  // row — the header's project-name bar (see updateProjectNameBar /
  // btn-project-rename) is the only place its name/rename affordance
  // lives, so the tree here starts one level in, at that folder's own
  // children, instead of showing a redundant top-level folder row that
  // just duplicates the header. It's still a completely real folder
  // underneath (create/import/paste/export all still target it) — just
  // not shown as its own list item.
  function renderFilesList() {
    const list = document.getElementById("files-list");
    if (!list) return;

    updatePasteVisibility();

    const { folders: rootChildFolders, files: rootChildFiles } = getChildren(projectRootPath);
    if (rootChildFolders.length === 0 && rootChildFiles.length === 0) {
      list.innerHTML =
        '<div id="files-empty-state">' +
        '<div id="files-empty-icon">&lt;/&gt;</div>' +
        '<div id="files-empty-text">No File</div>' +
        '</div>';
      return;
    }

    list.innerHTML = "";
    renderTreeLevel(list, projectRootPath, 0);
  }

  // ── Per-item "⋮" options dropdown ───────────────────────────────────────
  function openFileOptionsMenu(path, type, anchorEl) {
    const menu   = document.getElementById("file-options-menu");
    const nameEl = document.getElementById("file-options-filename");
    const pasteItem = document.getElementById("fo-paste");
    const newFileItem = document.getElementById("fo-new-file");
    const newFolderItem = document.getElementById("fo-new-folder");
    const importFileItem = document.getElementById("fo-import-file");
    const setDefaultItem = document.getElementById("fo-set-default");
    const sepNew = document.getElementById("fo-sep-new");
    const deleteItemEl = document.getElementById("fo-delete");
    const cutItemEl = document.getElementById("fo-cut");
    if (!menu || !anchorEl) return;

    fileOptionsTarget = { path, type };
    if (nameEl) nameEl.textContent = baseName(path);
    if (pasteItem) pasteItem.style.display = fileClipboard ? "block" : "none";
    if (newFileItem) newFileItem.style.display = type === "folder" ? "block" : "none";
    if (newFolderItem) newFolderItem.style.display = type === "folder" ? "block" : "none";
    if (importFileItem) importFileItem.style.display = type === "folder" ? "block" : "none";
    if (setDefaultItem) setDefaultItem.style.display = (type === "file" && isManifestTypeAmbiguous(path)) ? "block" : "none";
    if (sepNew) sepNew.style.display = type === "folder" ? "block" : "none";

    // The project-root pseudo-folder is structurally load-bearing (every
    // create/import target points at it) — deleting or cutting it out
    // from under the project would leave nothing for those to target, so
    // both options are hidden specifically for this one folder.
    const isProtectedRoot = type === "folder" && path === projectRootPath;
    if (deleteItemEl) deleteItemEl.style.display = isProtectedRoot ? "none" : "block";
    if (cutItemEl) cutItemEl.style.display = isProtectedRoot ? "none" : "block";

    menu.classList.add("visible");
    const anchorRect = anchorEl.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    let left = anchorRect.right - menuRect.width;
    left = Math.max(margin, Math.min(left, window.innerWidth - menuRect.width - margin));
    let top = anchorRect.bottom + 4;
    if (top + menuRect.height > window.innerHeight - margin) top = anchorRect.top - menuRect.height - 4;
    menu.style.left = left + "px";
    menu.style.top  = top + "px";
    document.getElementById("file-options-scrim")?.classList.add("visible");
  }

  function closeFileOptionsMenu() {
    document.getElementById("file-options-menu")?.classList.remove("visible");
    document.getElementById("file-options-scrim")?.classList.remove("visible");
    fileOptionsTarget = null;
  }

  // ── Files panel "more" dropdown ──────────────────────────────────────────
  function openPanelMoreMenu() {
    const menu = document.getElementById("panel-more-menu");
    const btn = document.getElementById("btn-panel-more");
    const pasteItem = document.getElementById("pm-paste");
    if (!menu || !btn) return;
    if (pasteItem) pasteItem.style.display = fileClipboard ? "block" : "none";
    menu.classList.add("visible");
    const rect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    let left = rect.right - menuRect.width;
    left = Math.max(margin, Math.min(left, window.innerWidth - menuRect.width - margin));
    menu.style.left = left + "px";
    menu.style.top  = (rect.bottom + 4) + "px";
    document.getElementById("panel-more-scrim")?.classList.add("visible");
  }
  function closePanelMoreMenu() {
    document.getElementById("panel-more-menu")?.classList.remove("visible");
    document.getElementById("panel-more-scrim")?.classList.remove("visible");
  }
  function togglePanelMoreMenu() {
    const menu = document.getElementById("panel-more-menu");
    if (menu && menu.classList.contains("visible")) closePanelMoreMenu();
    else openPanelMoreMenu();
  }

  // ── Active file / editor state ──────────────────────────────────────────
  function switchToFile(path) {
    const file = importedFiles.find((f) => f.path === path);
    if (!file || !editorInstance || !monacoInstance) return;

    const model = getOrCreateModel(path, file.content);
    activeFilePath = path;
    editorInstance.setModel(model);
    editorInstance.updateOptions({ readOnly: false });
    hideSelectionHandles();

    updateCurrentFileBar(path);
    document.getElementById("no-file-state")?.classList.add("hidden");

    renderFilesList();
    updateUndoRedo();
    closeFilesPanel();

    window.editorStorage?.setActiveFile(path).catch((err) => console.warn("Could not persist active file", err));
  }

  function updateCurrentFileBar(path) {
    const nameEl = document.getElementById("current-file-name");
    const typeEl = document.getElementById("current-file-type");
    const dotEl = document.getElementById("current-file-dot");
    if (nameEl) nameEl.textContent = baseName(path);
    if (typeEl && dotEl) {
      const info = getFileTypeLabelInfo(baseName(path));
      typeEl.textContent = info.text;
      typeEl.className = "current-file-type " + info.className;
      dotEl.className = "current-file-dot " + info.className;
    }
  }

  function showNoFileState() {
    if (editorInstance) {
      editorInstance.setModel(null);
      editorInstance.updateOptions({ readOnly: true });
    }
    hideSelectionHandles();
    const nameEl = document.getElementById("current-file-name");
    if (nameEl) nameEl.textContent = "No File";
    document.getElementById("current-file-type")?.classList.add("hidden");
    document.getElementById("current-file-dot")?.classList.add("hidden");
    document.getElementById("no-file-state")?.classList.remove("hidden");
    window.editorStorage?.setActiveFile(null).catch(() => {});
  }

  // ── Import ───────────────────────────────────────────────────────────────
  // Folder import: browsers expose each file's full path within the picked
  // directory via webkitRelativePath (e.g. "MyPack/entities/example.json").
  // That's walked here to recreate the same folder/file entries a manual
  // "New Folder" + "New File" pass would produce. targetParentPath defaults
  // to the project-root folder (rather than true root) so an imported
  // folder tree lands inside the project like everything else does.
  function handleFolderImport(fileList, targetParentPath) {
    const parentRoot = targetParentPath !== undefined ? targetParentPath : projectRootPath;

    const files = Array.from(fileList || []).filter((file) => {
      const lower = file.name.toLowerCase();
      return lower.endsWith(".js") || lower.endsWith(".json");
    });
    if (files.length === 0) return;

    const { folders: siblingFolders, files: siblingFiles } = getChildren(parentRoot);
    const rootNames = new Set(siblingFolders.map((i) => i.name).concat(siblingFiles.map((i) => i.name)));
    const topNameRewrite = new Map();
    const createdFolderPaths = new Set();
    const newFolderEntries = [];
    const newlyCreatedTopFolders = [];

    files.forEach((file) => {
      const relPath = file.webkitRelativePath || file.name;
      const segments = relPath.split("/");

      if (segments.length > 1) {
        const topName = segments[0];
        if (!topNameRewrite.has(topName)) {
          let finalName = topName;
          if (rootNames.has(finalName)) finalName = generateCopyName(rootNames, finalName);
          rootNames.add(finalName);
          topNameRewrite.set(topName, finalName);
        }
        segments[0] = topNameRewrite.get(topName);
      }

      const fileName = segments[segments.length - 1];
      const parentSegments = segments.slice(0, -1);

      let builtPath = parentRoot;
      parentSegments.forEach((seg) => {
        const path = joinPath(builtPath, seg);
        if (!createdFolderPaths.has(path) && !importedFolders.some((f) => f.path === path)) {
          const rec = { path, name: seg, parentPath: builtPath, type: "folder", order: nextOrder(builtPath) };
          importedFolders.push(rec);
          newFolderEntries.push(rec);
          createdFolderPaths.add(path);
          if (builtPath === parentRoot) newlyCreatedTopFolders.push(path);
        }
        builtPath = path;
      });

      const filePath = joinPath(builtPath, fileName);

      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === "string" ? reader.result : "";
        importedFiles = importedFiles.filter((f) => f.path !== filePath);
        const rec = { path: filePath, name: fileName, parentPath: builtPath, type: "file", content, order: nextOrder(builtPath) };
        importedFiles.push(rec);
        window.editorStorage?.saveEntry(rec).catch((err) => console.warn("Could not persist imported file", err));
        renderFilesList();
        rebuildJsonSchemaRegistrations();
      };
      reader.onerror = () => console.warn("Could not read imported file", reader.error);
      reader.readAsText(file);
    });

    if (newFolderEntries.length) {
      window.editorStorage?.saveEntries(newFolderEntries).catch((err) => console.warn("Could not persist imported folders", err));
      newlyCreatedTopFolders.forEach((p) => expandedFolders.add(p));
      if (parentRoot) expandedFolders.add(parentRoot);
      window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    }
    renderFilesList();
  }

  // Per-folder "Import File": loose files (no directory picker) dropped
  // straight into a specific folder chosen from that folder's own "⋮"
  // menu — separate from the panel-wide "Import" (which always imports a
  // whole picked directory into the project root).
  function handleFileImport(fileList, targetParentPath) {
    const files = Array.from(fileList || []).filter((file) => {
      const lower = file.name.toLowerCase();
      return lower.endsWith(".js") || lower.endsWith(".json") || lower.endsWith(".txt");
    });
    if (files.length === 0) return;

    const { folders: sibFolders, files: sibFiles } = getChildren(targetParentPath);
    const siblingNames = new Set(sibFolders.map((i) => i.name).concat(sibFiles.map((i) => i.name)));

    files.forEach((file) => {
      let name = file.name;
      if (siblingNames.has(name)) name = generateCopyName(siblingNames, name);
      siblingNames.add(name);
      const filePath = joinPath(targetParentPath, name);

      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === "string" ? reader.result : "";
        importedFiles = importedFiles.filter((f) => f.path !== filePath);
        const rec = { path: filePath, name, parentPath: targetParentPath, type: "file", content, order: nextOrder(targetParentPath) };
        importedFiles.push(rec);
        window.editorStorage?.saveEntry(rec).catch((err) => console.warn("Could not persist imported file", err));
        renderFilesList();
        rebuildJsonSchemaRegistrations();
      };
      reader.onerror = () => console.warn("Could not read imported file", reader.error);
      reader.readAsText(file);
    });

    expandedFolders.add(targetParentPath);
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});
    renderFilesList();
  }

  // ── Bind everything ──────────────────────────────────────────────────────
  function bindFilesPanel() {
    document.getElementById("btn-files")?.addEventListener("click", toggleFilesPanel);

    document.getElementById("files-overlay")?.addEventListener("click", closeFilesPanel);

    document.getElementById("folder-import-input")?.addEventListener("change", (e) => {
      handleFolderImport(e.target.files);
      e.target.value = "";
    });

    document.getElementById("file-import-input")?.addEventListener("change", (e) => {
      if (fileImportTarget) handleFileImport(e.target.files, fileImportTarget);
      fileImportTarget = null;
      e.target.value = "";
    });

    document.getElementById("btn-test-export")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      exportTestWorld();
    });

    // ── Project name row ─────────────────────────────────────────────────
    document.getElementById("btn-project-rename")?.addEventListener("click", () => {
      if (!projectRootPath) return;
      showRenameDialogFor(projectRootPath, "folder");
    });

    // ── Files panel "more" dropdown ─────────────────────────────────────
    document.getElementById("btn-panel-more")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanelMoreMenu();
    });
    document.getElementById("pm-import")?.addEventListener("click", () => {
      closePanelMoreMenu();
      document.getElementById("folder-import-input")?.click();
    });
    document.getElementById("pm-paste")?.addEventListener("click", () => {
      closePanelMoreMenu();
      pasteInto(projectRootPath);
    });
    document.getElementById("pm-new-file")?.addEventListener("click", () => {
      closePanelMoreMenu();
      showCreateDialog(projectRootPath, "file");
    });
    document.getElementById("pm-new-folder")?.addEventListener("click", () => {
      closePanelMoreMenu();
      showCreateDialog(projectRootPath, "folder");
    });
    document.getElementById("pm-undo")?.addEventListener("click", () => {
      closePanelMoreMenu();
      fileActionUndo();
    });
    document.getElementById("pm-redo")?.addEventListener("click", () => {
      closePanelMoreMenu();
      fileActionRedo();
    });
    document.getElementById("pm-delete-all")?.addEventListener("click", () => {
      closePanelMoreMenu();
      deleteAllFiles();
    });
    document.getElementById("panel-more-scrim")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      closePanelMoreMenu();
    });
    document.addEventListener("pointerdown", (e) => {
      const menu = document.getElementById("panel-more-menu");
      const btn = document.getElementById("btn-panel-more");
      if (!menu || !menu.classList.contains("visible")) return;
      if (!menu.contains(e.target) && !(btn && btn.contains(e.target))) closePanelMoreMenu();
    }, true);

    // ── Select-mode "⋮" dropdown (Cancel / Copy / Cut / Download / Delete) ─
    document.getElementById("btn-select-more")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSelectModeMenu();
    });
    document.getElementById("sm-cancel")?.addEventListener("click", () => {
      closeSelectModeMenu();
      exitSelectMode();
    });
    document.getElementById("sm-copy")?.addEventListener("click", () => {
      closeSelectModeMenu();
      copySelectedEntries();
    });
    document.getElementById("sm-cut")?.addEventListener("click", () => {
      closeSelectModeMenu();
      cutSelectedEntries();
    });
    document.getElementById("sm-download")?.addEventListener("click", () => {
      closeSelectModeMenu();
      downloadSelectedAsZip();
    });
    document.getElementById("sm-delete")?.addEventListener("click", () => {
      closeSelectModeMenu();
      deleteSelectedEntries();
    });
    document.getElementById("select-mode-scrim")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      closeSelectModeMenu();
    });
    document.addEventListener("pointerdown", (e) => {
      const menu = document.getElementById("select-mode-menu");
      const btn = document.getElementById("btn-select-more");
      if (!menu || !menu.classList.contains("visible")) return;
      if (!menu.contains(e.target) && !(btn && btn.contains(e.target))) closeSelectModeMenu();
    }, true);

    // ── "⋮" options dropdown items ────────────────────────────────────
    document.getElementById("fo-new-file")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target && target.type === "folder") showCreateDialog(target.path, "file");
    });
    document.getElementById("fo-new-folder")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target && target.type === "folder") showCreateDialog(target.path, "folder");
    });
    document.getElementById("fo-import-file")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (!target || target.type !== "folder") return;
      fileImportTarget = target.path;
      document.getElementById("file-import-input")?.click();
    });
    document.getElementById("fo-set-default")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target && target.type === "file") setManifestAsDefault(target.path);
    });
    document.getElementById("fo-paste")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (!target) return;
      if (target.type === "folder") { pasteInto(target.path); return; }
      const file = importedFiles.find((f) => f.path === target.path);
      pasteInto(file ? file.parentPath : projectRootPath);
    });
    document.getElementById("fo-delete")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) deleteItem(target.path, target.type);
    });
    document.getElementById("fo-copy")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) copyItem(target.path, target.type);
    });
    document.getElementById("fo-cut")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) cutItem(target.path, target.type);
    });
    document.getElementById("fo-download")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (!target) return;
      if (target.type === "file") downloadSingleFile(target.path);
      else downloadFolderAsZip(target.path);
    });
    document.getElementById("fo-select")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) enterSelectMode(target.path);
    });
    document.getElementById("fo-rename")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) showRenameDialogFor(target.path, target.type);
    });

    document.getElementById("file-options-scrim")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      closeFileOptionsMenu();
    });

    document.addEventListener("pointerdown", (e) => {
      const menu = document.getElementById("file-options-menu");
      if (!menu || !menu.classList.contains("visible")) return;
      if (!menu.contains(e.target)) closeFileOptionsMenu();
    }, true);

    // ── Confirm dialog ─────────────────────────────────────────────────
    document.getElementById("confirm-cancel-btn")?.addEventListener("click", hideConfirmDialog);
    document.getElementById("confirm-overlay")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      hideConfirmDialog();
    });

    // ── Create/rename dialog ─────────────────────────────────────────────
    document.getElementById("rename-close-btn")?.addEventListener("click", hideRenameDialog);
    document.getElementById("rename-overlay")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      hideRenameDialog();
    });
    document.getElementById("rename-ok-btn")?.addEventListener("click", submitNameDialog);
    document.getElementById("rename-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitNameDialog();
      }
    });
  }

  // The rename dialog's vertical position needs to track the on-screen
  // keyboard (same reason main.js's own keyboard-docked toolbar does) —
  // that used to be wired up from inside main.js's bindKeyboardToolbar();
  // now that the dialog itself lives entirely in this module, this module
  // owns those listeners too.
  function bindRenameDialogViewportTracking() {
    if (!window.visualViewport) return;
    window.visualViewport.addEventListener("resize", positionRenameDialog);
    window.visualViewport.addEventListener("scroll", positionRenameDialog);
  }

  // ── Public API ───────────────────────────────────────────────────────────
  function init(monaco, editor, hooks) {
    monacoInstance = monaco;
    editorInstance = editor;
    hideSelectionHandles = (hooks && hooks.hideSelectionHandles) || hideSelectionHandles;
    updateUndoRedo = (hooks && hooks.updateUndoRedo) || updateUndoRedo;

    bindFilesPanel();
    bindRenameDialogViewportTracking();
    restorePersistedFiles();
  }

  return { init, getProjectFiles };
})();
