
/*
 * Owns everything about touch-specific interaction with the Monaco editor
 * surface that isn't built into Monaco itself: the double-tap context menu
 * (Copy/Cut/Select All/Select Bracket/Delete), and the from-scratch
 * long-press-to-select-word + drag-to-extend text selection with its own
 * teardrop handles — Monaco never grew either of these for mobile.
 *
 * Exposed as window.touchInput with init(monacoInstance, editorInstance)
 * plus hideSelectionHandles() (used by files-panel.js whenever it's about
 * to steal focus, e.g. opening the Files panel or switching files) and two
 * hooks main.js's createEditor() calls directly on the relevant Monaco
 * events: onScrollChange() and onSelectionChange().
 */

window.touchInput = (function () {
  const EDITOR_CONTAINER_ID = "editor-container";

  let monacoInstance = null;
  let editorInstance = null;

  function isInsideEditorSurface(target) {
    const container = document.getElementById(EDITOR_CONTAINER_ID);
    return !!(container && target && container.contains(target));
  }

  function isFoldIconTarget(target) {
    return !!(target && target.closest &&
      target.closest(".codicon-folding-collapsed, .codicon-folding-expanded"));
  }

  // ── Context menu (double tap) ─────────────────────────────────────────────
  let lastTapTime = 0;
  const FOLD_TAP_COOLDOWN_MS = 350;
  let lastFoldTapTime = 0;

  // Separate from the cooldown above (which only stops our own context
  // menu from firing on top of a fold tap) — this stops the fold toggle
  // itself from firing twice per tap. On touch devices a single physical
  // tap can dispatch two "click" events in close succession (the real one
  // plus a synthetic/duplicate one Monaco's own click handler also picks
  // up), which visibly toggled the fold open-then-closed-then-open again.
  // Registered on the capture phase so it runs before Monaco's own
  // listener and can swallow the second click outright.
  const FOLD_CLICK_DEBOUNCE_MS = 400;
  let lastFoldClickTime = 0;

  function bindFoldClickDebounce() {
    document.addEventListener("click", (e) => {
      if (!isFoldIconTarget(e.target)) return;
      const now = Date.now();
      if (now - lastFoldClickTime < FOLD_CLICK_DEBOUNCE_MS) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      lastFoldClickTime = now;
    }, true);
  }

  function hideContextMenu() {
    const contextMenu = document.getElementById("context-menu");
    if (contextMenu) {
      contextMenu.classList.remove("visible");
      contextMenu.style.display = "none";
    }
  }

  function showContextMenu(x, y) {
    const contextMenu = document.getElementById("context-menu");
    if (!contextMenu) return;

    const menu = contextMenu.querySelector("#context-menu-items");
    if (!menu) return;

    contextMenu.style.display = "flex";

    const rect = contextMenu.getBoundingClientRect();
    const menuW = rect.width || 220;
    const menuH = rect.height || 50;
    const margin = 16;
    const screenW = window.innerWidth;
    const screenH = window.innerHeight;

    let left = x;
    let top = y;

    if (left + menuW + margin > screenW) {
      left = screenW - menuW - margin;
    }
    if (left < margin) {
      left = margin;
    }

    if (top + menuH + margin > screenH) {
      top = screenH - menuH - margin;
    }
    if (top < margin) {
      top = margin;
    }

    contextMenu.style.left = left + "px";
    contextMenu.style.top = top + "px";
    contextMenu.classList.add("visible");
  }

  function bindContextMenuGlobalListeners() {
    document.addEventListener("touchend", (e) => {
      const currentTime = Date.now();

      if (isFoldIconTarget(e.target)) {
        lastFoldTapTime = currentTime;
        lastTapTime = currentTime;
        return;
      }

      if (currentTime - lastFoldTapTime < FOLD_TAP_COOLDOWN_MS) {
        lastTapTime = currentTime;
        return;
      }

      const tapDelay = currentTime - lastTapTime;

      if (tapDelay < 300 && tapDelay > 0 && isInsideEditorSurface(e.target)) {
        e.preventDefault();
        const touch = e.changedTouches[0];
        hideSelectionHandles();
        showContextMenu(touch.clientX, touch.clientY);
      }

      lastTapTime = currentTime;
    });

    document.addEventListener("dblclick", (e) => {
      if (!isInsideEditorSurface(e.target) || isFoldIconTarget(e.target)) return;
      hideSelectionHandles();
      showContextMenu(e.clientX, e.clientY);
    });

    document.addEventListener("mousedown", (e) => {
      const contextMenu = document.getElementById("context-menu");
      if (contextMenu && contextMenu.classList.contains("visible")) {
        if (!contextMenu.contains(e.target)) {
          hideContextMenu();
        }
      }
    });

    document.addEventListener("touchstart", (e) => {
      const contextMenu = document.getElementById("context-menu");
      if (contextMenu && contextMenu.classList.contains("visible")) {
        if (!contextMenu.contains(e.target)) {
          hideContextMenu();
        }
      }
    });
  }

  // Every context-menu action binds on pointerdown with preventDefault,
  // not click — a plain click on a button blurs whatever was previously
  // focused (Monaco's hidden input) before the click fires, which is what
  // was dismissing the on-screen keyboard (and with it, the keyboard-
  // docked toolbar) after Select Bracket/Select All/Copy/Cut. Keeping the
  // default from ever firing, then explicitly refocusing the editor after
  // running the action, keeps the keyboard up through all of them.
  function bindContextMenuActions() {
    const copyBtn = document.getElementById("ctx-copy");
    copyBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorInstance?.trigger("contextmenu", "editor.action.clipboardCopyAction", null);
      editorInstance?.focus();
    });

    const cutBtn = document.getElementById("ctx-cut");
    cutBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorInstance?.trigger("contextmenu", "editor.action.clipboardCutAction", null);
      editorInstance?.focus();
    });

    const selectAllBtn = document.getElementById("ctx-select-all");
    selectAllBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      const scrollTop = editorInstance.getScrollTop();
      const scrollLeft = editorInstance.getScrollLeft();
      editorInstance.trigger("contextmenu", "editor.action.selectAll", null);
      editorInstance.setScrollPosition({ scrollTop, scrollLeft });
      editorInstance.focus();
    });

    const selectBracketBtn = document.getElementById("ctx-select-bracket");
    selectBracketBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      const model = editorInstance.getModel();
      if (!model) return;

      const selection = editorInstance.getSelection();
      if (!selection) return;

      const content = model.getValueInRange(selection);
      const firstChar = content.charAt(0);
      const lastChar = content.charAt(content.length - 1);

      const brackets = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };

      if (brackets[firstChar] && brackets[firstChar] === lastChar) {
        const newSelection = {
          startLineNumber: selection.startLineNumber,
          startColumn: selection.startColumn,
          endLineNumber: selection.endLineNumber,
          endColumn: selection.endColumn
        };
        editorInstance.setSelection(newSelection);
      } else {
        editorInstance.trigger("contextmenu", "editor.action.smartSelect.grow", null);
      }
      editorInstance.focus();
    });

    const deleteAllBtn = document.getElementById("ctx-delete-all");
    deleteAllBtn?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const model = editorInstance?.getModel();
      if (model) {
        const fullRange = model.getFullModelRange();
        editorInstance.pushUndoStop();
        editorInstance.executeEdits("delete-all", [{
          range: fullRange,
          text: ""
        }]);
        editorInstance.pushUndoStop();
        window.keyboardToolbar?.updateUndoRedo();
      }
      editorInstance?.focus();
    });
  }

  // ── Custom touch text-selection (long-press + drag handles) ─────────────
  const LONG_PRESS_SELECT_MS = 450;
  const TOUCH_MOVE_CANCEL_PX = 10;

  const AUTOSCROLL_EDGE_RATIO = 0.6;
  const AUTOSCROLL_COOLDOWN_MS = 90;
  let lastAutoscrollTime = 0;

  let longPressSelectTimer = null;
  let longPressStartX = 0, longPressStartY = 0;
  let longPressStartedInEditor = false;
  let touchSelectionActive = false;
  let activeSelectionHandle = null; // "start" | "end" | null while a handle is being dragged

  // ── Scroll lock while a handle/long-press drag is live ──────────────────
  let lockedScrollTop = null;
  let lockedScrollLeft = null;
  let allowScrollChange = false;

  function lockScrollForDrag() {
    if (!editorInstance) return;
    lockedScrollTop = editorInstance.getScrollTop();
    lockedScrollLeft = editorInstance.getScrollLeft();
  }

  function unlockScrollAfterDrag() {
    lockedScrollTop = null;
    lockedScrollLeft = null;
  }

  function autoscrollDuringDrag(deltaTop) {
    if (!editorInstance) return;
    allowScrollChange = true;
    editorInstance.setScrollTop(Math.max(0, editorInstance.getScrollTop() + deltaTop));
    lockedScrollTop = editorInstance.getScrollTop();
    lockedScrollLeft = editorInstance.getScrollLeft();
    allowScrollChange = false;
  }

  function bindDragScrollLock() {
    editorInstance?.onDidScrollChange(() => {
      if (lockedScrollTop === null || allowScrollChange || !editorInstance) return;
      const top = editorInstance.getScrollTop();
      const left = editorInstance.getScrollLeft();
      if (top !== lockedScrollTop || left !== lockedScrollLeft) {
        allowScrollChange = true;
        editorInstance.setScrollPosition({ scrollTop: lockedScrollTop, scrollLeft: lockedScrollLeft });
        allowScrollChange = false;
      }
    });
  }

  // ── Magnification bubble ─────────────────────────────────────────────────
  function showMagnifyBubble(x, y, text) {
    const bubble = document.getElementById("magnify-bubble");
    const textEl = document.getElementById("magnify-bubble-text");
    if (!bubble || !textEl) return;
    textEl.textContent = text;
    bubble.classList.add("visible");
    const rect = bubble.getBoundingClientRect();
    const bubbleH = rect.height || 54;
    bubble.style.left = x + "px";
    bubble.style.top = Math.max(8, y - bubbleH - 14) + "px";
  }

  function hideMagnifyBubble() {
    document.getElementById("magnify-bubble")?.classList.remove("visible");
  }

  function getEditorPositionFromPoint(clientX, clientY) {
    if (!editorInstance) return null;
    const target = editorInstance.getTargetAtClientPoint(clientX, clientY);
    if (!target || !target.position) return null;
    return target.position;
  }

  function getWordRangeAtPosition(position) {
    const model = editorInstance?.getModel();
    if (!model) return null;
    const word = model.getWordAtPosition(position);
    if (!word) return null;
    return {
      startLineNumber: position.lineNumber,
      startColumn: word.startColumn,
      endLineNumber: position.lineNumber,
      endColumn: word.endColumn
    };
  }

  function positionSelectionHandle(handleEl, x, y, lineHeight) {
    handleEl.style.left = x + "px";
    handleEl.style.top = y + "px";
    const stem = handleEl.querySelector(".selection-handle-stem");
    if (stem) stem.style.height = lineHeight + "px";
  }

  function updateSelectionHandles() {
    const startHandle = document.getElementById("selection-handle-start");
    const endHandle = document.getElementById("selection-handle-end");
    if (!startHandle || !endHandle || !editorInstance || !monacoInstance) return;

    const selection = editorInstance.getSelection();
    if (!selection || selection.isEmpty()) {
      hideSelectionHandles();
      return;
    }

    const toolbarH = 64;
    const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);

    const startPos = editorInstance.getScrolledVisiblePosition({
      lineNumber: selection.startLineNumber, column: selection.startColumn
    });
    const endPos = editorInstance.getScrolledVisiblePosition({
      lineNumber: selection.endLineNumber, column: selection.endColumn
    });

    if (!startPos || !endPos) { hideSelectionHandles(); return; }

    positionSelectionHandle(startHandle, startPos.left, toolbarH + startPos.top, lineHeight);
    positionSelectionHandle(endHandle, endPos.left, toolbarH + endPos.top, lineHeight);

    startHandle.classList.add("visible");
    endHandle.classList.add("visible");
    touchSelectionActive = true;
  }

  function hideSelectionHandles() {
    document.getElementById("selection-handle-start")?.classList.remove("visible");
    document.getElementById("selection-handle-end")?.classList.remove("visible");
    touchSelectionActive = false;
  }

  function showContextMenuForSelection() {
    if (!editorInstance || !monacoInstance) return;
    const selection = editorInstance.getSelection();
    if (!selection || selection.isEmpty()) return;

    const topLine = Math.min(selection.startLineNumber, selection.endLineNumber);
    const anchorCol = topLine === selection.startLineNumber ? selection.startColumn : selection.endColumn;
    const topPos = editorInstance.getScrolledVisiblePosition({ lineNumber: topLine, column: anchorCol });
    if (!topPos) return;

    const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
    showContextMenu(topPos.left, 64 + topPos.top - lineHeight - 26);
  }

  function bindSelectionHandleDrag(handleEl, isStart) {
    const knob = handleEl.querySelector(".selection-handle-knob");
    if (!knob) return;

    knob.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      activeSelectionHandle = isStart ? "start" : "end";
      hideContextMenu();
      lockScrollForDrag();
      try { knob.setPointerCapture(e.pointerId); } catch (err) {}

      let pendingX = e.clientX;
      let pendingY = e.clientY;
      let rafId = null;
      let lastAppliedKey = null;

      const applyFrame = () => {
        rafId = null;
        if (!editorInstance || !monacoInstance) return;

        const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
        const pos = getEditorPositionFromPoint(pendingX, pendingY - lineHeight);
        if (!pos) return;

        const key = pos.lineNumber + "," + pos.column;
        if (key === lastAppliedKey) return;
        lastAppliedKey = key;

        const current = editorInstance.getSelection();
        if (!current) return;

        const fixedEnd = activeSelectionHandle === "start"
          ? { lineNumber: current.endLineNumber, column: current.endColumn }
          : { lineNumber: current.startLineNumber, column: current.startColumn };

        const newSelection = activeSelectionHandle === "start"
          ? monacoInstance.Selection.fromPositions(pos, fixedEnd)
          : monacoInstance.Selection.fromPositions(fixedEnd, pos);

        editorInstance.setSelection(newSelection);

        if (lockedScrollTop !== null) {
          allowScrollChange = true;
          editorInstance.setScrollPosition({ scrollTop: lockedScrollTop, scrollLeft: lockedScrollLeft });
          allowScrollChange = false;
        }

        const visible = editorInstance.getScrolledVisiblePosition(pos);
        if (visible) {
          const editorHeight = editorInstance.getLayoutInfo().height;
          const edge = lineHeight * AUTOSCROLL_EDGE_RATIO;
          const now = Date.now();
          if (now - lastAutoscrollTime > AUTOSCROLL_COOLDOWN_MS) {
            if (visible.top < edge) {
              autoscrollDuringDrag(-lineHeight);
              lastAutoscrollTime = now;
            } else if (visible.top > editorHeight - edge) {
              autoscrollDuringDrag(lineHeight);
              lastAutoscrollTime = now;
            }
          }
        }

        updateSelectionHandles();

        const liveSelection = editorInstance.getSelection();
        const liveText = liveSelection ? editorInstance.getModel()?.getValueInRange(liveSelection) : "";
        showMagnifyBubble(pendingX, pendingY - lineHeight, liveText || "");
      };

      const scheduleFrame = () => {
        if (rafId === null) rafId = requestAnimationFrame(applyFrame);
      };

      const onMove = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        pendingX = ev.clientX;
        pendingY = ev.clientY;
        scheduleFrame();
      };

      const onUp = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        if (rafId !== null) cancelAnimationFrame(rafId);
        activeSelectionHandle = null;
        unlockScrollAfterDrag();
        hideMagnifyBubble();
        editorInstance?.focus();
        showContextMenuForSelection();
      };

      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    });
  }

  function bindLongPressSelection() {
    document.addEventListener("touchstart", (e) => {
      if (!isInsideEditorSurface(e.target) || e.target.closest(".selection-handle") || isFoldIconTarget(e.target)) {
        longPressStartedInEditor = false;
        return;
      }
      longPressStartedInEditor = true;
      const touch = e.touches[0];
      const touchId = touch.identifier;
      longPressStartX = touch.clientX;
      longPressStartY = touch.clientY;
      clearTimeout(longPressSelectTimer);
      longPressSelectTimer = setTimeout(() => {
        if (!longPressStartedInEditor || !editorInstance || !monacoInstance) return;
        const pos = getEditorPositionFromPoint(longPressStartX, longPressStartY);
        if (!pos) return;

        const range = getWordRangeAtPosition(pos);
        let anchor;
        if (range) {
          editorInstance.setSelection(range);
          anchor = { lineNumber: range.startLineNumber, column: range.startColumn };
        } else {
          editorInstance.setPosition(pos);
          anchor = pos;
        }
        editorInstance.focus();
        updateSelectionHandles();
        if (navigator.vibrate) navigator.vibrate(10);

        beginLongPressDrag(touchId, anchor);
      }, LONG_PRESS_SELECT_MS);
    }, { passive: true });

    document.addEventListener("touchmove", (e) => {
      if (!longPressStartedInEditor) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = Math.abs(touch.clientX - longPressStartX);
      const dy = Math.abs(touch.clientY - longPressStartY);
      if (dx > TOUCH_MOVE_CANCEL_PX || dy > TOUCH_MOVE_CANCEL_PX) {
        clearTimeout(longPressSelectTimer);
      }
    }, { passive: true });

    document.addEventListener("touchend", () => {
      clearTimeout(longPressSelectTimer);
      longPressStartedInEditor = false;
    });
  }

  function beginLongPressDrag(touchId, anchorPos) {
    let pendingX = null;
    let pendingY = null;
    let rafId = null;
    let lastKey = null;
    lockScrollForDrag();

    function applyFrame() {
      rafId = null;
      if (pendingX === null || !editorInstance || !monacoInstance) return;

      const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
      const pos = getEditorPositionFromPoint(pendingX, pendingY - lineHeight);
      if (!pos) return;

      const key = pos.lineNumber + "," + pos.column;
      if (key === lastKey) return;
      lastKey = key;

      editorInstance.setSelection(monacoInstance.Selection.fromPositions(anchorPos, pos));

      if (lockedScrollTop !== null) {
        allowScrollChange = true;
        editorInstance.setScrollPosition({ scrollTop: lockedScrollTop, scrollLeft: lockedScrollLeft });
        allowScrollChange = false;
      }

      const visible = editorInstance.getScrolledVisiblePosition(pos);
      if (visible) {
        const editorHeight = editorInstance.getLayoutInfo().height;
        const edge = lineHeight * AUTOSCROLL_EDGE_RATIO;
        const now = Date.now();
        if (now - lastAutoscrollTime > AUTOSCROLL_COOLDOWN_MS) {
          if (visible.top < edge) {
            autoscrollDuringDrag(-lineHeight);
            lastAutoscrollTime = now;
          } else if (visible.top > editorHeight - edge) {
            autoscrollDuringDrag(lineHeight);
            lastAutoscrollTime = now;
          }
        }
      }

      updateSelectionHandles();

      const liveSelection = editorInstance.getSelection();
      const liveText = liveSelection ? editorInstance.getModel()?.getValueInRange(liveSelection) : "";
      showMagnifyBubble(pendingX, pendingY - lineHeight, liveText || "");
    }

    function scheduleFrame() {
      if (rafId === null) rafId = requestAnimationFrame(applyFrame);
    }

    function findTouch(e) {
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === touchId) return e.changedTouches[i];
      }
      return null;
    }

    function onMove(e) {
      const touch = findTouch(e);
      if (!touch) return;
      pendingX = touch.clientX;
      pendingY = touch.clientY;
      e.preventDefault();
      scheduleFrame();
    }

    function onEnd(e) {
      const touch = findTouch(e);
      if (!touch) return;
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
      if (rafId !== null) cancelAnimationFrame(rafId);
      unlockScrollAfterDrag();
      hideMagnifyBubble();
      e.preventDefault();
      editorInstance?.focus();
      showContextMenuForSelection();
    }

    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: false });
    document.addEventListener("touchcancel", onEnd, { passive: false });
  }

  function bindSelectionHandles() {
    const startHandle = document.getElementById("selection-handle-start");
    const endHandle = document.getElementById("selection-handle-end");
    if (startHandle) bindSelectionHandleDrag(startHandle, true);
    if (endHandle) bindSelectionHandleDrag(endHandle, false);
    bindLongPressSelection();

    document.addEventListener("pointerdown", (e) => {
      if (!touchSelectionActive || activeSelectionHandle) return;
      if (e.target.closest(".selection-handle") || e.target.closest("#context-menu")) return;
      if (isInsideEditorSurface(e.target)) return;
      hideSelectionHandles();
    });
  }

  // ── Public API ───────────────────────────────────────────────────────────
  function onScrollChange() {
    if (touchSelectionActive) updateSelectionHandles();
  }

  function onSelectionChange() {
    if (activeSelectionHandle || !editorInstance) return;
    const sel = editorInstance.getSelection();
    if (sel && !sel.isEmpty()) updateSelectionHandles();
    else hideSelectionHandles();
  }

  function init(monaco, editor) {
    monacoInstance = monaco;
    editorInstance = editor;
    bindContextMenuGlobalListeners();
    bindContextMenuActions();
    bindSelectionHandles();
    bindDragScrollLock();
    bindFoldClickDebounce();
  }

  return {
    init,
    hideSelectionHandles,
    onScrollChange,
    onSelectionChange
  };
})();