/*
 * Owns the toolbar that docks itself just above the on-screen keyboard
 * (Undo / Redo / Paste / "more actions" menu) plus the viewport-height
 * tracking that keeps both that toolbar and the editor's own bottom
 * padding in sync with however much of the screen the keyboard is
 * currently covering — none of that is something Monaco or the browser
 * handles on its own for a docked toolbar like this.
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
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    if (window.touchInput?.isDragging?.()) return;

    const bar = document.getElementById("keyboard-toolbar");
    if (!bar || !window.visualViewport) return;

    const vv = window.visualViewport;

    if (window.__kbBaseWidth !== window.innerWidth || !window.__kbBaseHeight) {
      window.__kbBaseWidth = window.innerWidth;
      window.__kbBaseHeight = window.innerHeight;
    }
    window.__kbBaseHeight = Math.max(window.__kbBaseHeight, window.innerHeight);

    const layoutShrink = Math.max(0, window.__kbBaseHeight - window.innerHeight);
    const visualShrink = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    const keyboardHeight = layoutShrink + visualShrink;

    if (keyboardHeight > KEYBOARD_HEIGHT_THRESHOLD) {
      bar.style.left   = vv.offsetLeft + "px";
      bar.style.width  = vv.width + "px";
      bar.style.bottom = Math.max(0, Math.floor(visualShrink) - 1) + "px";
      bar.style.top    = "auto";
      bar.classList.add("visible");

      const barHeight = bar.getBoundingClientRect().height || 48;
      editorInstance?.updateOptions({ padding: { bottom: Math.round(visualShrink + barHeight) } });
    } else {
      bar.classList.remove("visible");
      editorInstance?.updateOptions({ padding: { bottom: 24 } });
    }
    if (editorInstance) editorInstance.layout();
  }

  // Bottom edge of whatever part of the editor is actually visible —
  // the top of the docked toolbar while it's showing, otherwise the
  // bottom of the visual viewport. Used by touch-input.js's drag
  // autoscroll.
  function getVisibleBottom() {
    const bar = document.getElementById("keyboard-toolbar");
    if (bar && bar.classList.contains("visible")) {
      return bar.getBoundingClientRect().top;
    }
    const vv = window.visualViewport;
    return vv ? vv.offsetTop + vv.height : window.innerHeight;
  }

  function syncViewportHeight() {
    const height = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.documentElement.style.height = height + "px";
    document.body.style.height = height + "px";
    if (editorInstance) editorInstance.layout();
  }

  function bindUndoRedoButton(id, action) {
    document.getElementById(id)?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.editorOverlays?.isFindFieldFocused()) return;
      editorInstance?.trigger("toolbar", action, null);
      updateUndoRedo();
    });
  }

  function bindKeyboardToolbar() {
    if (!window.visualViewport) return;

    syncViewportHeight();
    window.visualViewport.addEventListener("resize", syncViewportHeight);

    window.visualViewport.addEventListener("resize", positionKeyboardToolbar);
    window.visualViewport.addEventListener("scroll", positionKeyboardToolbar);

    bindUndoRedoButton("btn-undo", "undo");
    bindUndoRedoButton("btn-redo", "redo");
    
    const gotoLine = document.getElementById("goto-line");
    const gotoColumn = document.getElementById("goto-column");

    function goToLocation(e) {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const model = editorInstance?.getModel();
      const lineText = gotoLine.value.trim();
      const columnText = gotoColumn.value.trim();
      if (!model || (!lineText && !columnText)) return;
      if (!/^\d*$/.test(lineText) || !/^\d*$/.test(columnText)) return;

      const wanted = lineText ? Number(lineText) : editorInstance.getPosition().lineNumber;
      const line = Math.min(Math.max(1, wanted), model.getLineCount());
      const column = Math.min(Math.max(1, Number(columnText) || 1), model.getLineMaxColumn(line));
      const position = { lineNumber: line, column: column };

      editorInstance.setPosition(position);
      editorInstance.focus();
      editorInstance.revealPositionInCenter(position);
    }

    gotoLine?.addEventListener("keydown", goToLocation);
    gotoColumn?.addEventListener("keydown", goToLocation);

    document.getElementById("btn-goto-clear")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (gotoLine) gotoLine.value = "";
      if (gotoColumn) gotoColumn.value = "";
    });
    
    document.getElementById("kb-paste")?.addEventListener("pointerdown", async (e) => {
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

    const actionMenu = document.getElementById("kb-action-menu");
    const menuBtn = document.getElementById("kb-menu-btn");
    const formatItem = document.getElementById("kb-act-format");
    const commentItem = document.getElementById("kb-act-comment");
    const duplicateItem = document.getElementById("kb-act-duplicate");
    const deleteLineItem = document.getElementById("kb-act-delete-line");
    const deleteSelectedItem = document.getElementById("kb-act-delete-selected");
    const deleteSelectedWarn = document.getElementById("kb-delete-selected-warn");
    let warnTimer = null;

    function hideWarn() {
      clearTimeout(warnTimer);
      deleteSelectedWarn?.classList.remove("visible");
    }

    function closeActionMenu() {
      actionMenu?.classList.remove("visible");
      hideWarn();
    }

    function updateMenuForLanguage() {
      const lang = editorInstance?.getModel()?.getLanguageId();
      if (formatItem) formatItem.style.display = (lang === "javascript" || lang === "json") ? "flex" : "none";
      if (commentItem) commentItem.style.display = lang === "javascript" ? "flex" : "none";
    }

    function positionActionMenu() {
      const bar = document.getElementById("keyboard-toolbar");
      if (!actionMenu || !bar) return;
      const barRect = bar.getBoundingClientRect();
      const menuRect = actionMenu.getBoundingClientRect();
      const margin = 8;
      const vv = window.visualViewport;
      const rightEdge = vv ? vv.offsetLeft + vv.width : window.innerWidth;
      const left = Math.max(margin, rightEdge - menuRect.width - margin);
      actionMenu.style.left = left + "px";
      actionMenu.style.top = Math.max(margin, barRect.top - menuRect.height - 4) + "px";
    }

    function runMenuEdit(source, edits, after) {
      editorInstance.pushUndoStop();
      editorInstance.executeEdits(source, edits);
      if (after) after();
      editorInstance.pushUndoStop();
      editorInstance.focus();
      updateUndoRedo();
    }

    function endPositionOf(startLine, startCol, text) {
      const parts = text.split(/\r\n|\r|\n/);
      if (parts.length === 1) return { line: startLine, col: startCol + text.length };
      return { line: startLine + parts.length - 1, col: parts[parts.length - 1].length + 1 };
    }

    function bindMenuItem(el, handler) {
      el?.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!editorInstance || !editorInstance.getModel()) return;
        handler();
      });
    }

    actionMenu?.addEventListener("pointerdown", (e) => e.preventDefault());

    menuBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!actionMenu) return;
      if (actionMenu.classList.contains("visible")) {
        closeActionMenu();
        return;
      }
      updateMenuForLanguage();
      actionMenu.classList.add("visible");
      positionActionMenu();
    });

    document.addEventListener("pointerdown", (e) => {
      if (!actionMenu || !actionMenu.classList.contains("visible")) return;
      if (actionMenu.contains(e.target) || (menuBtn && menuBtn.contains(e.target))) return;
      closeActionMenu();
    }, true);

    editorInstance?.onKeyDown(() => closeActionMenu());
    editorInstance?.onDidType(() => closeActionMenu());

    editorInstance?.onDidChangeCursorSelection((ev) => {
      if (!ev.selection.isEmpty()) hideWarn();
    });

    window.visualViewport.addEventListener("resize", () => {
      const vv = window.visualViewport;
      const keyboardHeight = window.innerHeight - vv.height - vv.offsetTop;
      if (keyboardHeight <= KEYBOARD_HEIGHT_THRESHOLD) closeActionMenu();
    });

    bindMenuItem(formatItem, () => {
      editorInstance.getAction("editor.action.formatDocument")?.run();
      editorInstance.focus();
    });

    bindMenuItem(commentItem, () => {
      const model = editorInstance.getModel();
      if (model.getLanguageId() !== "javascript") return;

      const selection = editorInstance.getSelection();

      if (selection && !selection.isEmpty()) {
        const text = model.getValueInRange(selection);
        const start = selection.getStartPosition();
        const isWrapped = text.length >= 4 && text.startsWith("/*") && text.endsWith("*/");
        const newText = isWrapped ? text.slice(2, -2) : "/*" + text + "*/";
        const end = endPositionOf(start.lineNumber, start.column, newText);

        runMenuEdit("kb-comment", [{ range: selection, text: newText }], () => {
          editorInstance.setSelection(
            monacoInstance.Selection.fromPositions(
              { lineNumber: start.lineNumber, column: start.column },
              { lineNumber: end.line, column: end.col }
            )
          );
        });
        return;
      }

      const pos = editorInstance.getPosition();
      if (!pos) return;
      const line = pos.lineNumber;
      const content = model.getLineContent(line);
      const match = /^(\s*)\/\/(?!>) ?/.exec(content);

      if (match) {
        runMenuEdit("kb-comment", [{
          range: {
            startLineNumber: line,
            startColumn: match[1].length + 1,
            endLineNumber: line,
            endColumn: match[0].length + 1
          },
          text: ""
        }]);
        return;
      }

      if (content.trim() === "") return;
      const indentLength = content.match(/^\s*/)[0].length;
      runMenuEdit("kb-comment", [{
        range: {
          startLineNumber: line,
          startColumn: indentLength + 1,
          endLineNumber: line,
          endColumn: indentLength + 1
        },
        text: "// "
      }]);
    });

    bindMenuItem(duplicateItem, () => {
      const model = editorInstance.getModel();
      const pos = editorInstance.getPosition();
      if (!pos) return;
      const line = pos.lineNumber;
      const content = model.getLineContent(line);

      runMenuEdit("kb-duplicate", [{
        range: {
          startLineNumber: line,
          startColumn: content.length + 1,
          endLineNumber: line,
          endColumn: content.length + 1
        },
        text: model.getEOL() + content
      }], () => {
        editorInstance.setPosition({ lineNumber: line + 1, column: Math.min(pos.column, content.length + 1) });
      });
    });

    bindMenuItem(document.getElementById("kb-act-copy-line"), () => {
      const model = editorInstance.getModel();
      const pos = editorInstance.getPosition();
      if (!pos) return;
      const line = pos.lineNumber;
      const content = model.getLineContent(line);
      navigator.clipboard?.writeText(content).catch((err) => console.warn("Copy line failed", err));
      editorInstance.setSelection(new monacoInstance.Selection(line, 1, line, content.length + 1));
      editorInstance.focus();
      closeActionMenu();
    });
    
    bindMenuItem(deleteLineItem, () => {
      const model = editorInstance.getModel();
      const pos = editorInstance.getPosition();
      if (!pos) return;
      const line = pos.lineNumber;
      const lineCount = model.getLineCount();

      let range;
      let newLine;
      if (line < lineCount) {
        range = { startLineNumber: line, startColumn: 1, endLineNumber: line + 1, endColumn: 1 };
        newLine = line;
      } else if (line > 1) {
        range = {
          startLineNumber: line - 1,
          startColumn: model.getLineMaxColumn(line - 1),
          endLineNumber: line,
          endColumn: model.getLineMaxColumn(line)
        };
        newLine = line - 1;
      } else {
        range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: model.getLineMaxColumn(1) };
        newLine = 1;
      }

      runMenuEdit("kb-delete-line", [{ range: range, text: "" }], () => {
        editorInstance.setPosition({
          lineNumber: newLine,
          column: Math.min(pos.column, model.getLineMaxColumn(newLine))
        });
      });
    });

    bindMenuItem(deleteSelectedItem, () => {
      const selection = editorInstance.getSelection();
      if (!selection || selection.isEmpty()) {
        hideWarn();
        deleteSelectedWarn?.classList.add("visible");
        warnTimer = setTimeout(hideWarn, 3000);
        return;
      }
      hideWarn();
      runMenuEdit("kb-delete-selection", [{ range: selection, text: "" }]);
    });
  }

  // ── Public API ───────────────────────────────────────────────────────────
  function init(monaco, editor) {
    monacoInstance = monaco;
    editorInstance = editor;
    window.__kbBaseWidth = window.innerWidth;
    window.__kbBaseHeight = window.innerHeight;
    bindKeyboardToolbar();
    updateUndoRedo();

    window.addEventListener("scroll", () => {
      if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    }, { passive: true });
  }

  return {
    init,
    updateUndoRedo,
    getVisibleBottom,
    refreshLayout: positionKeyboardToolbar
  };
})();
