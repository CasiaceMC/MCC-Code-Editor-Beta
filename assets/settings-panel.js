/*settings-panel.js*/
/*
 * Settings panel: Minecraft API versions (@minecraft/server, server-ui),
 * Blockception schemas, and a quiet Monaco update notice. Checks run only
 * when online, nothing installs without pressing Update.
 *
 * Other modules react to installs via the "mcc-packages-changed" event
 * (detail: { id }) and can report patch results with
 * window.settingsPanel.setPatchStatus(id, ok, message).
 */

window.settingsPanel = (function () {
  const MONACO_CURRENT = "0.55.1";
  const MONACO_RELEASES_URL = "https://github.com/microsoft/monaco-editor/releases";

  const NPM_PACKAGES = {
    "server":    { npm: "@minecraft/server",    file: "index.d.ts" },
    "server-ui": { npm: "@minecraft/server-ui", file: "index.d.ts" }
  };

  // Schema source. Confirm the repo/branch match your schema layout.
  const SCHEMA_REPO = "Blockception/Minecraft-bedrock-json-schemas";
  const SCHEMA_BRANCH = "main";

  // Bump when SCHEMA_FILE_MAP changes so existing installs get flagged
  // for a reinstall.
  const SCHEMA_MAP_VERSION = 2;

  const IDS = ["server", "server-ui", "schemas"];

  const state = {
    installed: {},   // id -> { current, previous } record or null
    remote: {},      // id -> { version, date, url } or null
    patch: {},       // id -> message or null
    busy: {},
    failures: []
  };

  function $(id) { return document.getElementById(id); }

  function isOnline() { return navigator.onLine !== false; }

  function fetchJson(url) {
    return fetch(url, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
      return r.json();
    });
  }

  function fetchText(url) {
    return fetch(url, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
      return r.text();
    });
  }

  function parseVersion(v) {
    return String(v || "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  }

  function isNewerVersion(remote, local) {
    const a = parseVersion(remote);
    const b = parseVersion(local);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  function formatDate(iso) {
    try {
      return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    } catch (e) {
      return iso || "";
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  function installedLabel(id, current) {
    if (!current) return null;
    if (id === "schemas") return "As of " + formatDate(current.date);
    return current.version;
  }

  function isNewAvailable(id) {
    const current = state.installed[id] && state.installed[id].current;
    const remote = state.remote[id];
    if (!current || !remote) return false;
    if (id === "schemas") return !!remote.sha && remote.sha !== current.sha;
    return isNewerVersion(remote.version, current.version);
  }

  function renderRow(id) {
    const record = state.installed[id];
    const current = record && record.current;
    const remote = state.remote[id];
    const online = isOnline();

    const verEl = $("ver-" + id);
    const newEl = $("new-" + id);
    const linkEl = $("link-" + id);
    const noteEl = $("note-" + id);
    const updateBtn = $("btn-update-" + id);
    const revertBtn = $("btn-revert-" + id);
    if (!verEl) return;

    if (current) {
      verEl.textContent = installedLabel(id, current);
      verEl.classList.remove("no-install");
    } else {
      verEl.textContent = "No Install API";
      verEl.classList.add("no-install");
    }

    newEl.classList.toggle("visible", isNewAvailable(id));

    if (remote && remote.url && online) {
      linkEl.href = remote.url;
      linkEl.classList.add("visible");
    } else {
      linkEl.classList.remove("visible");
    }

    const missingFiles = current && current.missing;
    if (state.patch[id]) {
      noteEl.textContent = "Patch not applied: " + state.patch[id];
      noteEl.classList.add("visible");
    } else if (missingFiles && missingFiles.length) {
      noteEl.textContent = missingFiles.length + " schema file(s) not found: " + missingFiles.join(", ");
      noteEl.classList.add("visible");
    } else {
      noteEl.textContent = "";
      noteEl.classList.remove("visible");
    }

    const busy = !!state.busy[id];
    updateBtn.textContent = busy ? "Updating..." : (current ? "Update" : "Install");

    const needsReinstall = id === "schemas" && !!current && current.mapVersion !== SCHEMA_MAP_VERSION;
    const canUpdate = online && !busy && !!remote && (!current || isNewAvailable(id) || needsReinstall);
    updateBtn.disabled = !canUpdate;

    const canRevert = !busy && !!(record && record.previous);
    revertBtn.style.display = canRevert ? "flex" : "none";
  }

  function renderAll() {
    IDS.forEach(renderRow);
    updateDot();
    renderWarning();
  }

  function updateDot() {
    const missing = IDS.some((id) => !(state.installed[id] && state.installed[id].current));
    $("settings-dot")?.classList.toggle("visible", missing);
  }

  function renderWarning() {
    const el = $("settings-warning");
    if (!el) return;
    if (isOnline() && state.failures.length > 0) {
      el.textContent = "Just in case: could not read " + state.failures.join(", ") +
        ". The source may be unreachable or its format changed.";
      el.classList.add("visible");
    } else {
      el.textContent = "";
      el.classList.remove("visible");
    }
  }

  // ── Installed state ──────────────────────────────────────────────────────
  function loadInstalled() {
    if (!window.editorStorage) return Promise.resolve();
    return Promise.all(IDS.map((id) =>
      window.editorStorage.getPackage(id)
        .then((rec) => { state.installed[id] = rec; })
        .catch(() => { state.installed[id] = null; })
    ));
  }

  // ── Remote checks (online only, quiet) ───────────────────────────────────
  function checkNpm(id) {
    const def = NPM_PACKAGES[id];
    return fetchJson("https://data.jsdelivr.com/v1/package/npm/" + def.npm).then((info) => {
      const version = info && info.tags && info.tags.latest;
      if (!version) throw new Error("No latest tag for " + def.npm);
      state.remote[id] = {
        version: version,
        url: "https://www.npmjs.com/package/" + def.npm + "/v/" + version
      };
    });
  }

  function checkSchemas() {
    return fetchJson("https://api.github.com/repos/" + SCHEMA_REPO + "/commits/" + SCHEMA_BRANCH).then((info) => {
      const sha = info && info.sha;
      const date = info && info.commit && info.commit.committer && info.commit.committer.date;
      if (!sha || !date) throw new Error("Unexpected GitHub response");
      state.remote.schemas = {
        sha: sha,
        date: date,
        url: "https://github.com/" + SCHEMA_REPO
      };
    });
  }

  function checkMonaco() {
    const box = $("settings-monaco-notice");
    if (!box) return Promise.resolve();
    return fetchJson("https://data.jsdelivr.com/v1/package/npm/monaco-editor").then((info) => {
      const latest = info && info.tags && info.tags.latest;
      if (latest && isNewerVersion(latest, MONACO_CURRENT)) {
        $("monaco-notice-text").textContent = "Monaco " + latest + " is available (you have " + MONACO_CURRENT + ")";
        $("monaco-notice-link").href = MONACO_RELEASES_URL;
        box.classList.add("visible");
      } else {
        box.classList.remove("visible");
      }
    }).catch(() => box.classList.remove("visible"));
  }

  function checkAll() {
    if (!isOnline()) {
      $("settings-monaco-notice")?.classList.remove("visible");
      state.failures = [];
      renderAll();
      return Promise.resolve();
    }

    state.failures = [];
    const checks = [
      checkNpm("server").catch(() => state.failures.push("@minecraft/server")),
      checkNpm("server-ui").catch(() => state.failures.push("@minecraft/server-ui")),
      checkSchemas().catch(() => state.failures.push("Blockception schemas")),
      checkMonaco()
    ];
    return Promise.all(checks).then(renderAll);
  }

  // ── Install / revert ─────────────────────────────────────────────────────
  function notifyChanged(id) {
    document.dispatchEvent(new CustomEvent("mcc-packages-changed", { detail: { id: id } }));
  }

  function installNpm(id) {
    const def = NPM_PACKAGES[id];
    const remote = state.remote[id];
    const url = "https://cdn.jsdelivr.net/npm/" + def.npm + "@" + remote.version + "/" + def.file;
    return fetchText(url).then((text) => {
      if (!text || text.length < 100) throw new Error("Downloaded file looks empty");
      return window.editorStorage.installPackage(id, {
        version: remote.version,
        text: text,
        installedAt: Date.now()
      });
    });
  }

  // Repo path -> the name files-panel.js looks up.
  const SCHEMA_FILE_MAP = {
    "behavior/animation_controllers/animation_controller.json": "behavior/animation_controller.json",
    "behavior/animations/animations.json": "behavior/animations.json",
    "behavior/blocks/blocks.json": "behavior/blocks.json",
    "behavior/item_catalog/crafting_item_catalog.json": "behavior/crafting_item_catalog.json",
    "behavior/entities/entities.json": "behavior/entities.json",
    "behavior/items/items.json": "behavior/items.json",
    "behavior/loot_tables/loot_tables.json": "behavior/loot_tables.json",
    "behavior/recipes/recipes.json": "behavior/recipes.json",
    "behavior/spawn_rules/spawn_rules.json": "behavior/spawn_rules.json",
    "behavior/trading/trading.json": "behavior/trading.json",
    "resource/animations/animations.json": "resources/actor_animation.json",
    "resource/animation_controllers/animation_controller.json": "resources/animation_controller.json",
    "resource/attachables/attachables.json": "resources/attachables.json",
    "resource/biomes/biomes.json": "resources/biomes.json",
    "resource/biomes_client.json": "resources/biomes_client.json",
    "resource/blocks.json": "resources/blocks.json",
    "resource/entity/entity.json": "resources/entity.json",
    "resource/textures/flipbook_textures.json": "resources/flipbook_textures.json",
    "resource/fog/fog.json": "resources/fog.json",
    "resource/textures/item_texture.json": "resources/item_texture.json",
    "resource/items/items.json": "resources/items.json",
    "resource/materials/materials.json": "resources/materials.json",
    "resource/models/entity/model_entity.json": "resources/model_entity.json",
    "resource/sounds/music_definitions.json": "resources/music_definitions.json",
    "resource/particles/particles.json": "resources/particles.json",
    "resource/render_controllers/render_controllers.json": "resources/render_controllers.json",
    "resource/sounds/sound_definitions.json": "resources/sound_definitions.json",
    "resource/textures/terrain_texture.json": "resources/terrain_texture.json",
    "resource/textures/texture_list.json": "resources/textures_list.json",
    "resource/textures/texture_set.json": "resources/texture_set.json",
    "general/manifest.json": "manifest.json",
    "general/world_x_packs.json": "world_x_packs.json",
    "language/languages.json": "languages.json"
  };

  function installSchemas() {
    const remote = state.remote.schemas;
    const base = "https://cdn.jsdelivr.net/gh/" + SCHEMA_REPO + "@" + remote.sha;
    const listUrl = "https://data.jsdelivr.com/v1/packages/gh/" + SCHEMA_REPO + "@" + remote.sha + "?structure=flat";
    const files = {};
    const missing = [];

    function baseOf(p) { return p.slice(p.lastIndexOf("/") + 1); }

    return fetchJson(listUrl).catch(() => ({ files: [] })).then((listing) => {
      const names = ((listing && listing.files) || []).map((f) => f.name);
      const nameSet = new Set(names);
      const haveListing = names.length > 0;

      const jobs = Object.keys(SCHEMA_FILE_MAP).map((repoPath) => {
        const localName = SCHEMA_FILE_MAP[repoPath];
        let found = (!haveListing || nameSet.has("/" + repoPath)) ? "/" + repoPath : null;

        if (!found) {
          const top = "/" + repoPath.split("/")[0] + "/";
          const wanted = [baseOf(repoPath), baseOf(localName)];
          const candidates = names
            .filter((n) => n.startsWith(top) && wanted.indexOf(baseOf(n)) !== -1)
            .sort((a, b) => a.length - b.length);
          found = candidates[0] || null;
        }

        if (!found) {
          missing.push(localName);
          return Promise.resolve();
        }

        return fetchText(base + found)
          .then((text) => { files[localName] = text; })
          .catch(() => { missing.push(localName); });
      });

      return Promise.all(jobs).then(() => {
        if (Object.keys(files).length < 15) throw new Error("Too few schema files downloaded");
        return window.editorStorage.installPackage("schemas", {
          sha: remote.sha,
          date: remote.date,
          files: files,
          missing: missing,
          mapVersion: SCHEMA_MAP_VERSION,
          installedAt: Date.now()
        });
      });
    });
  }

  function runInstall(id) {
    if (state.busy[id] || !isOnline() || !state.remote[id]) return;
    state.busy[id] = true;
    renderRow(id);

    const job = id === "schemas" ? installSchemas() : installNpm(id);
    job.then((record) => {
      state.installed[id] = record;
      state.patch[id] = null;
      notifyChanged(id);
    }).catch((err) => {
      console.warn("Install failed", id, err);
      if (state.failures.indexOf(id) === -1) {
        state.failures.push(id === "schemas" ? "Blockception schemas" : NPM_PACKAGES[id].npm);
      }
    }).then(() => {
      state.busy[id] = false;
      renderAll();
    });
  }

  function runRevert(id) {
    if (state.busy[id]) return;
    state.busy[id] = true;
    renderRow(id);
    window.editorStorage.revertPackage(id).then((record) => {
      if (record) {
        state.installed[id] = record;
        state.patch[id] = null;
        notifyChanged(id);
      }
    }).catch((err) => console.warn("Revert failed", id, err))
      .then(() => {
        state.busy[id] = false;
        renderAll();
      });
  }

  // ── Open / close ─────────────────────────────────────────────────────────
  function openPanel() {
    $("settings-panel")?.classList.add("visible");
    loadInstalled().then(() => {
      renderAll();
      checkAll();
    });
  }

  function closePanel() {
    $("settings-panel")?.classList.remove("visible");
  }

  function setPatchStatus(id, ok, message) {
    state.patch[id] = ok ? null : (message || "text did not match");
    renderRow(id);
  }

  function getInstalledCurrent(id) {
    const rec = state.installed[id];
    return rec && rec.current ? rec.current : null;
  }

  // ── Bind ─────────────────────────────────────────────────────────────────
  function bind() {
    $("btn-settings")?.addEventListener("click", openPanel);
    $("btn-settings-close")?.addEventListener("click", closePanel);

    IDS.forEach((id) => {
      $("btn-update-" + id)?.addEventListener("click", () => runInstall(id));
      $("btn-revert-" + id)?.addEventListener("click", () => runRevert(id));
    });

    window.addEventListener("online", () => { if (isOnline()) checkAll(); });
    window.addEventListener("offline", renderAll);
  }

  function init() {
    bind();
    loadInstalled().then(() => {
      renderAll();
      checkAll();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  return { setPatchStatus, getInstalledCurrent, openPanel, closePanel };
})();
