/*world-Archiver.js*/
/*
 * Main-thread side of .mcworld export AND plain-.zip downloads (single
 * folder, or multi-select from the Files panel). Both hand their gathered
 * file data off to world-Archiver-worker.js (so the zip work never blocks
 * the UI thread — that's what froze the page before this split existed),
 * and trigger the download once the worker sends the finished bytes back.
 * The .mcworld export path shows the typing-code loading overlay while it
 * waits — with its own Cancel button, since a large project's export can
 * take a while — plain zip downloads skip that overlay since they're
 * typically much smaller/faster and a full-screen takeover would feel
 * heavy for a quick single-file/folder download.
 *
 * Registers itself as window.worldArchiver so main.js can call into it
 * generically, the same pattern used by the per-language editor helpers.
 */

window.worldArchiver = (function () {
  let worker = null;
  let typingTimer = null;
  let overlayEl = null;

  // Tracks whichever worker instance is currently running an .mcworld
  // export specifically (separate from the plain `worker` reference the
  // rest of this module shares/reuses), so Cancel only ever terminates an
  // in-flight export and never touches an unrelated in-flight zip
  // download that might happen to be using the same worker.
  let activeExportWorker = null;

  function getWorker() {
    if (!worker) {
      worker = new Worker("archiver/world-Archiver-worker.js");
    }
    return worker;
  }

  // ── Typing-code loading overlay ─────────────────────────────────────────
  // Same dark aesthetic as the startup loading overlay, but a fully
  // separate element/timer — does not touch LOADING_OVERLAY_ID or its
  // hideLoadingOverlay timing in main.js.
  const CODE_LINES = [
    'const pack = manifest.resolve();',
    'if (pack.type === "data") {',
    '    behaviorPacks.add(pack);',
    '} else {',
    '    resourcePacks.add(pack);',
    '}',
    'archive.write(pack.files);',
    'zip.append(entries);',
    'world.export("test_world.mcworld");',
    ''
  ];
  const MAX_VISIBLE_LINES = 7;
  const CHAR_INTERVAL_MS = 16;
  const LINE_PAUSE_MS = 140;

  function buildOverlay() {
    if (overlayEl) return overlayEl;
    overlayEl = document.createElement("div");
    overlayEl.id = "archiver-loading-overlay";
    overlayEl.innerHTML =
      '<div id="archiver-loading-inner">' +
      '<pre id="archiver-typing-code"></pre>' +
      '<span id="archiver-loading-label">Building test_world.mcworld…</span>' +
      '<div id="archiver-cancel-row">' +
      '<button id="archiver-cancel-btn" type="button">Cancel</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlayEl);
    overlayEl.querySelector("#archiver-cancel-btn")?.addEventListener("click", cancelExport);
    return overlayEl;
  }

  function startTypingAnimation() {
    const codeEl = buildOverlay().querySelector("#archiver-typing-code");
    if (!codeEl) return;

    let lineIndex = 0;
    let charIndex = 0;
    let displayedLines = [];

    function tick() {
      const currentLine = CODE_LINES[lineIndex % CODE_LINES.length];
      charIndex++;
      const partial = currentLine.slice(0, charIndex);
      codeEl.textContent = displayedLines.concat([partial + "▌"]).join("\n");

      if (charIndex >= currentLine.length) {
        displayedLines.push(currentLine);
        if (displayedLines.length > MAX_VISIBLE_LINES) displayedLines.shift();
        lineIndex++;
        charIndex = 0;
        typingTimer = setTimeout(tick, LINE_PAUSE_MS);
      } else {
        typingTimer = setTimeout(tick, CHAR_INTERVAL_MS);
      }
    }

    tick();
  }

  function stopTypingAnimation() {
    clearTimeout(typingTimer);
    typingTimer = null;
  }

  function showLoading() {
    buildOverlay().classList.add("visible");
    startTypingAnimation();
  }

  function hideLoading() {
    stopTypingAnimation();
    overlayEl?.classList.remove("visible");
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // Terminates whichever worker is currently mid-export — a Worker has no
  // graceful "stop what you're doing" signal, so terminate() (which kills
  // it outright, discarding any in-progress work) is the only real way to
  // actually abort a build already underway, rather than just hiding the
  // overlay while the zip/NBT work kept running unseen in the background.
  // The shared `worker` reference is cleared too so the next export/zip
  // action spins up a fresh instance instead of trying to reuse a
  // terminated one.
  function cancelExport() {
    if (!activeExportWorker) { hideLoading(); return; }
    try { activeExportWorker.terminate(); } catch (err) {}
    activeExportWorker = null;
    worker = null;
    hideLoading();
  }

  // packs: [{ packType: "behavior"|"resource", folderName, uuid, version, files: [{relPath, content}] }]
  // dbFiles: [{relPath, content}] or [{relPath, bytes}] — gathered by
  //   files-panel.js directly from the fixed "test_world/db" path on disk
  //   (fetch() + arrayBuffer(), since those are real binary LevelDB
  //   files); passed straight through to the worker untouched — bytes
  //   (a Uint8Array) survive structured-clone through postMessage same as
  //   any other transferable-adjacent value, no re-encoding needed here.
  function exportWorld(packs, levelName, dbFiles) {
    let activeWorker;
    try {
      activeWorker = getWorker();
    } catch (err) {
      console.warn("Could not start the archiver worker", err);
      return;
    }

    activeExportWorker = activeWorker;
    showLoading();

    const onMessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "done") {
        cleanup();
        hideLoading();
        try {
          triggerDownload(new Blob([msg.bytes], { type: "application/octet-stream" }), "test_world.mcworld");
        } catch (err) {
          console.warn("Could not finalize the .mcworld download", err);
        }
      } else if (msg.type === "error") {
        cleanup();
        hideLoading();
        console.warn("Archiver worker reported an error", msg.message);
      }
    };

    const onError = (err) => {
      cleanup();
      hideLoading();
      console.warn("Archiver worker crashed", err);
    };

    function cleanup() {
      activeWorker.removeEventListener("message", onMessage);
      activeWorker.removeEventListener("error", onError);
      if (activeExportWorker === activeWorker) activeExportWorker = null;
    }

    activeWorker.addEventListener("message", onMessage);
    activeWorker.addEventListener("error", onError);
    activeWorker.postMessage({ type: "export", packs, levelName: levelName || "test_world", dbFiles: dbFiles || [] });
  }

  // entries: [{ name: "relative/path.ext", content: "file text", isDir?: false }]
  //   (directory placeholder entries use { name: "some/dir", isDir: true }
  //   and no content). filename: what the downloaded .zip should be named.
  // Used for: per-file download bundling (single file skips this path
  // entirely, see downloadSingleFile in files-panel.js), per-folder
  // download, and multi-select download from the Files panel.
  function downloadZip(entries, filename) {
    let activeWorker;
    try {
      activeWorker = getWorker();
    } catch (err) {
      console.warn("Could not start the archiver worker", err);
      return;
    }

    const onMessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "zip-done") {
        cleanup();
        try {
          triggerDownload(new Blob([msg.bytes], { type: "application/zip" }), filename || "download.zip");
        } catch (err) {
          console.warn("Could not finalize the .zip download", err);
        }
      } else if (msg.type === "zip-error") {
        cleanup();
        console.warn("Archiver worker reported a zip error", msg.message);
      }
    };

    const onError = (err) => {
      cleanup();
      console.warn("Archiver worker crashed", err);
    };

    function cleanup() {
      activeWorker.removeEventListener("message", onMessage);
      activeWorker.removeEventListener("error", onError);
    }

    activeWorker.addEventListener("message", onMessage);
    activeWorker.addEventListener("error", onError);
    activeWorker.postMessage({ type: "zip", entries });
  }

  return { exportWorld, downloadZip };
})();
