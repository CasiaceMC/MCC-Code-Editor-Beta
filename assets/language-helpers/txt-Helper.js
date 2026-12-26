/*
 * txt-Helper.js
 * -----------------------------------------------------------------------
 * Contains logic SPECIFIC to editing plain text in the code editor — the
 * plaintext counterpart to jsCode-Helper.js / jsonCode-Helper.js. Registers
 * itself on window.languageHelpers.plaintext (Monaco's actual language id
 * for plain text — not "txt") so main.js's generic per-language setup loop
 * can call into it without any special-casing.
 *
 * .txt has no syntax, so there's nothing to tokenize or validate here.
 * The one bit of "smart" behavior it adds: remembering whichever leading
 * whitespace (spaces or a tab) was most recently typed at the start of a
 * line, so pressing Tab at the start of a new line reproduces that exact
 * indent instead of Monaco's default fixed tab-stop insertion.
 *
 * "Remembered" here means a single most-recently-seen value, continuously
 * updated as you edit — not a per-line history. Copying the specific line
 * above the cursor each time would be a different, slightly bigger change.
 * -----------------------------------------------------------------------
 */

(function () {
  // model -> last-seen leading-whitespace string for whatever line was
  // most recently edited in that model.
  var lastIndentByModel = new WeakMap();

  function isPlaintextModel(model) {
    return !!model && typeof model.getLanguageId === "function" && model.getLanguageId() === "plaintext";
  }

  function registerIndentMemory(editorInstance) {
    if (window.__txtHelperIndentMemoryRegistered) return;
    window.__txtHelperIndentMemoryRegistered = true;

    // Capture leading whitespace of whatever line the cursor is on
    // whenever the content changes — this naturally tracks "whatever
    // indent was most recently typed," continuously, without needing to
    // special-case exactly how it got there (Tab, manual spaces, etc).
    editorInstance.onDidChangeModelContent(() => {
      const model = editorInstance.getModel();
      if (!isPlaintextModel(model)) return;

      const pos = editorInstance.getPosition();
      if (!pos) return;

      const lineContent = model.getLineContent(pos.lineNumber);
      const match = lineContent.match(/^[ \t]+/);
      if (match) lastIndentByModel.set(model, match[0]);
    });

    // Tab, only when the cursor sits inside the leading-whitespace region
    // of a line (i.e. nothing but spaces/tabs before it) — mid-line Tab
    // presses fall through to Monaco's normal behavior untouched.
    editorInstance.onKeyDown((e) => {
      const key = e.browserEvent && e.browserEvent.key;
      if (key !== "Tab" || (e.browserEvent && e.browserEvent.shiftKey)) return;

      const model = editorInstance.getModel();
      if (!isPlaintextModel(model)) return;

      const pos = editorInstance.getPosition();
      if (!pos) return;

      const lineContent = model.getLineContent(pos.lineNumber);
      const beforeCursor = lineContent.slice(0, pos.column - 1);
      if (!/^[ \t]*$/.test(beforeCursor)) return; // not in the leading-whitespace region

      // Nothing recorded yet — let the default Tab run; the listener
      // above picks the resulting indent up afterward.
      const remembered = lastIndentByModel.get(model);
      if (!remembered) return;

      e.preventDefault();
      e.stopPropagation();

      const range = {
        startLineNumber: pos.lineNumber,
        startColumn: 1,
        endLineNumber: pos.lineNumber,
        endColumn: pos.column
      };

      editorInstance.pushUndoStop();
      editorInstance.executeEdits("txt-remember-indent", [{ range, text: remembered }]);
      editorInstance.pushUndoStop();
      editorInstance.setPosition({ lineNumber: pos.lineNumber, column: 1 + remembered.length });
    });
  }

  function registerAutoClosingPairs(monacoInstance) {
    // Plaintext has no built-in language configuration in Monaco at all —
    // no brackets, no autoClosingPairs — so none of this exists until set
    // explicitly here. No `notIn: ["string", "comment"]` restriction like
    // the JS helper uses, since plaintext has no tokenizer and therefore
    // no concept of "inside a string" to exclude.
    var pairs = [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "'", close: "'" },
      { open: '"', close: '"' },
      { open: "`", close: "`" }
    ];

    monacoInstance.languages.setLanguageConfiguration("plaintext", {
      brackets: [["{", "}"], ["[", "]"], ["(", ")"]],
      autoClosingPairs: pairs,
      surroundingPairs: pairs
    });
  }

  function setup(monacoInstance, editorInstance) {
    if (!monacoInstance || !editorInstance) return;
    registerAutoClosingPairs(monacoInstance);
    registerIndentMemory(editorInstance);
  }

  window.languageHelpers = window.languageHelpers || {};
  window.languageHelpers.plaintext = {
    setup: setup,
    // No tokenizer to patch for plain text — resolve immediately, mirroring
    // the shape prepareTokenizer has on the other language helpers.
    prepareTokenizer: function () { return Promise.resolve(); }
  };
})();
