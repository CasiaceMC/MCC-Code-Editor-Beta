
/*
 * Owns the toolbar that docks itself just above the on-screen keyboard
 * (Undo/Redo/Paste/Delete Selection/Highlight/Format) plus the viewport-height tracking
 * that keeps both that toolbar and the editor's own bottom padding in
 * sync with however much of the screen the keyboard is currently
 * covering — none of that is something Monaco or the browser handles on
 * its own for a docked toolbar like this.
 *
 * Exposed as window.keyboardToolbar with init(monacoInstance, editorInstance)
 * plus updateUndoRedo(), which every other module that can mutate the
 * active file's content calls after doing so (edits, replace, delete-all,
 * etc) to keep the Undo/Redo button disabled state accurate.
 */

window.keyboardToolbar = (function () {
  const KEYBOARD_HEIGHT_THRESHOLD = 100;

  let monacoInstance = null;
  let editorInstance = null;

  function updateUndoRedo() {
    const undoBtn = document.getElementById("btn-undo");
    const redoBtn = document.getElementById("btn-redo");
    if (!editorInstance || !undoBtn || !redoBtn) return;

    const model = editorInstance.getModel();
    if (!model) return;

    undoBtn.disabled = !model.canUndo?.();
    redoBtn.disabled = !model.canRedo?.();
  }

  function positionKeyboardToolbar() {
    const bar = document.getElementById("keyboard-toolbar");
    if (!bar || !window.visualViewport) return;

    const vv = window.visualViewport;
    const keyboardHeight = window.innerHeight - vv.height - vv.offsetTop;

    if (keyboardHeight > KEYBOARD_HEIGHT_THRESHOLD) {
      bar.style.left   = vv.offsetLeft + "px";
      bar.style.width  = vv.width + "px";
      bar.style.bottom = (Math.floor(keyboardHeight) - 1) + "px";
      bar.style.top    = "auto";
      bar.classList.add("visible");

      const barHeight = bar.getBoundingClientRect().height || 48;
      editorInstance?.updateOptions({ padding: { bottom: Math.round(keyboardHeight + barHeight) } });
    } else {
      bar.classList.remove("visible");
      editorInstance?.updateOptions({ padding: { bottom: 24 } });
    }

    if (editorInstance) editorInstance.layout();
  }

  function syncViewportHeight() {
    const height = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.documentElement.style.height = height + "px";
    document.body.style.height = height + "px";
    if (editorInstance) editorInstance.layout();
  }

  function bindKeyboardToolbar() {
    if (!window.visualViewport) return;

    syncViewportHeight();
    window.visualViewport.addEventListener("resize", syncViewportHeight);

    window.visualViewport.addEventListener("resize", positionKeyboardToolbar);
    window.visualViewport.addEventListener("scroll", positionKeyboardToolbar);

    const undoBtn = document.getElementById("btn-undo");
    undoBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.editorOverlays?.isFindFieldFocused()) return;
      editorInstance?.trigger("toolbar", "undo", null);
      updateUndoRedo();
    });

    const redoBtn = document.getElementById("btn-redo");
    redoBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.editorOverlays?.isFindFieldFocused()) return;
      editorInstance?.trigger("toolbar", "redo", null);
      updateUndoRedo();
    });

    const pasteBtn = document.getElementById("kb-paste");
    pasteBtn?.addEventListener("pointerdown", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      try {
        const text = await navigator.clipboard.readText();
        if (!text) return;
        const selection = editorInstance.getSelection();
        editorInstance.pushUndoStop();
        editorInstance.executeEdits("kb-paste", [{
          range: selection,
          text: text
        }]);
        editorInstance.pushUndoStop();
        editorInstance.focus();
        updateUndoRedo();
      } catch (err) {
        console.warn("Clipboard paste failed", err);
      }
    });

    const deleteSelectionBtn = document.getElementById("kb-delete-selection");
    deleteSelectionBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      const selection = editorInstance.getSelection();
      if (!selection || selection.isEmpty()) return;
      editorInstance.pushUndoStop();
      editorInstance.executeEdits("kb-delete-selection", [{
        range: selection,
        text: ""
      }]);
      editorInstance.pushUndoStop();
      editorInstance.focus();
      updateUndoRedo();
    });

    const highlightBtn = document.getElementById("kb-highlight");
    highlightBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      const selection = editorInstance.getSelection();
      if (!selection || selection.isEmpty()) return;
      const model = editorInstance.getModel();
      const selectedText = model.getValueInRange(selection);
      editorInstance.pushUndoStop();
      editorInstance.executeEdits("kb-highlight", [{
        range: selection,
        text: "Highlight > " + selectedText
      }]);
      editorInstance.pushUndoStop();
      editorInstance.focus();
      updateUndoRedo();
      window.editorOverlays?.refreshHighlightDecorations?.();
    });

    const formatBtn = document.getElementById("kb-format");
    formatBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorInstance?.getAction("editor.action.formatDocument")?.run();
      editorInstance?.focus();
    });
  }

  // ── Public API ───────────────────────────────────────────────────────────
  function init(monaco, editor) {
    monacoInstance = monaco;
    editorInstance = editor;
    bindKeyboardToolbar();
    updateUndoRedo();
  }

  return {
    init,
    updateUndoRedo
  };
})();