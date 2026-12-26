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
 * Registers itself as window.worldArchiver so other modules can call into
 * it generically, the same pattern used by the per-language editor helpers.
 */

window.worldArchiver = (function () {
  let worker = null;
  let overlayEl = null;

  // Tracks whichever worker instance is currently running an .mcworld
  // export specifically (separate from the plain `worker` reference the
  // rest of this module shares/reuses), so Cancel only ever terminates an
  // in-flight export and never touches an unrelated in-flight zip
  // download that might happen to be using the same worker.
  let activeExportWorker = null;

  function getWorker() {
    if (!worker) {
       worker = new Worker("assets/world-archiver/world-Archiver-worker.js");
    }
    return worker;
  }

  // ── Export loading overlay ──────────────────────────────────────────────
  function buildOverlay() {
    if (overlayEl) return overlayEl;
    overlayEl = document.createElement("div");
    overlayEl.id = "archiver-loading-overlay";
    overlayEl.innerHTML =
      '<div id="archiver-loading-inner">' +
      '<span id="archiver-percent">0%</span>' +
      '<div id="archiver-progress"><div id="archiver-progress-fill"></div></div>' +
      '<span id="archiver-loading-label"></span>' +
      '<div id="archiver-cancel-row">' +
      '<button id="archiver-cancel-btn" type="button">Cancel</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlayEl);
    overlayEl.querySelector("#archiver-cancel-btn")?.addEventListener("click", cancelExport);
    return overlayEl;
  }

  function setProgress(percent) {
    const el = buildOverlay();
    el.querySelector("#archiver-percent").textContent = percent + "%";
    el.querySelector("#archiver-progress-fill").style.width = percent + "%";
  }

  function showLoading(filename) {
    buildOverlay().querySelector("#archiver-loading-label").textContent = "Building " + filename + "…";
    setProgress(0);
    overlayEl.classList.add("visible");
  }

  function hideLoading() {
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

  // Posts one job to the worker and waits for its reply.
  //   doneType / errorType: the worker's reply message types
  //   handlers: { onDone(bytes), onFail(message), onFinish() } — onFinish
  //   runs first on either outcome, after the listeners are detached.
  function runWorkerJob(activeWorker, message, doneType, errorType, handlers) {
    function cleanup() {
      activeWorker.removeEventListener("message", onMessage);
      activeWorker.removeEventListener("error", onError);
      handlers.onFinish?.();
    }

    function onMessage(e) {
      const msg = e.data || {};
      if (msg.type === "progress") { handlers.onProgress?.(msg.percent); return; }
      if (msg.type === doneType) {
        cleanup();
        handlers.onDone(msg.bytes);
      } else if (msg.type === errorType) {
        cleanup();
        handlers.onFail(msg.message);
      }
    }

    function onError(err) {
      cleanup();
      handlers.onFail(err);
    }

    activeWorker.addEventListener("message", onMessage);
    activeWorker.addEventListener("error", onError);
    activeWorker.postMessage(message);
  }

  // packs: [{ packType: "behavior"|"resource", folderName, uuid, version, files: [{relPath, content}] }]
  // dbFiles: [{relPath, bytes}] or [{relPath, content}] — gathered by
  //   files-panel.js directly from the fixed "test_world/db" path on disk
  //   (fetch() + arrayBuffer(), since those are real binary LevelDB
  //   files); passed straight through to the worker untouched — bytes
  //   (a Uint8Array) survive structured-clone through postMessage same as
  //   any other value, no re-encoding needed here.
  function runExport(message, filename, onSaved) {
    let activeWorker;
    try {
      activeWorker = getWorker();
    } catch (err) {
      console.warn("Could not start the archiver worker", err);
      return;
    }

    activeExportWorker = activeWorker;
    showLoading(filename);

    runWorkerJob(activeWorker, message, "done", "error", {
      onProgress: setProgress,
      onFinish: () => {
        if (activeExportWorker === activeWorker) activeExportWorker = null;
        hideLoading();
      },
      onDone: (bytes) => {
        try {
          triggerDownload(new Blob([bytes], { type: "application/octet-stream" }), filename);
          onSaved?.();
        } catch (err) {
          console.warn("Could not finalize the download", err);
        }
      },
      onFail: (reason) => console.warn("Archiver export failed", reason)
    });
  }

  function exportWorld(packs, levelName, dbFiles, levelDat, onSaved) {
    runExport({ type: "export", packs, levelName, dbFiles, levelDat }, "test_world.mcworld", onSaved);
  }

  function exportPack(packs, filename, onSaved) {
    runExport({ type: "pack", packs }, filename, onSaved);
  }

  // entries: [{ name: "relative/path.ext", content: "file text", isDir?: false }]
  //   (directory placeholder entries use { name: "some/dir", isDir: true }
  //   and no content). filename: what the downloaded .zip should be named.
  // Used for per-folder download and multi-select download from the Files
  // panel (a single file skips this path entirely, see downloadSingleFile
  // in files-panel.js).
  function downloadZip(entries, filename) {
    let activeWorker;
    try {
      activeWorker = getWorker();
    } catch (err) {
      console.warn("Could not start the archiver worker", err);
      return;
    }

    runWorkerJob(
      activeWorker,
      { type: "zip", entries },
      "zip-done",
      "zip-error",
      {
        onDone: (bytes) => {
          try {
            triggerDownload(new Blob([bytes], { type: "application/zip" }), filename || "download.zip");
          } catch (err) {
            console.warn("Could not finalize the .zip download", err);
          }
        },
        onFail: (reason) => console.warn("Archiver zip failed", reason)
      }
    );
  }

  return { exportWorld, exportPack, downloadZip };
})();