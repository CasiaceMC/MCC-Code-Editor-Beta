/*files-panel.js*/
/*
 * Owns the entire Files panel / file-tree module: state, IndexedDB sync,
 * tree rendering, every "⋮" dropdown and dialog, select mode, the
 * project-root pseudo-folder + migration, import/download, and .mcworld
 * export gathering.
 *
 * Exposed as window.filesPanel with a single init() entry point that
 * main.js's boot() calls once the Monaco editor instance exists, handing
 * over the two editor-core things this module needs back
 * (hideSelectionHandles, updateUndoRedo) rather than reaching into
 * main.js's own closure directly — same arm's-length pattern already used
 * for window.editorStorage / window.worldArchiver.
 */

window.filesPanel = (function () {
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
  let fileImportTarget = null;   // folder the per-folder "Import File" was opened for
  let folderImportTarget = null; // folder the per-folder "Import Folder" was opened for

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

  // ── Per-file Monaco models ──────────────────────────────────────────────
  const fileModels = new Map();

  function getModelUriForPath(path) {
     return monacoInstance.Uri.from({ scheme: "file", path: "/" + path });
  }

  function getOrCreateModel(path, content) {
    if (fileModels.has(path)) return fileModels.get(path);
    const uri = getModelUriForPath(path);
    const model = monacoInstance.editor.createModel(content, getLanguageForPath(path), uri);
    fileModels.set(path, model);

    model.onDidChangeContent(() => {
      scheduleAutosaveForPath(path);
      markChanged(path);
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
      entities:              "behavior/entities.json",
      items:                 "behavior/items.json",
      blocks:                "behavior/blocks.json",
      recipes:               "behavior/recipes.json",
      loot_tables:           "behavior/loot_tables.json",
      spawn_rules:           "behavior/spawn_rules.json",
      trading:               "behavior/trading.json",
      animations:            "behavior/animations.json",
      animation_controllers: "behavior/animation_controller.json",
      item_catalog:          "behavior/crafting_item_catalog.json"
    },
    resource: {
      entity:                "resources/entity.json",
      items:                 "resources/items.json",
      blocks:                "resources/blocks.json",
      animations:            "resources/actor_animation.json",
      animation_controllers: "resources/animation_controller.json",
      attachables:           "resources/attachables.json",
      biomes:                "resources/biomes.json",
      particles:             "resources/particles.json",
      materials:             "resources/materials.json",
      render_controllers:    "resources/render_controllers.json",
      fog:                   "resources/fog.json"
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

  function resolveSchemaForFile(filePath) {
    const name = baseName(filePath);
    if (FILENAME_SCHEMA_OVERRIDES[name]) return FILENAME_SCHEMA_OVERRIDES[name];

    const parentDir = parentOf(filePath);
    const folderName = parentDir ? baseName(parentDir) : null;
    if (!folderName) return null;

    const grandParentDir = parentOf(parentDir);
    if (folderName === "entity" && grandParentDir && baseName(grandParentDir) === "models") {
      return "resources/model_entity.json";
    }

    const packType = getManifestPackType(findNearestManifest(filePath));
    if (name === "blocks.json" && packType === "resource") return "resources/blocks.json";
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

  let schemaPackagePromise = null;

  function getSchemaPackage() {
    if (!schemaPackagePromise) {
      schemaPackagePromise = window.editorStorage
        ? window.editorStorage.getPackage("schemas")
            .then((rec) => (rec && rec.current && rec.current.files) || null)
            .catch(() => null)
        : Promise.resolve(null);
    }
    return schemaPackagePromise;
  }

  function fetchSchemaContent(relPath) {
    if (schemaContentCache.has(relPath)) return schemaContentCache.get(relPath);
    const promise = getSchemaPackage()
      .then((files) => {
        if (!files || typeof files[relPath] !== "string") return null;
        const schema = JSON.parse(files[relPath]);
        return SCHEMA_PATCHES[relPath] ? SCHEMA_PATCHES[relPath](schema) : schema;
      })
      .catch((err) => { console.warn("Could not load JSON schema", relPath, err); return null; });
    schemaContentCache.set(relPath, promise);
    return promise;
  }

  document.addEventListener("mcc-packages-changed", (e) => {
    if (!e.detail || e.detail.id !== "schemas") return;
    schemaPackagePromise = null;
    schemaContentCache.clear();
    rebuildJsonSchemaRegistrations();
  });

  let schemaRebuildTimer = null;
  function scheduleSchemaRebuild() {
    clearTimeout(schemaRebuildTimer);
    schemaRebuildTimer = setTimeout(rebuildJsonSchemaRegistrations, 600);
  }

  async function rebuildJsonSchemaRegistrations() {
    if (!monacoInstance) return;
    scheduleErrorScan();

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

  function getFileContext(path) {
    const parentDir = parentOf(path);
    return {
      name: baseName(path),
      folderName: parentDir ? baseName(parentDir) : null,
      packType: getManifestPackType(findNearestManifest(path))
    };
  }

  function syncLanguageHelperFiles() {
    window.languageHelpers?.javascript?.syncProjectFiles?.(getProjectFiles());
  }

  // ── Error badges ────────────────────────────────────────────────────────
  let errorPaths = new Set();
  let errorTimer = null;

  function syncErrorsFromMarkers(uris) {
    let dirty = false;
    uris.forEach((uri) => {
      const path = uri.path.replace(/^\//, "");
      if (!fileModels.has(path)) return;
      const bad = monacoInstance.editor.getModelMarkers({ resource: uri })
        .some((m) => m.severity === monacoInstance.MarkerSeverity.Error);
      if (bad === errorPaths.has(path)) return;
      if (bad) errorPaths.add(path);
      else errorPaths.delete(path);
      dirty = true;
    });
    if (!dirty) return;
    const badge = document.getElementById("project-error");
    if (badge) badge.style.display = errorPaths.size ? "inline-block" : "none";
    renderFilesList();
  }
  
  function scheduleErrorScan() {
    clearTimeout(errorTimer);
    errorTimer = setTimeout(scanErrors, 700);
  }

  async function scanErrors() {
    const found = new Set();
    for (const file of importedFiles.slice()) {
      if (file.binary) continue;
      const language = getLanguageForPath(file.path);
      try {
        if (language === "json") {
          const text = getFileLiveContent(file);
          if (text.trim()) {
            try { JSON.parse(text); } catch (e) { found.add(file.path); }
          }
        } else if (language === "javascript") {
          const model = getOrCreateModel(file.path, file.content);
          const access = await monacoInstance.languages.typescript.getJavaScriptWorker();
          const client = await access(model.uri);
          const list = await client.getSyntacticDiagnostics(model.uri.toString());
          if (list.length) found.add(file.path);
        }
      } catch (err) {
        console.warn("Could not check " + file.path, err);
      }
    }
    errorPaths = found;
    const badge = document.getElementById("project-error");
    if (badge) badge.style.display = found.size ? "inline-block" : "none";
    renderFilesList();
  }

  function appendBadge(row, hasError, changed, savedIcon) {
    const icons = [];
    if (hasError) icons.push("i-bug error-badge");
    if (changed) icons.push("i-changed changed-badge");
    else if (savedIcon && !hasError) icons.push(savedIcon + " saved-badge");

    icons.forEach((icon) => {
      const badge = document.createElement("span");
      badge.className = "icon row-badge " + icon;
      row.appendChild(badge);
    });
  }

  function updateChangedBadge() {
    const badge = document.getElementById("project-changed");
    if (!badge) return;
    const changed = importedFiles.some((f) => f.changed) ||
      importedFolders.some((f) => f.changed && f.path !== projectRootPath);
    badge.style.display = changed ? "inline-block" : "none";
  }

  function saveFlags(items) {
    if (!items.length) return;
    const entries = items.map((e) => e.type === "file" ? liveFileSnapshot(e) : e);
    window.editorStorage?.saveEntries(entries).catch((err) => console.warn("Could not save badges", err));
  }

  function clearSaved(path) {
    const items = importedFiles.concat(importedFolders)
      .filter((e) => e.saved && (e.path === path || path.startsWith(e.path + "/")));
    items.forEach((e) => { e.saved = false; });
    saveFlags(items);
  }

  function markChanged(path) {
    const file = importedFiles.find((f) => f.path === path);
    if (!file) return;
    clearSaved(path);
    if (file.changed) return;
    file.changed = true;
    saveFlags([file]);
    updateChangedBadge();
  }

  function markDownloaded(paths) {
    const covered = (p) => paths.some((x) => p === x || p.startsWith(x + "/"));
    const items = importedFiles.concat(importedFolders)
      .filter((e) => covered(e.path) && (e.changed || paths.includes(e.path)));
    items.forEach((e) => {
      e.changed = false;
      if (paths.includes(e.path)) e.saved = true;
    });
    saveFlags(items);
    renderFilesList();
  }

  function clearChanged() {
    const items = importedFiles.concat(importedFolders).filter((e) => e.changed);
    items.forEach((e) => { e.changed = false; });
    saveFlags(items);
    renderFilesList();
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
    const input = document.getElementById("project-name-input");
    if (input) input.value = projectRootPath ? baseName(projectRootPath) : DEFAULT_PROJECT_NAME;
  }

  // Loads a file into the editor without touching the Files panel's own
  // open/closed state — shared by startup restore and switchToFile.
  function activateFile(path, content) {
    if (!editorInstance) return;
    const file = importedFiles.find((f) => f.path === path);
    const binary = !!(file && file.binary);
    activeFilePath = path;
    editorInstance.setModel(binary ? null : getOrCreateModel(path, content));
    editorInstance.updateOptions({ readOnly: binary });
    hideSelectionHandles();
    updateCurrentFileBar(path);
    document.getElementById("no-file-state")?.classList.add("hidden");
    showPreview(binary ? file : null);
    renderFilesList();
    updateUndoRedo();
  }

  function restorePersistedFiles() {
    if (!window.editorStorage) return;

    window.editorStorage.init()
      .then(() => Promise.all([
        window.editorStorage.getAllEntries(),
        window.editorStorage.getExpandedFolders(),
        window.editorStorage.getActiveFile(),
        window.editorStorage.getDefaultManifests()
      ]))
      .then(([entries, expanded, activePath, defaults]) => {
        defaultManifests = defaults || { data: null, resources: null };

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
            window.editorStorage.setActiveFile(resolvedActivePath).catch(() => {});
          }

          const file = resolvedActivePath && importedFiles.find((f) => f.path === resolvedActivePath);
          if (file) activateFile(resolvedActivePath, file.content);
        });
      })
      .catch((err) => console.warn("Could not restore persisted files", err));
  }

  // ── Download (single file / folder-as-zip / multi-select-as-zip) ────────
  const BINARY_EXT = /\.(png|jpe?g|tga|ogg|wav|fsb|mcstructure|nbt|dat)$/i;

  function readImport(file) {
    return file.arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      if (!BINARY_EXT.test(file.name) && bytes.indexOf(0) === -1) {
        try { return { content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch (e) {}
      }
      return { content: "", binary: true, bytes };
    });
  }

  function decodeTga(b) {
    const type = b[2], w = b[12] | (b[13] << 8), h = b[14] | (b[15] << 8), bpp = b[16] >> 3;
    const gray = type === 3 || type === 11;
    const rle = type === 10 || type === 11;
    if (![2, 3, 10, 11].includes(type) || !w || !h || w * h > 16777216) return null;
    if (gray ? bpp !== 1 : bpp !== 3 && bpp !== 4) return null;

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(w, h);
    let at = 18 + b[0] + (b[1] ? (b[5] | (b[6] << 8)) * Math.ceil(b[7] / 8) : 0);
    let count = 0, repeat = false, src = at;

    for (let i = 0; i < w * h; i++) {
      let read = true;
      if (rle) {
        if (count === 0) {
          const head = b[at++];
          count = (head & 127) + 1;
          repeat = head > 127;
        } else {
          read = !repeat;
        }
        count--;
      }
      if (read) { src = at; at += bpp; }
      const row = Math.floor(i / w);
      const o = (((b[17] & 32) ? row : h - 1 - row) * w + (i % w)) * 4;
      image.data[o] = b[src + (gray ? 0 : 2)];
      image.data[o + 1] = b[src + (gray ? 0 : 1)];
      image.data[o + 2] = b[src];
      image.data[o + 3] = bpp === 4 ? b[src + 3] : 255;
    }

    ctx.putImageData(image, 0, 0);
    return canvas;
  }

  let previewUrl = null;
  let previewAudio = null;

  const CANT_READ_HTML =
    '<div class="cant-read">' +
    '<div class="cant-read-icon">&lt;/&gt;<span class="cant-read-sticker">?</span></div>' +
    '<div class="cant-read-text">Can\'t Read File</div>' +
    '</div>';

  function setPreviewMode(on) {
    document.body.classList.toggle("previewing", on);
    ["btn-find", "btn-diagnose"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = on;
    });
    if (!on) return;
    document.activeElement?.blur?.();
    ["btn-undo", "btn-redo"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = true;
    });
    ["find-dropdown", "find-bubble", "error-bubble"].forEach((id) => {
      document.getElementById(id)?.classList.remove("visible");
    });
    document.getElementById("btn-find")?.classList.remove("active");
  }

  function formatTime(seconds) {
    if (!isFinite(seconds)) return "0:00";
    return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
  }

  function buildAudioPlayer(box, url, fail) {
    const audio = new Audio(url);
    previewAudio = audio;

    const player = document.createElement("div");
    player.id = "audio-player";
    player.innerHTML =
      '<input type="range" id="audio-seek" min="0" max="1000" value="0">' +
      '<div id="audio-time">0:00 / 0:00</div>' +
      '<button type="button" id="audio-toggle" title="Play"><span class="icon i-play"></span></button>';
    box.appendChild(player);

    const seek = player.querySelector("#audio-seek");
    const time = player.querySelector("#audio-time");
    const toggle = player.querySelector("#audio-toggle");

    const update = () => {
      const ratio = isFinite(audio.duration) && audio.duration ? audio.currentTime / audio.duration : 0;
      seek.value = Math.round(ratio * 1000);
      seek.style.setProperty("--fill", ratio * 100 + "%");
      time.textContent = formatTime(audio.currentTime) + " / " + formatTime(audio.duration);
      toggle.firstElementChild.className = "icon " + (audio.paused ? "i-play" : "i-pause");
      toggle.title = audio.paused ? "Play" : "Pause";
    };

    ["loadedmetadata", "timeupdate", "play", "pause", "ended"].forEach((type) => audio.addEventListener(type, update));
    audio.onerror = () => { if (previewAudio === audio) fail(); };

    seek.addEventListener("input", () => {
      if (isFinite(audio.duration)) audio.currentTime = (seek.value / 1000) * audio.duration;
      update();
    });
    toggle.addEventListener("click", () => {
      if (audio.paused) audio.play().catch(fail);
      else audio.pause();
    });
  }

  function bindImageZoom(stage, el) {
    const points = new Map();
    let scale = 1, x = 0, y = 0;
    let startX = 0, startY = 0, moved = false, lastTap = 0;
    const apply = () => { el.style.transform = "translate(" + x + "px, " + y + "px) scale(" + scale + ")"; };

    stage.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      stage.setPointerCapture(e.pointerId);
      moved = points.size > 0;
      startX = e.clientX;
      startY = e.clientY;
      points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    });

    stage.addEventListener("pointermove", (e) => {
      const prev = points.get(e.pointerId);
      if (!prev) return;
      const next = { x: e.clientX, y: e.clientY };
      if (Math.hypot(next.x - startX, next.y - startY) > 8) moved = true;

      if (points.size === 1) {
        x += next.x - prev.x;
        y += next.y - prev.y;
      } else if (points.size === 2) {
        const other = Array.from(points).find(([id]) => id !== e.pointerId)[1];
        const before = Math.hypot(prev.x - other.x, prev.y - other.y) || 1;
        const after = Math.hypot(next.x - other.x, next.y - other.y);
        const newScale = Math.min(20, Math.max(1, scale * after / before));
        const k = newScale / scale;
        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        x = (next.x + other.x) / 2 - cx - ((prev.x + other.x) / 2 - cx - x) * k;
        y = (next.y + other.y) / 2 - cy - ((prev.y + other.y) / 2 - cy - y) * k;
        scale = newScale;
      }

      points.set(e.pointerId, next);
      if (scale === 1) { x = 0; y = 0; }
      apply();
    });

    stage.addEventListener("pointerup", (e) => {
      points.delete(e.pointerId);
      if (moved || points.size) return;
      const now = Date.now();
      if (now - lastTap < 300) { scale = 1; x = 0; y = 0; apply(); }
      lastTap = now;
    });
    stage.addEventListener("pointercancel", (e) => points.delete(e.pointerId));
  }

  function showPreview(file) {
    let box = document.getElementById("file-preview");
    if (!box) {
      box = document.createElement("div");
      box.id = "file-preview";
      document.body.appendChild(box);
    }
    if (previewAudio) {
      previewAudio.onerror = null;
      previewAudio.pause();
      previewAudio = null;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    box.innerHTML = "";
    box.classList.toggle("visible", !!file);
    setPreviewMode(!!file);
    if (!file) return;

    const fail = () => { box.innerHTML = CANT_READ_HTML; };
    const ext = file.name.split(".").pop().toLowerCase();
    const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", ogg: "audio/ogg", wav: "audio/wav" }[ext];
    const blobUrl = () => (previewUrl = URL.createObjectURL(new Blob([file.bytes], { type: mime })));

    if (mime && mime.startsWith("audio")) {
      buildAudioPlayer(box, blobUrl(), fail);
      return;
    }

    let el = null;
    if (ext === "tga") {
      el = decodeTga(file.bytes);
    } else if (mime) {
      el = document.createElement("img");
      el.draggable = false;
      el.onerror = () => { if (el.isConnected) fail(); };
      el.src = blobUrl();
    }
    if (!el) { fail(); return; }

    const stage = document.createElement("div");
    stage.id = "image-stage";
    stage.appendChild(el);
    box.appendChild(stage);
    bindImageZoom(stage, el);
  }
  
  function getFileLiveContent(file) {
    if (file.binary) return file.bytes;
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
    markDownloaded([path]);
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
    markDownloaded([folderPath]);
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
    markDownloaded(Array.from(selectedFiles));
    exitSelectMode();
  }

  // Resolves a manifest file's pack type — "behavior" for a modules[].type
  // of "data", "resource" for "resources", null if neither/invalid JSON.
  // Shared by schema resolution, the ambiguity detection below, and the
  // export path itself, so all of them agree on exactly what counts as a
  // valid pack type.
  function getManifestPackType(file) {
    if (!file) return null;
    let data;
    try {
      data = JSON.parse(getFileLiveContent(file));
    } catch (e) {
      return null; // invalid JSON mid-edit
    }
    const modules = (data && data.modules) || [];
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

  // Keeps the default-manifest pointers valid when a manifest (or any
  // folder containing one) is renamed — without this the stored path goes
  // stale and the manifest silently stops being the default.
  function remapDefaultManifests(oldPath, newPath) {
    let changed = false;
    ["data", "resources"].forEach((key) => {
      const p = defaultManifests[key];
      if (!p) return;
      if (p === oldPath) {
        defaultManifests[key] = newPath;
        changed = true;
      } else if (p.startsWith(oldPath + "/")) {
        defaultManifests[key] = newPath + p.slice(oldPath.length);
        changed = true;
      }
    });
    if (changed) window.editorStorage?.setDefaultManifests(defaultManifests).catch(() => {});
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
  // has — for packs (and db files) to hand off.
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
  // Monaco text models) would corrupt them.
  
  const WORLD_DIR = "assets/world-archiver/test_world/";
  const DB_FIXED_FILES = ["000003.log", "CURRENT", "MANIFEST-000002"];
  let exportCount = 0;

  function fetchBytes(url) {
    return fetch(url)
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
      .then((buf) => new Uint8Array(buf));
  }

  function fetchFixedDbFiles() {
    return Promise.all(DB_FIXED_FILES.map((name) =>
      fetchBytes(WORLD_DIR + "db/" + name)
        .then((bytes) => ({ relPath: name, bytes }))
        .catch((err) => { console.warn("Could not fetch db file", name, err); return null; })
    )).then((results) => results.filter(Boolean));
  }

  function showExportError(message) {
    showConfirmDialog({ title: "Export", message, confirmLabel: "OK", onConfirm: () => {} });
  }

  function gatherPacks() {
    const packs = [];

    getResolvedManifestsForExport().forEach((mf) => {
      let data;
      try { data = JSON.parse(getFileLiveContent(mf)); } catch (e) { return; }

      const packType = getManifestPackType(mf);
      const uuid = data.header && data.header.uuid;
      const version = data.header && data.header.version;
      if (!packType || !uuid || !Array.isArray(version)) return;

      const packRootDir = parentOf(mf.path);
      const prefix = packRootDir ? packRootDir + "/" : "";
      const folderName = sanitizePackFolderName(packRootDir ? baseName(packRootDir) : "pack");
      const packFiles = importedFiles.filter((f) => packRootDir ? f.path.startsWith(prefix) : f.parentPath === null);
      const files = packFiles.map((f) => ({
        relPath: f.path.slice(prefix.length),
        content: getFileLiveContent(f)
      }));

      packs.push({ packType, folderName, uuid, version, files });
    });

    return packs;
  }

  function updateExportCount() {
    const el = document.getElementById("export-count");
    if (el) el.textContent = "Exports: " + exportCount;
  }

  function loadExportCount() {
    window.editorStorage?.getExportCount()
      .then((value) => { exportCount = value; updateExportCount(); })
      .catch(() => {});
  }

  function saveExportCount(value) {
    exportCount = value;
    updateExportCount();
    window.editorStorage?.setExportCount(value).catch(() => {});
  }

  function resetExportCount() {
    showConfirmDialog({
      title: "Reset export count?",
      message: "The next world export will be number 1.",
      confirmLabel: "Reset",
      danger: true,
      onConfirm: () => saveExportCount(0)
    });
  }

  function buildWorldName(number) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return "[TEST-" + number + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + "/" +
      pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + d.getFullYear() + "]";
  }

  function needsDefaultManifest() {
    return ["behavior", "resource"].some((type) => {
      const list = importedFiles.filter((f) => baseName(f.path) === "manifest.json" && getManifestPackType(f) === type);
      return list.length > 1 && !list.some((f) => f.path === defaultManifests[defaultKeyForPackType(type)]);
    });
  }

  function exportTestWorld() {
    if (needsDefaultManifest()) { showExportError("Choose a default manifest first"); return; }
    const packs = gatherPacks();
    if (!packs.length) { showExportError("No manifest.json found"); return; }

    Promise.all([fetchBytes(WORLD_DIR + "level.dat"), fetchFixedDbFiles()])
      .then(([levelDat, dbFiles]) => {
        const number = exportCount + 1;
        window.worldArchiver?.exportWorld(packs, buildWorldName(number), dbFiles, levelDat,
              () => { saveExportCount(number); clearChanged(); });
      })
      .catch((err) => {
        console.warn("Could not load level.dat", err);
        showExportError("Could not load level.dat");
      });
  }

  function exportPack() {
    if (needsDefaultManifest()) { showExportError("Choose a default manifest first"); return; }
    const packs = gatherPacks();
    if (!packs.length) { showExportError("No manifest.json found"); return; }
    const name = baseName(projectRootPath || DEFAULT_PROJECT_NAME).replace(/[\\/:*?"<>|]/g, "_");
    window.worldArchiver?.exportPack(packs, name + (packs.length > 1 ? ".mcaddon" : ".mcpack"), clearChanged);
  }

  function openExportMenu() {
    const menu = document.getElementById("export-menu");
    const btn = document.getElementById("btn-test-export");
    if (!menu || !btn) return;
    menu.classList.add("visible");
    const rect = btn.getBoundingClientRect();
    menu.style.left = Math.max(8, rect.right - menu.offsetWidth) + "px";
    menu.style.top = (rect.bottom + 4) + "px";
    document.getElementById("export-menu-scrim")?.classList.add("visible");
  }

  function closeExportMenu() {
    document.getElementById("export-menu")?.classList.remove("visible");
    document.getElementById("export-menu-scrim")?.classList.remove("visible");
  }

  function openFilesPanel() {
    const panel   = document.getElementById("files-panel");
    const overlay = document.getElementById("files-overlay");
    if (!panel || !overlay) return;

    document.activeElement?.blur?.();
    hideSelectionHandles();
    renderFilesList();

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
    if (panel.classList.contains("visible")) closeFilesPanel();
    else openFilesPanel();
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

  // ── File action undo/redo (create/delete/rename/move) ───────────────────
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
      if (fileModels.has(p)) disposeModelForPath(p);
      if (activeFilePath === p) { activeFilePath = null; showNoFileState(); }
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
    file.changed = true;
    file.saved = false;
    file.content = content;
    window.editorStorage?.saveEntry(file).catch(() => {});
    remapDefaultManifests(oldPath, newPath);

    if (fileClipboard) {
      fileClipboard.items.forEach((item) => { if (item.path === oldPath) item.path = newPath; });
    }

    if (activeFilePath === oldPath) {
      activeFilePath = newPath;
      activateFile(newPath, content);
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
    if (oldPath !== projectRootPath) folder.changed = true;

    newEntries.push(folder);
    importedFolders.forEach((f) => { if (f.path.startsWith(newPrefix)) newEntries.push(f); });
    importedFiles.forEach((f) => { if (f.path.startsWith(newPrefix)) newEntries.push(f); });

    window.editorStorage?.deleteEntries(oldPaths).catch(() => {});
    window.editorStorage?.saveEntries(newEntries).catch(() => {});

    if (activeFilePath && activeFilePath.startsWith(newPrefix)) {
      const activeFile = importedFiles.find((f) => f.path === activeFilePath);
      activateFile(activeFilePath, activeFile ? activeFile.content : "");
      window.editorStorage?.setActiveFile(activeFilePath).catch(() => {});
    }

    remapDefaultManifests(oldPath, newPath);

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
    const snapshot = importedFolders.filter((f) => f.path !== projectRootPath).map((f) => ({ ...f }))
      .concat(importedFiles.map((f) => liveFileSnapshot(f)));
    const allPaths = snapshot.map((e) => e.path);

    importedFiles.forEach((f) => disposeModelForPath(f.path));

    importedFiles = [];
    importedFolders = importedFolders.filter((f) => f.path === projectRootPath);
    expandedFolders = new Set(projectRootPath ? [projectRootPath] : []);
    selectedFiles.clear();
    fileClipboard = null;
    activeFilePath = null;

    showNoFileState();

    window.editorStorage?.deleteEntries(allPaths).catch((err) => console.warn("Could not delete all persisted files", err));
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});

    if (selectMode) exitSelectMode();

    renderFilesList();
    rebuildJsonSchemaRegistrations();

    if (snapshot.length) {
      pushFileAction({
        undo: () => restoreEntries(snapshot),
        redo: () => performDeleteAllFiles()
      });
    }
  }

  // ── Copy / Cut / Paste (recursive for folders) ──────────────────────────
  function copyItem(path, type) {
    fileClipboard = { items: [{ path, type }], mode: "copy" };
  }

  function cutItem(path, type) {
    fileClipboard = { items: [{ path, type }], mode: "cut" };
  }

  function hasManifest(dirPath) {
    return importedFiles.some((f) => f.path === joinPath(dirPath, "manifest.json"));
  }

  function getCopyDirectoryText(path, type) {
    let packDir = null;
    let dir = type === "folder" ? path : parentOf(path);
    while (dir !== null) {
      if (hasManifest(dir)) { packDir = dir; break; }
      dir = parentOf(dir);
    }
    const base = packDir !== null ? packDir : projectRootPath;
    let rel = path;
    if (base && path === base) rel = "";
    else if (base && path.startsWith(base + "/")) rel = path.slice(base.length + 1);
    let text = "./" + rel;
    if (type === "folder" && !text.endsWith("/")) text += "/";
    return text;
  }

  function copyTextToClipboard(text) {
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (err) {}
      document.body.removeChild(ta);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(fallback);
    } else {
      fallback();
    }
  }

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
        const record = { ...src, path: newPath, name: newName, parentPath: targetParentPath, type: "file", content, order: nextOrder(targetParentPath) };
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
        if (src.path === projectRootPath) return;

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
          const rec = { ...f, path: np, name: f.name, parentPath: newParent, type: "file", content, order: f.order };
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

    createdEntries.forEach((e) => { delete e.changed; delete e.saved; });
    
    window.editorStorage?.saveEntries(createdEntries).catch(() => {});
    window.editorStorage?.setExpandedFolders(Array.from(expandedFolders)).catch(() => {});

    fileClipboard = null;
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

  // ── Select mode ──────────────────────────────────────────────────────────
  function updateSelectionHeader() {
    const title = document.getElementById("files-panel-title");
    if (title) title.textContent = selectMode ? (selectedFiles.size + " Selected") : "Files";

    const moreBtn = document.getElementById("btn-panel-more");
    const selectMoreBtn = document.getElementById("btn-select-more");
    if (moreBtn) moreBtn.style.display = selectMode ? "none" : "flex";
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

  // ── Dropdown anchored below a header button (shared by the panel "more"
  //    and select-mode menus) ─────────────────────────────────────────────
  function showMenuBelow(menu, btn, scrimId) {
    menu.classList.add("visible");
    const rect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - margin));
    menu.style.left = left + "px";
    menu.style.top = (rect.bottom + 4) + "px";
    document.getElementById(scrimId)?.classList.add("visible");
  }

  // ── Select-mode "⋮" dropdown (word-only — same pattern as the per-item
  //    and panel "more" dropdowns) ─────────────────────────────────────
  function openSelectModeMenu() {
    const menu = document.getElementById("select-mode-menu");
    const btn = document.getElementById("btn-select-more");
    if (menu && btn) showMenuBelow(menu, btn, "select-mode-scrim");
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

  // ── Long press to select ─────────────────────────────────────────────────
  const LONG_PRESS_MS = 450;
  const LONG_PRESS_MOVE_CANCEL_PX = 8;
  let suppressNextRowClick = false;

  function attachLongPressSelect(item, path) {
    let timer = null;
    let startX = 0, startY = 0;

    const onPreMove = (e) => {
      if (Math.abs(e.clientX - startX) > LONG_PRESS_MOVE_CANCEL_PX || Math.abs(e.clientY - startY) > LONG_PRESS_MOVE_CANCEL_PX) clearPending();
    };
    const clearPending = () => {
      clearTimeout(timer);
      item.removeEventListener("pointermove", onPreMove);
    };

    item.addEventListener("pointerdown", (e) => {
      suppressNextRowClick = false;
      if (selectMode) return;
      if (e.target.closest(".file-options-btn")) return;
      startX = e.clientX; startY = e.clientY;
      item.addEventListener("pointermove", onPreMove);
      item.addEventListener("pointerup", clearPending, { once: true });
      item.addEventListener("pointercancel", clearPending, { once: true });
      timer = setTimeout(() => {
        clearPending();
        suppressNextRowClick = true;
        if (navigator.vibrate) navigator.vibrate(10);
        enterSelectMode(path);
      }, LONG_PRESS_MS);
    });
  }

  // ── Tree rendering ───────────────────────────────────────────────────────
  function getFileTypeLabelInfo(name) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    let type = "txt";
    if (ext === "json" || ext === "js") type = ext;
    else if (["ogg", "wav", "fsb"].includes(ext)) type = "audio";
    else if (["png", "jpg", "jpeg", "tga"].includes(ext)) type = "image";
    return { className: "file-type-label-" + type, text: ext ? ext.toUpperCase() : "Unknown" };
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

    const inside = folder.path + "/";
    appendBadge(row,
      !isExpanded && Array.from(errorPaths).some((p) => p.startsWith(inside)),
      folder.changed || (!isExpanded && importedFiles.concat(importedFolders).some((e) => e.changed && e.path.startsWith(inside))),
      folder.saved ? "i-saved-folder" : "");
    const optionsBtn = document.createElement("button");
    optionsBtn.className = "file-options-btn";
    optionsBtn.title = "Folder options";
optionsBtn.innerHTML = "&#8942;";
    row.appendChild(optionsBtn);

    row.addEventListener("click", () => {
      if (suppressNextRowClick) { suppressNextRowClick = false; return; }
      if (selectMode) { toggleFileSelection(folder.path); return; }
      toggleFolderExpanded(folder.path);
    });

    optionsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openFileOptionsMenu(folder.path, "folder", optionsBtn);
    });

    attachLongPressSelect(row, folder.path);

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
      badge.innerHTML = 'Default<span class="icon after i-export"></span>';
      textBlock.appendChild(badge);
    }

    row.appendChild(textBlock);
    appendBadge(row, errorPaths.has(file.path), file.changed, file.saved ? "i-saved-file" : "");

    const optionsBtn = document.createElement("button");
    optionsBtn.className = "file-options-btn";
    optionsBtn.title = "File options";
    optionsBtn.innerHTML = "&#8942;";
    row.appendChild(optionsBtn);

    row.addEventListener("click", () => {
      if (suppressNextRowClick) { suppressNextRowClick = false; return; }
      if (selectMode) { toggleFileSelection(file.path); return; }
      switchToFile(file.path);
    });

    optionsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openFileOptionsMenu(file.path, "file", optionsBtn);
    });

    attachLongPressSelect(row, file.path);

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
    updateChangedBadge();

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
    const menu = document.getElementById("file-options-menu");
    const nameEl = document.getElementById("file-options-filename");
    const pasteItem = document.getElementById("fo-paste");
    const newFileItem = document.getElementById("fo-new-file");
    const newFolderItem = document.getElementById("fo-new-folder");
    const importFileItem = document.getElementById("fo-import-file");
    const importFolderItem = document.getElementById("fo-import-folder");
    const setDefaultItem = document.getElementById("fo-set-default");
    const sepNew = document.getElementById("fo-sep-new");
    const deleteItemEl = document.getElementById("fo-delete");
    const cutItemEl = document.getElementById("fo-cut");
    if (!menu || !anchorEl) return;

    const isFolder = type === "folder";
    const copyIcon = document.querySelector("#fo-copy .icon");
    if (copyIcon) copyIcon.className = "icon " + (isFolder ? "i-copy-folders" : "i-copy-files");

    fileOptionsTarget = { path, type };
    if (nameEl) nameEl.textContent = baseName(path);
    if (pasteItem) pasteItem.style.display = fileClipboard ? "block" : "none";
    if (newFileItem) newFileItem.style.display = isFolder ? "block" : "none";
    if (newFolderItem) newFolderItem.style.display = isFolder ? "block" : "none";
    if (importFileItem) importFileItem.style.display = isFolder ? "block" : "none";
    if (importFolderItem) importFolderItem.style.display = isFolder ? "block" : "none";
    if (setDefaultItem) setDefaultItem.style.display = (type === "file" && isManifestTypeAmbiguous(path)) ? "block" : "none";
    if (sepNew) sepNew.style.display = isFolder ? "block" : "none";

    // The project-root pseudo-folder is structurally load-bearing (every
    // create/import target points at it) — deleting or cutting it out
    // from under the project would leave nothing for those to target, so
    // both options are hidden specifically for this one folder.
    const isProtectedRoot = isFolder && path === projectRootPath;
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

  const nameInput = document.getElementById("project-name-input");
    nameInput?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const name = nameInput.value.trim();
      if (name && !name.includes("/") && projectRootPath && name !== projectRootPath) {
        const { folders, files } = getChildren(null);
        if (folders.concat(files).some((i) => i.name === name)) alertAlreadyExists(name);
        else performRenameFolder(projectRootPath, name);
      }
      nameInput.blur();
    });
    nameInput?.addEventListener("blur", updateProjectNameBar);

    const homeView = document.getElementById("home-view");
    document.getElementById("btn-home")?.addEventListener("click", () => {
      closeFilesPanel();
      document.activeElement?.blur?.();
      homeView?.classList.add("visible");
    });
  document.getElementById("btn-home-close")?.addEventListener("click", () => homeView?.classList.remove("visible"));

  // ── Files panel "more" dropdown ──────────────────────────────────────────
  function openPanelMoreMenu() {
    const menu = document.getElementById("panel-more-menu");
    const btn = document.getElementById("btn-panel-more");
    const pasteItem = document.getElementById("pm-paste");
    if (!menu || !btn) return;
    if (pasteItem) pasteItem.style.display = fileClipboard ? "block" : "none";
    showMenuBelow(menu, btn, "panel-more-scrim");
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

    activateFile(path, file.content);
    closeFilesPanel();
    clearSaved(path);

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
    showPreview(null);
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

    const files = Array.from(fileList || []);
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

      readImport(file).then((data) => {
        importedFiles = importedFiles.filter((f) => f.path !== filePath);
        const rec = { path: filePath, name: fileName, parentPath: builtPath, type: "file", order: nextOrder(builtPath), ...data };
        importedFiles.push(rec);
        window.editorStorage?.saveEntry(rec).catch((err) => console.warn("Could not persist imported file", err));
        renderFilesList();
        rebuildJsonSchemaRegistrations();
      }).catch((err) => console.warn("Could not read imported file", err));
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
  // menu — separate from the panel-wide "Import Folder" (which imports a
  // whole picked directory into the project root).
  function handleFileImport(fileList, targetParentPath) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const { folders: sibFolders, files: sibFiles } = getChildren(targetParentPath);
    const siblingNames = new Set(sibFolders.map((i) => i.name).concat(sibFiles.map((i) => i.name)));

    files.forEach((file) => {
      let name = file.name;
      if (siblingNames.has(name)) name = generateCopyName(siblingNames, name);
      siblingNames.add(name);
      const filePath = joinPath(targetParentPath, name);

      readImport(file).then((data) => {
        importedFiles = importedFiles.filter((f) => f.path !== filePath);
        const rec = { path: filePath, name, parentPath: targetParentPath, type: "file", order: nextOrder(targetParentPath), ...data };
        importedFiles.push(rec);
        window.editorStorage?.saveEntry(rec).catch((err) => console.warn("Could not persist imported file", err));
        renderFilesList();
        rebuildJsonSchemaRegistrations();
      }).catch((err) => console.warn("Could not read imported file", err));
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
      handleFolderImport(e.target.files, folderImportTarget !== null ? folderImportTarget : undefined);
      folderImportTarget = null;
      e.target.value = "";
    });

    document.getElementById("file-import-input")?.addEventListener("change", (e) => {
      if (fileImportTarget) handleFileImport(e.target.files, fileImportTarget);
      fileImportTarget = null;
      e.target.value = "";
    });

    document.getElementById("btn-test-export")?.addEventListener("click", openExportMenu);
    document.getElementById("export-menu-scrim")?.addEventListener("click", closeExportMenu);
    document.getElementById("ex-world")?.addEventListener("click", () => {
      closeExportMenu();
      exportTestWorld();
    });
    document.getElementById("ex-pack")?.addEventListener("click", () => {
      closeExportMenu();
      exportPack();
    });
    document.getElementById("pm-reset-count")?.addEventListener("click", () => {
      closePanelMoreMenu();
      resetExportCount();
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
      folderImportTarget = null;
      document.getElementById("folder-import-input")?.click();
    });
    document.getElementById("pm-import-file")?.addEventListener("click", () => {
      closePanelMoreMenu();
      fileImportTarget = projectRootPath;
      document.getElementById("file-import-input")?.click();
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
    document.getElementById("fo-import-folder")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (!target || target.type !== "folder") return;
      folderImportTarget = target.path;
      document.getElementById("folder-import-input")?.click();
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
    document.getElementById("fo-copy-dir")?.addEventListener("click", () => {
      const target = fileOptionsTarget; closeFileOptionsMenu();
      if (target) copyTextToClipboard(getCopyDirectoryText(target.path, target.type));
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
  // keyboard (same reason keyboard-toolbar.js tracks the viewport) — the
  // dialog itself lives entirely in this module, so this module owns
  // those listeners too.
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
    monacoInstance.editor.onDidChangeMarkers(syncErrorsFromMarkers);
    bindRenameDialogViewportTracking();
    restorePersistedFiles();
    loadExportCount();
  }

  return { init, getProjectFiles, getFileContext };
})();
