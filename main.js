//main.js
/*
 * Orchestrator only. The editor surface itself is split across several
 * modules that each attach themselves to window and expose an
 * init(monacoInstance, editorInstance) entry point:
 *
 *   window.editorOverlays  — error bubble, find/replace, diagnose panel, highlight comments (editor-overlays.js)
 *   window.touchInput      — context menu + long-press/drag text selection (touch-input.js)
 *   window.keyboardToolbar — keyboard-docked undo/redo/paste/etc toolbar (keyboard-toolbar.js)
 *   window.filesPanel      — the whole Files panel / file-tree module (files-panel.js)
 *
 * This file's job is just: define the Monaco theme, create the editor
 * instance, wire the handful of editor events every module cares about to
 * whichever module owns that concern, and boot everything in order.
 */

window.languageHelpers = window.languageHelpers || {};

(function () {
  const EDITOR_CONTAINER_ID = "editor-container";
  const SUPPORTED_LANGUAGES = ["javascript", "json", "plaintext"];
  const LOADING_OVERLAY_ID = "loading-overlay";
  const MONACO_VS_PATH = "assets/monaco/min/vs";
  let editorInstance, monacoInstance, loadingOverlayHidden = false;

  // ── Palette ────────────────────────────────────────────────────────────────
  const PALETTE = {
    background: "14161A", toolbarBackground: "1C1F26", text: "D2D4E2", comment: "6B7280",
    variable: "B2B8CE", delimiter: "6B7384", operator: "D2FFF1", string: "C5DFD8",
    keyword: "B5ABF5", literal: "8473DE", event: "CFADF1", number: "A3F4FC",
    function: "EAFCC9", type: "9566FF", namespace: "84E0D3", module: "8BEDBD",
    binding: "9CFFB8", property: "C0BCF8", selfRef: "94E6DC", definition: "B287F0",
    constant: "AF95E2"
  };

  // ── Theme ──────────────────────────────────────────────────────────────────
  function defineMineralDarkTheme(m) {
    m.editor.defineTheme("mineral-dark", {
      base: "vs-dark", inherit: true,
      rules: [
        { token: "comment.mineral",    foreground: PALETTE.comment,    fontStyle: "italic" },
        { token: "keyword.mineral",    foreground: PALETTE.keyword },
        { token: "module.mineral",     foreground: PALETTE.module },
        { token: "binding.mineral",    foreground: PALETTE.binding },
        { token: "definition.mineral", foreground: PALETTE.definition },
        { token: "operator.mineral",   foreground: PALETTE.operator },
        { token: "string.mineral",     foreground: PALETTE.string },
        { token: "number.mineral",     foreground: PALETTE.number },
        { token: "literal.mineral",    foreground: PALETTE.literal },
        { token: "constant.mineral",   foreground: PALETTE.constant },
        { token: "delimiter.mineral",  foreground: PALETTE.delimiter },
        { token: "identifier.mineral", foreground: PALETTE.text },
        { token: "variable.mineral",   foreground: PALETTE.variable },
        { token: "type.mineral",       foreground: PALETTE.type },
        { token: "namespace.mineral",  foreground: PALETTE.namespace },
        { token: "function.mineral",   foreground: PALETTE.function },
        { token: "property.mineral",   foreground: PALETTE.property },
        { token: "selfref.mineral",    foreground: PALETTE.selfRef,    fontStyle: "italic" },
        { token: "event.mineral",      foreground: PALETTE.event },
        { token: "doc.tag.mineral",    foreground: PALETTE.namespace },
        { token: "doc.type.mineral",   foreground: PALETTE.property },
        { token: "doc.name.mineral",   foreground: PALETTE.function },

        { token: "string.key.json",        foreground: PALETTE.property },
        { token: "string.value.json",      foreground: PALETTE.string },
        { token: "number.json",            foreground: PALETTE.number },
        { token: "keyword.json",           foreground: PALETTE.literal },
        { token: "delimiter.bracket.json", foreground: PALETTE.delimiter },
        { token: "delimiter.colon.json",   foreground: PALETTE.delimiter },
        { token: "delimiter.comma.json",   foreground: PALETTE.delimiter }
      ],
      colors: {
        "editor.background":                  "#" + PALETTE.background,
        "editor.foreground":                  "#" + PALETTE.text,
        "editorLineNumber.foreground":        "#4A4F5A",
        "editorLineNumber.activeForeground":  "#" + PALETTE.number,
        "editorCursor.foreground":            "#" + PALETTE.function,
        "editor.selectionBackground":         "#" + PALETTE.type + "33",
        "editor.inactiveSelectionBackground": "#" + PALETTE.type + "1A",
        "editor.lineHighlightBackground":     "#" + PALETTE.toolbarBackground + "80",
        "editorIndentGuide.background":       "#23262E",
        "editorIndentGuide.activeBackground": "#3A3F4A",
        "editorWhitespace.foreground":        "#2A2D35",
        "editorBracketMatch.background":      "#" + PALETTE.type + "2A",
        "editorBracketMatch.border":          "#" + PALETTE.type,

        "editorSuggestWidget.background":               "#" + PALETTE.toolbarBackground,
        "editorSuggestWidget.border":                   "#2A2D35",
        "editorSuggestWidget.foreground":               "#" + PALETTE.variable,
        "editorSuggestWidget.selectedBackground":       "#" + PALETTE.type + "22",
        "editorSuggestWidget.selectedForeground":       "#" + PALETTE.text,
        "editorSuggestWidget.highlightForeground":      "#" + PALETTE.variable,
        "editorSuggestWidget.focusHighlightForeground": "#" + PALETTE.text,
        "list.focusBackground":             "#23262E",
        "list.focusOutline":                "#00000000",
        "list.hoverBackground":             "#23262E",
        "list.activeSelectionBackground":   "#" + PALETTE.type + "22",
        "list.activeSelectionForeground":   "#" + PALETTE.text,
        "list.inactiveSelectionBackground": "#" + PALETTE.type + "22",
        "list.inactiveFocusOutline":        "#00000000",
        "focusBorder":                      "#00000000",
        "sash.hoverBorder":                 "#2A2D35"
      }
    });
  }

  // ── Loading overlay ────────────────────────────────────────────────────────
  function hideLoadingOverlay() {
    if (loadingOverlayHidden) return;
    loadingOverlayHidden = true;
    const overlay = document.getElementById(LOADING_OVERLAY_ID);
    if (!overlay) return;
    overlay.classList.add("is-hidden");
    setTimeout(() => overlay.parentNode?.removeChild(overlay), 300);
  }

  // ── Create editor ──────────────────────────────────────────────────────────
  function createEditor() {
    const container = document.getElementById(EDITOR_CONTAINER_ID);
    editorInstance = monacoInstance.editor.create(container, {
      model: null,
      theme: "mineral-dark",
      automaticLayout: true,
      fontSize: 10.3,
      minimap: { enabled: false },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      renderOverviewRuler: false,
      renderValidationDecorations: "on",
      scrollBeyondLastLine: true,
      contextmenu: false,
      hover: { enabled: "off" },
      quickSuggestions: { other: true, comments: false, strings: true },
      // Off, not left at Monaco's default — the default scans every open
      // document for previously-typed words and keeps suggesting them
      // indefinitely, even stale leftover text from earlier testing in a
      // completely different file.
      wordBasedSuggestions: false,
      readOnly: true,
      padding: { bottom: 24 },
      scrollbar: { vertical: "hidden", horizontal: "hidden", useShadows: false },
      selectionHighlight: false,
      occurrencesHighlight: "off",
      cursorSmoothCaretAnimation: "off",
      smoothScrolling: false,
      stickyScroll: { enabled: false }
    });

    SUPPORTED_LANGUAGES.forEach((lang) => {
      window.languageHelpers[lang]?.setup?.(monacoInstance, editorInstance);
    });

    monacoInstance.editor.onDidChangeMarkers(() => {
      window.editorOverlays?.onMarkersChanged();
    });

    editorInstance.onDidScrollChange(() => {
      window.editorOverlays?.onScrollChange();
      window.touchInput?.onScrollChange();
    });

    editorInstance.onDidChangeCursorSelection(() => {
      window.touchInput?.onSelectionChange();
    });

    // Typing "*" or "/" right before an identical character just steps
    // over it (so finishing a "/* */" comment doesn't double the closer).
    editorInstance.onKeyDown((e) => {
      const key = e.browserEvent && e.browserEvent.key;
      if (key !== "*" && key !== "/") return;
      const model = editorInstance.getModel();
      const pos = editorInstance.getPosition();
      if (!model || !pos) return;
      const nextChar = model.getValueInRange({
        startLineNumber: pos.lineNumber,
        startColumn: pos.column,
        endLineNumber: pos.lineNumber,
        endColumn: pos.column + 1
      });
      if (nextChar === key) {
        e.preventDefault();
        e.stopPropagation();
        editorInstance.setPosition({ lineNumber: pos.lineNumber, column: pos.column + 1 });
      }
    });

    window.keyboardToolbar?.updateUndoRedo();
  }

  function preloadIcons() {
    const jobs = [];
    Array.from(document.styleSheets).forEach((sheet) => {
      if (!sheet.href || !sheet.href.includes("main.css")) return;
      Array.from(sheet.cssRules).forEach((rule) => {
        const match = rule.style && /url\(["']?([^"')]+\.svg)/.exec(rule.style.getPropertyValue("--icon"));
        if (!match) return;
        jobs.push(fetch(match[1])
          .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status + " " + match[1]); return r.text(); })
          .then((svg) => rule.style.setProperty("--icon", 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")'))
          .catch((err) => console.warn("Icon failed", err)));
      });
    });
    return Promise.all(jobs);
  }
  
  // ── Boot ───────────────────────────────────────────────────────────────────
  function boot() {
    require.config({ paths: { vs: MONACO_VS_PATH } });
    require(["vs/editor/editor.main"], () => {
      setTimeout(hideLoadingOverlay, 4000);
      try {
        monacoInstance = monaco;
        defineMineralDarkTheme(monacoInstance);
        createEditor();

        window.editorOverlays?.init(monacoInstance, editorInstance);
        window.touchInput?.init(monacoInstance, editorInstance);
        window.keyboardToolbar?.init(monacoInstance, editorInstance);
        window.filesPanel?.init(monacoInstance, editorInstance, {
          hideSelectionHandles: () => window.touchInput?.hideSelectionHandles(),
          updateUndoRedo: () => window.keyboardToolbar?.updateUndoRedo()
        });

        Promise.all(SUPPORTED_LANGUAGES.map((lang) => window.languageHelpers[lang]?.prepareTokenizer?.(monacoInstance) || Promise.resolve()).concat(preloadIcons()))
          .then(() => {
            requestAnimationFrame(() => {
              requestAnimationFrame(hideLoadingOverlay);
            });
          });
      } catch (err) {
        console.warn("Editor boot failed", err);
        hideLoadingOverlay();
      }
    });
  }

  document.readyState === "loading"
    ? document.addEventListener("DOMContentLoaded", boot)
    : boot();
})();
