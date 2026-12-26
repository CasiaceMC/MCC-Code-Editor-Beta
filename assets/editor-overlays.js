/*
 * Owns the floating overlays anchored to positions inside the Monaco
 * editor surface: the error bubble (tap the "!" indicator, or auto-shows
 * when it's already open and markers change), the Find/Replace panel with
 * its own floating "matches" bubble, the on-demand Diagnose panel, and the
 * "//>" highlight-comment decorations. Both bubbles share the same
 * anchor-to-a-line-position + flip-above/below-if-it-would-clip logic, so
 * they live together in one module rather than being split further.
 *
 * Exposed as window.editorOverlays with init(monacoInstance, editorInstance)
 * plus hooks main.js's createEditor() calls directly on the relevant
 * Monaco events: onMarkersChanged() and onScrollChange().
 */

window.editorOverlays = (function () {
  const TOOLBAR_H = 64; // fixed toolbar (36px) + current-file bar (28px)

  let monacoInstance = null;
  let editorInstance = null;

  // ── Shared bubble helpers (error bubble + find bubble) ─────────────────────
  function getErrorPixelPos(error) {
    if (!editorInstance || !monacoInstance) return { x: 60, y: 100 };

    const position = {
      lineNumber: error.startLineNumber,
      column: Math.max(1, error.startColumn)
    };

    const visible = editorInstance.getScrolledVisiblePosition(position);
    if (!visible) return { x: 60, y: 100 };

    return { x: visible.left, y: TOOLBAR_H + visible.top };
  }

  // Places a bubble next to an anchor point — above it if there's room
  // below `topBoundary`, otherwise below it if it fits above the keyboard,
  // otherwise pinned as high as it can go — and points its arrow back at
  // the anchor. Used by both the error bubble and the find bubble.
  //   opts: { fallbackW, fallbackH, topBoundary, rightEdge, arrowColor }
  function placeBubble(bubble, arrow, anchor, opts) {
    const rect = bubble.getBoundingClientRect();
    const bW = rect.width  || opts.fallbackW;
    const bH = rect.height || opts.fallbackH;
    const arrowH = 10;
    const margin = 8;

    const vv = window.visualViewport;
    const keyboardTop = vv ? vv.height : window.innerHeight;
    const safeBottom = keyboardTop - margin;

    const panelLeft = Math.max(margin, Math.min(anchor.x - bW / 2, opts.rightEdge - bW - margin));

    const aboveTop = anchor.y - bH - arrowH - 4;
    const belowTop = anchor.y + 20 + arrowH;

    let panelTop;
    let arrowPointsDown;

    if (aboveTop >= opts.topBoundary + margin) {
      panelTop = aboveTop;
      arrowPointsDown = true;
    } else if (belowTop + bH <= safeBottom) {
      panelTop = belowTop;
      arrowPointsDown = false;
    } else {
      panelTop = Math.max(opts.topBoundary + margin, safeBottom - bH);
      arrowPointsDown = true;
    }

    bubble.style.left  = panelLeft + "px";
    bubble.style.top   = panelTop + "px";
    bubble.style.right = "auto";

    if (!arrow) return;

    const arrowLeft = Math.max(12, Math.min(anchor.x - panelLeft, bW - 12));
    arrow.style.bottom = "auto";
    arrow.style.left = arrowLeft + "px";
    if (arrowPointsDown) {
      arrow.style.top = bH + "px";
      arrow.style.borderTop = "10px solid " + opts.arrowColor;
      arrow.style.borderBottom = "none";
    } else {
      arrow.style.top = "-10px";
      arrow.style.borderBottom = "10px solid " + opts.arrowColor;
      arrow.style.borderTop = "none";
    }
  }

  // ── Error bubble state ──────────────────────────────────────────────────
  let currentErrors = [];
  let currentErrorIndex = 0;
  let bubbleVisible = false;

  function updateErrorIndicator() {
    const indicator = document.getElementById("error-indicator");
    if (!indicator) return;
    if (currentErrors.length > 0) {
      indicator.classList.add("has-errors");
      indicator.title = `${currentErrors.length} error${currentErrors.length > 1 ? "s" : ""}`;
    } else {
      indicator.classList.remove("has-errors");
      indicator.title = "No errors";
      hideBubble();
    }
  }

  // Every marker Monaco's own JS/TS + JSON language services produce is
  // shown, filtered only by severity (Hint and Info are suggestions/style
  // notes, not actual problems, so they're left out of the error
  // count/bubble). Live checking for JS is syntax-only — see
  // jsCode-Helper.js's configureDiagnostics(); the Diagnose button runs
  // the full semantic check on demand.
  function onMarkersChanged() {
    if (!monacoInstance || !editorInstance) return;
    const model = editorInstance.getModel();
    if (!model) return;

    const allMarkers = monacoInstance.editor.getModelMarkers({ resource: model.uri });

    currentErrors = allMarkers.filter((marker) => (
      marker.severity !== monacoInstance.MarkerSeverity.Hint &&
      marker.severity !== monacoInstance.MarkerSeverity.Info
    ));

    currentErrorIndex = 0;
    updateErrorIndicator();
    window.keyboardToolbar?.updateUndoRedo();

    if (bubbleVisible) {
      if (currentErrors.length > 0) showBubble();
      else hideBubble();
    }
  }

  function showBubble() {
    if (currentErrors.length === 0) return;
    bubbleVisible = true;

    const error = currentErrors[currentErrorIndex];

    editorInstance.revealLineInCenter(error.startLineNumber);
    editorInstance.setPosition({ lineNumber: error.startLineNumber, column: error.startColumn });
    editorInstance.focus();

    repositionBubble();
  }

  function repositionBubble() {
    if (currentErrors.length === 0) return;

    const error     = currentErrors[currentErrorIndex];
    const bubble    = document.getElementById("error-bubble");
    const arrow     = document.getElementById("error-bubble-arrow");
    const msgEl     = document.getElementById("error-bubble-message");
    const locEl     = document.getElementById("error-bubble-location");
    const navEl     = document.getElementById("error-bubble-nav");
    const counterEl = document.getElementById("error-bubble-counter");

    if (!bubble) return;

    msgEl.textContent = error.message;
    locEl.textContent = `Line ${error.startLineNumber}, Col ${error.startColumn}`;

    if (currentErrors.length > 1) {
      navEl.style.display = "flex";
      counterEl.textContent = `${currentErrorIndex + 1} / ${currentErrors.length}`;
    } else {
      navEl.style.display = "none";
    }

    bubble.style.opacity = "0";
    bubble.classList.add("visible");

    requestAnimationFrame(() => {
      placeBubble(bubble, arrow, getErrorPixelPos(error), {
        fallbackW: 220,
        fallbackH: 80,
        topBoundary: TOOLBAR_H,
        rightEdge: window.innerWidth,
        arrowColor: "#FF4444"
      });
      bubble.style.opacity = "1";
    });
  }

  function hideBubble() {
    bubbleVisible = false;
    const bubble = document.getElementById("error-bubble");
    if (bubble) bubble.classList.remove("visible");
  }

  function toggleBubble() {
    if (bubbleVisible) {
      hideBubble();
    } else if (currentErrors.length > 0) {
      currentErrorIndex = 0;
      showBubble();
    }
  }

  function bindErrorBubble() {
    document.getElementById("error-indicator")?.addEventListener("click", toggleBubble);
    document.getElementById("error-bubble-close")?.addEventListener("click", hideBubble);

    document.getElementById("error-nav-prev")?.addEventListener("click", () => {
      if (currentErrors.length === 0) return;
      currentErrorIndex = (currentErrorIndex - 1 + currentErrors.length) % currentErrors.length;
      showBubble();
    });

    document.getElementById("error-nav-next")?.addEventListener("click", () => {
      if (currentErrors.length === 0) return;
      currentErrorIndex = (currentErrorIndex + 1) % currentErrors.length;
      showBubble();
    });

    document.addEventListener("click", (e) => {
      const bubble = document.getElementById("error-bubble");
      const indicatorEl = document.getElementById("error-indicator");
      if (!bubble || !indicatorEl) return;
      if (!bubble.contains(e.target) && !indicatorEl.contains(e.target)) {
        hideBubble();
      }
    });
  }

  // ── Find / Replace ─────────────────────────────────────────────────────
  let findMatches = [];
  let findCurrentIndex = 0;
  let findBubbleVisible = false;

  function isFindFieldFocused() {
    const active = document.activeElement;
    return !!active && (active.id === "find-input" || active.id === "replace-input");
  }

  function hideFindBubble() {
    findBubbleVisible = false;
    const bubble = document.getElementById("find-bubble");
    if (bubble) bubble.classList.remove("visible");
  }

  function positionFindBubble(matchPos, skipFade) {
    const bubble = document.getElementById("find-bubble");
    const arrow  = document.getElementById("find-bubble-arrow");
    if (!bubble) return;

    if (!matchPos) {
      hideFindBubble();
      return;
    }

    findBubbleVisible = true;

    if (!skipFade) bubble.style.opacity = "0";
    bubble.classList.add("visible");

    const applyPosition = () => {
      const vv = window.visualViewport;
      const visibleWidth = vv ? vv.width : window.innerWidth;
      const visibleLeft  = vv ? vv.offsetLeft : 0;

      const dropdown = document.getElementById("find-dropdown");
      const dropdownVisible = dropdown && dropdown.classList.contains("visible");

      placeBubble(bubble, arrow, matchPos, {
        fallbackW: 200,
        fallbackH: 60,
        topBoundary: dropdownVisible ? dropdown.getBoundingClientRect().bottom : TOOLBAR_H,
        rightEdge: visibleLeft + visibleWidth,
        arrowColor: "#9D80FF"
      });

      if (!skipFade) bubble.style.opacity = "1";
    };

    if (skipFade) applyPosition();
    else requestAnimationFrame(applyPosition);
  }

  function getMatchPixelPos(match) {
    return getErrorPixelPos({
      startLineNumber: match.range.startLineNumber,
      startColumn: match.range.startColumn
    });
  }

  function repositionFindBubbleForScroll() {
    if (!findBubbleVisible || findMatches.length === 0) return;
    positionFindBubble(getMatchPixelPos(findMatches[findCurrentIndex]), true);
  }

  function revealFindMatch() {
    if (!editorInstance || findMatches.length === 0) return;
    const match = findMatches[findCurrentIndex];

    editorInstance.revealLineInCenter(match.range.startLineNumber);
    editorInstance.setSelection(match.range);

    const counterEl = document.getElementById("find-bubble-counter");
    if (counterEl) counterEl.textContent = `${findCurrentIndex + 1}/${findMatches.length}`;

    const showNav = findMatches.length > 1;
    const prevBtn = document.getElementById("find-nav-prev");
    const nextBtn = document.getElementById("find-nav-next");
    if (prevBtn) prevBtn.style.display = showNav ? "flex" : "none";
    if (nextBtn) nextBtn.style.display = showNav ? "flex" : "none";

    requestAnimationFrame(() => {
      positionFindBubble(getMatchPixelPos(match));
    });
  }

  function updateFindMatches(preserveIndex) {
    const findInput = document.getElementById("find-input");
    const model = editorInstance?.getModel();
    if (!model || !findInput) return;

    const query = findInput.value;
    if (!query) {
      findMatches = [];
      hideFindBubble();
      return;
    }

    findMatches = model.findMatches(query, false, false, false, null, false, 1000) || [];

    if (findMatches.length === 0) {
      hideFindBubble();
      return;
    }

    if (!preserveIndex || findCurrentIndex >= findMatches.length) {
      findCurrentIndex = 0;
    }

    revealFindMatch();
  }

  function performReplace() {
    if (!editorInstance || findMatches.length === 0) return;
    const replaceInput = document.getElementById("replace-input");
    const replaceText  = replaceInput ? replaceInput.value : "";
    const match = findMatches[findCurrentIndex];

    editorInstance.pushUndoStop();
    editorInstance.executeEdits("find-replace", [{
      range: match.range,
      text: replaceText
    }]);
    editorInstance.pushUndoStop();
    window.keyboardToolbar?.updateUndoRedo();

    updateFindMatches(true);
  }

  function toggleFindDropdown() {
    const dropdown = document.getElementById("find-dropdown");
    const findBtn  = document.getElementById("btn-find");
    if (!dropdown) return;

    const isVisible = dropdown.classList.toggle("visible");
    findBtn?.classList.toggle("active", isVisible);

    if (isVisible) {
      document.getElementById("find-input")?.focus();
    }
  }

  function stepFindMatch(direction) {
    if (findMatches.length === 0) return;
    findCurrentIndex = (findCurrentIndex + direction + findMatches.length) % findMatches.length;
    revealFindMatch();
  }

  function bindFindPanel() {
    document.getElementById("btn-find")?.addEventListener("click", toggleFindDropdown);

    const findInput = document.getElementById("find-input");
    findInput?.addEventListener("input", () => updateFindMatches(false));
    findInput?.addEventListener("focus", () => {
      if (findMatches.length > 0) revealFindMatch();
    });
    findInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        stepFindMatch(1);
      }
    });

    document.getElementById("replace-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        performReplace();
      }
    });

    document.getElementById("btn-replace")?.addEventListener("click", (e) => {
      e.preventDefault();
      performReplace();
    });

    document.getElementById("find-nav-prev")?.addEventListener("click", () => stepFindMatch(-1));
    document.getElementById("find-nav-next")?.addEventListener("click", () => stepFindMatch(1));

    document.getElementById("find-bubble-close")?.addEventListener("click", (e) => {
      e.stopPropagation();
      hideFindBubble();
    });
  }

  // ── Public API ───────────────────────────────────────────────────────────
  function onScrollChange() {
    if (bubbleVisible && currentErrors.length > 0) {
      repositionBubble();
    }
    repositionFindBubbleForScroll();
  }

  // ── Diagnose (on-demand full check) ─────────────────────────────────────
  // Live/automatic checking only ever runs syntax validation (see
  // jsCode-Helper.js's configureDiagnostics — noSemanticValidation is on).
  // But noSemanticValidation/noSuggestionDiagnostics only control whether
  // Monaco *automatically* pushes markers as you type — they don't disable
  // the underlying TypeScript language service itself. Calling
  // getSemanticDiagnostics()/getSuggestionDiagnostics() directly on the
  // worker bypasses that flag entirely, so the Diagnose button can still
  // return the real, full result (type mismatches, wrong arg counts,
  // missing properties, unused locals, everything) on demand, scoped to
  // just whichever file is active when it's pressed.

  function flattenTsMessage(messageText) {
    if (typeof messageText === "string") return messageText;
    if (!messageText) return "";
    let msg = messageText.messageText || "";
    let next = messageText.next;
    while (next && next.length) {
      msg += " " + (next[0].messageText || "");
      next = next[0].next;
    }
    return msg;
  }

  // ts.DiagnosticCategory: Warning = 0, Error = 1, Suggestion = 2, Message = 3
  function tsCategoryToSeverity(category) {
    if (category === 1) return "error";
    if (category === 0) return "warning";
    return "suggestion";
  }

  function importMessage(model, d) {
    const rest = model.getValue().slice(d.start || 0);
    if (d.code === 2307 || d.code === 2792) {
      const file = /^["'](\.[^"']*)["']/.exec(rest);
      return file ? "File not found: " + file[1] : null;
    }
    if ([2305, 2459, 2460, 2614, 2724].includes(d.code)) {
      const from = /from\s*["']([^"']+)["']/.exec(rest);
      return from ? "'" + rest.slice(0, d.length) + "' not found in " + from[1] : null;
    }
    return null;
  }
  
  function tsDiagnosticToResult(model, d) {
    const start = typeof d.start === "number" ? d.start : 0;
    const pos = model.getPositionAt(start);
    return {
      line: pos.lineNumber,
      column: pos.column,
      message: importMessage(model, d) || flattenTsMessage(d.messageText),
      severity: tsCategoryToSeverity(d.category)
    };
  }

  function markerSeverityToResult(marker) {
    let severity = "suggestion";
    if (monacoInstance) {
      if (marker.severity === monacoInstance.MarkerSeverity.Error) severity = "error";
      else if (marker.severity === monacoInstance.MarkerSeverity.Warning) severity = "warning";
    }
    return {
      line: marker.startLineNumber,
      column: marker.startColumn,
      message: marker.message,
      severity: severity
    };
  }

  // files-panel.js encodes Monaco model URIs as
  // inmemory://model/<encodeURIComponent(projectPath)> — decoding that
  // back out is how the panel header shows which file was actually
  // checked.
  function baseNameFromModel(model) {
    try {
      const full = decodeURIComponent(model.uri.path.replace(/^\//, ""));
      const idx = full.lastIndexOf("/");
      return idx === -1 ? full : full.slice(idx + 1);
    } catch (err) {
      return "";
    }
  }

  function renderDiagnosticsList(results, filename) {
    const list = document.getElementById("diagnostics-list");
    const filenameEl = document.getElementById("diagnostics-panel-filename");
    if (filenameEl) filenameEl.textContent = filename || "";
    if (!list) return;

    if (!results || results.length === 0) {
      list.innerHTML = '<div id="diagnostics-empty-state">No issues found</div>';
      return;
    }

    const sorted = results.slice().sort((a, b) => (a.line - b.line) || (a.column - b.column));

    list.innerHTML = "";
    sorted.forEach((r) => {
      const item = document.createElement("div");
      item.className = "diagnostic-item severity-" + r.severity;

      const loc = document.createElement("div");
      loc.className = "diagnostic-location";
      loc.textContent = "Line " + r.line + ", Col " + r.column;

      const msg = document.createElement("div");
      msg.className = "diagnostic-message";
      msg.textContent = r.message;

      item.appendChild(loc);
      item.appendChild(msg);
      list.appendChild(item);
    });
  }

  let diagnosticsPanelVisible = false;
  let diagnosticsRunInProgress = false;
  let lastDiagnoseToggleTime = 0;
  const DIAGNOSE_TOGGLE_COOLDOWN_MS = 250;

  function showDiagnosticsPanel() {
    diagnosticsPanelVisible = true;
    document.getElementById("diagnostics-overlay")?.classList.add("visible");
    document.getElementById("diagnostics-panel")?.classList.add("visible");
  }

  function hideDiagnosticsPanel() {
    diagnosticsPanelVisible = false;
    document.getElementById("diagnostics-overlay")?.classList.remove("visible");
    document.getElementById("diagnostics-panel")?.classList.remove("visible");
  }

  async function runDiagnostics() {
    // Guards against a second tap landing while the first run's worker
    // calls are still pending (the panel hasn't been marked visible yet
    // at that point, so without this a fast double-tap could kick off two
    // overlapping runs).
    if (diagnosticsRunInProgress) return;
    diagnosticsRunInProgress = true;

    try {
      if (!editorInstance || !monacoInstance) return;
      const model = editorInstance.getModel();

      if (!model) {
        renderDiagnosticsList([], "");
        showDiagnosticsPanel();
        return;
      }

      const languageId = model.getLanguageId ? model.getLanguageId() : "";
      let results = [];

      if (languageId === "javascript") {
        try {
          const workerAccessor = await monacoInstance.languages.typescript.getJavaScriptWorker();
          const client = await workerAccessor(model.uri);
          const uriStr = model.uri.toString();
          const [syntactic, semantic, suggestion] = await Promise.all([
            client.getSyntacticDiagnostics(uriStr),
            client.getSemanticDiagnostics(uriStr),
            client.getSuggestionDiagnostics(uriStr)
          ]);
          results = [].concat(syntactic || [], semantic || [], suggestion || [])
            .filter((d) => !(d.code === 2345 && flattenTsMessage(d.messageText).includes("Type 'void' is not assignable to type 'CustomCommandResult'"))).map((d) => tsDiagnosticToResult(model, d));
        } catch (err) {
          console.warn("Diagnostics run failed", err);
        }
      } else {
        // JSON/plaintext: no TS worker involved — reuse whatever real
        // markers already exist (e.g. JSON schema validation), since those
        // were never affected by the JS-specific noSemanticValidation flag.
        const markers = monacoInstance.editor.getModelMarkers({ resource: model.uri });
        results = markers.map(markerSeverityToResult);
      }

      renderDiagnosticsList(results, baseNameFromModel(model));
      showDiagnosticsPanel();
    } finally {
      diagnosticsRunInProgress = false;
    }
  }

  // Reads panel state from a plain JS flag rather than re-querying the DOM
  // class each time, and enforces a short cooldown between toggles — this
  // is what makes the "closes then immediately reopens" race impossible
  // regardless of its cause (a duplicate click listener firing twice in
  // one tap, or a second tap landing before the first toggle's DOM/state
  // changes had settled): a click within the cooldown window of the
  // previous one is simply ignored outright.
  function toggleDiagnosticsPanel() {
    const now = Date.now();
    if (now - lastDiagnoseToggleTime < DIAGNOSE_TOGGLE_COOLDOWN_MS) return;
    lastDiagnoseToggleTime = now;

    if (diagnosticsPanelVisible) {
      hideDiagnosticsPanel();
      return;
    }
    runDiagnostics();
  }

  function bindDiagnostics() {
    document.getElementById("btn-diagnose")?.addEventListener("click", toggleDiagnosticsPanel);

    // Tapping the visible strip below the panel dismisses it — pointerdown
    // + preventDefault so this never focuses/blurs anything else on the
    // page (there's nothing focusable inside the panel itself either, so
    // no keyboard can pop up regardless of how this is dismissed).
    // Routed through the same cooldown-guarded toggle as the Diagnose
    // button itself (not a direct hideDiagnosticsPanel() call) — this
    // overlay sits on top of the toolbar while the panel is open, so the
    // pointerdown that closes it here is immediately followed by a click
    // landing on the now-unhidden Diagnose button underneath. Without
    // going through the same cooldown, that stray click would re-open the
    // panel it just closed.
    document.getElementById("diagnostics-overlay")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      toggleDiagnosticsPanel();
    });
  }

  // ── Highlight comments ──────────────────────────────────────────────────
  // A line containing "//>" gets everything from "//>" to the end of the
  // line highlighted (see .highlight-line-decoration in main.css). Typing
  // "//" on an otherwise-blank line offers a "//>" suggestion, and
  // accepting it (Enter/Tab) replaces the "//" with "//> ". Works in
  // JavaScript and plain text files only, never JSON.
  const HIGHLIGHT_REGEX = /[/][/]>\s?/;
  const HIGHLIGHT_LANGUAGES = ["javascript", "plaintext"];
  let highlightDecorationIds = [];
  let highlightCompletionRegistered = false;

  function refreshHighlightDecorations() {
    if (!editorInstance || !monacoInstance) return;
    const model = editorInstance.getModel();
    if (!model || !HIGHLIGHT_LANGUAGES.includes(model.getLanguageId())) {
      highlightDecorationIds = editorInstance.deltaDecorations(highlightDecorationIds, []);
      return;
    }

    const newDecorations = [];
    const lineCount = model.getLineCount();

    for (let line = 1; line <= lineCount; line++) {
      const lineContent = model.getLineContent(line);
      const match = HIGHLIGHT_REGEX.exec(lineContent);
      if (!match) continue;

      const startCol = match.index + 1;
      const lineEnd = lineContent.length + 1;

      newDecorations.push({
        range: new monacoInstance.Range(line, startCol, line, lineEnd),
        options: { inlineClassName: "highlight-line-decoration", stickiness: 1 }
      });
    }

    highlightDecorationIds = editorInstance.deltaDecorations(highlightDecorationIds, newDecorations);
  }

  // Only offered on a line that is otherwise entirely whitespace — the
  // "//" being typed must be the only non-whitespace content on the line.
  function isLineEligibleForHighlight(lineContent) {
    return lineContent.replace(/\s/g, "") === "//";
  }

  function registerHighlightCompletionProvider() {
    if (highlightCompletionRegistered || !monacoInstance) return;
    highlightCompletionRegistered = true;

    monacoInstance.languages.registerCompletionItemProvider(HIGHLIGHT_LANGUAGES, {
      triggerCharacters: ["/", " "],
      provideCompletionItems(model, position) {
        const line = model.getLineContent(position.lineNumber);
        const beforeCursor = line.slice(0, position.column - 1);
        const slashMatch = /\/\/\s*$/.exec(beforeCursor);
        if (!slashMatch) return { suggestions: [] };
        if (!isLineEligibleForHighlight(line)) return { suggestions: [] };

        const startCol = slashMatch.index + 1;

        return {
          suggestions: [{
            label: "//>",
            filterText: "//",
            sortText: "0",
            preselect: true,
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: "//> ",
            range: new monacoInstance.Range(position.lineNumber, startCol, position.lineNumber, position.column),
            detail: "Highlight this line"
          }]
        };
      }
    });
  }

  function bindHighlightSystem() {
    registerHighlightCompletionProvider();
    editorInstance?.onDidChangeModelContent(() => refreshHighlightDecorations());
    editorInstance?.onDidChangeModel(() => refreshHighlightDecorations());
    refreshHighlightDecorations();
  }

  function init(monaco, editor) {
    monacoInstance = monaco;
    editorInstance = editor;
    bindErrorBubble();
    bindFindPanel();
    bindDiagnostics();
    bindHighlightSystem();
  }

  return {
    init,
    onMarkersChanged,
    onScrollChange,
    isFindFieldFocused
  };
})();
