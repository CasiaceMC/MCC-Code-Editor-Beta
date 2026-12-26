/*
 * Owns everything about touch-specific interaction with the Monaco editor
 * surface that isn't built into Monaco itself: the double-tap context menu
 * (Copy/Cut/Select All/Select Bracket/Delete), and the from-scratch
 * long-press-to-select-word + drag-to-extend text selection with its own
 * teardrop handles — Monaco never grew either of these for mobile.
 *
 * Exposed as window.touchInput with init(monacoInstance, editorInstance)
 * plus hideSelectionHandles() (used by files-panel.js whenever it's about
 * to steal focus, e.g. opening the Files panel or switching files),
 * isDragging() (used by keyboard-toolbar.js), and two hooks main.js's
 * createEditor() calls directly on the relevant Monaco events:
 * onScrollChange() and onSelectionChange().
 */

window.touchInput = (function () {
  const EDITOR_CONTAINER_ID = "editor-container";
  const TOP_BAR_HEIGHT = 64; // fixed toolbar (36px) + current-file bar (28px)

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

    if (left + menuW + margin > screenW) left = screenW - menuW - margin;
    if (left < margin) left = margin;

    if (top + menuH + margin > screenH) top = screenH - menuH - margin;
    if (top < margin) top = margin;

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
        openDoubleTap(touch.clientX, touch.clientY);
      }

      lastTapTime = currentTime;
    });

    document.addEventListener("dblclick", (e) => {
      if (!isInsideEditorSurface(e.target) || isFoldIconTarget(e.target)) return;
      openDoubleTap(e.clientX, e.clientY);
    });

    document.addEventListener("mousedown", (e) => {
      const contextMenu = document.getElementById("context-menu");
      if (contextMenu && contextMenu.classList.contains("visible") && !contextMenu.contains(e.target)) {
        hideContextMenu();
      }
    });

    document.addEventListener("touchstart", (e) => {
      const contextMenu = document.getElementById("context-menu");
      if (contextMenu && contextMenu.classList.contains("visible") && !contextMenu.contains(e.target)) {
        hideContextMenu();
      }
    });
  }

  function bindContextMenuActions() {
    document.getElementById("ctx-copy")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorInstance?.trigger("contextmenu", "editor.action.clipboardCopyAction", null);
      editorInstance?.focus();
    });

    document.getElementById("ctx-cut")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorInstance?.trigger("contextmenu", "editor.action.clipboardCutAction", null);
      editorInstance?.focus();
    });

    document.getElementById("ctx-select-all")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance) return;
      const scrollTop = editorInstance.getScrollTop();
      const scrollLeft = editorInstance.getScrollLeft();
      editorInstance.trigger("contextmenu", "editor.action.selectAll", null);
      editorInstance.setScrollPosition({ scrollTop, scrollLeft });
      editorInstance.focus();
    });

    // Grows the current selection to the next enclosing syntax block
    // (e.g. the contents of the surrounding brackets/quotes, then the
    // brackets themselves, then outward again on each further tap).
    document.getElementById("ctx-select-bracket")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!editorInstance || !editorInstance.getModel()) return;
      editorInstance.trigger("contextmenu", "editor.action.smartSelect.grow", null);
      editorInstance.focus();
    });

    document.getElementById("ctx-delete-all")?.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const model = editorInstance?.getModel();
      if (model) {
        editorInstance.pushUndoStop();
        editorInstance.executeEdits("delete-all", [{
          range: model.getFullModelRange(),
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

  let longPressSelectTimer = null;
  let longPressStartX = 0, longPressStartY = 0;
  let longPressStartedInEditor = false;
  let touchSelectionActive = false;
  let activeSelectionHandle = null; // "start" | "end" | null while a handle is being dragged

  // ── Scroll lock while a handle/long-press drag is live ──────────────────
  let lockedScrollTop = null;
  let lockedScrollLeft = null;
  let allowScrollChange = false;

  let dragActive = false;
  let autoscrollRaf = null;
  let autoscrollPointX = null;
  let autoscrollPointY = null;
  let applyDragSelectionAt = () => {};

  function isDragging() {
    return dragActive;
  }

  function autoscrollTick() {
    autoscrollRaf = null;
    if (!dragActive || !editorInstance || !monacoInstance) return;

    if (autoscrollPointY === null) {
      autoscrollRaf = requestAnimationFrame(autoscrollTick);
      return;
    }

    const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
    const zone = lineHeight * 1.5;
    const maxStep = lineHeight * 0.25;
    const bottomEdge = window.keyboardToolbar?.getVisibleBottom?.() ?? window.innerHeight;
    const topEdge = TOP_BAR_HEIGHT;
    const selectionY = autoscrollPointY - lineHeight;

    let delta = 0;
    if (selectionY > bottomEdge - zone) {
      const model = editorInstance.getModel();
      const lastPos = model && editorInstance.getScrolledVisiblePosition({
        lineNumber: model.getLineCount(), column: 1
      });
      const lastLineBottom = lastPos ? TOP_BAR_HEIGHT + lastPos.top + lineHeight : Infinity;
      if (lastLineBottom > bottomEdge) {
        const depth = Math.min(1, (selectionY - (bottomEdge - zone)) / zone);
        delta = Math.max(0.5, depth * maxStep);
      }
    } else if (selectionY < topEdge + zone) {
      const depth = Math.min(1, ((topEdge + zone) - selectionY) / zone);
      delta = -Math.max(0.5, depth * maxStep);
    }

    if (delta !== 0) {
      const before = editorInstance.getScrollTop();
      autoscrollDuringDrag(delta);
      if (editorInstance.getScrollTop() !== before) {
        const pos = getEditorPositionFromPoint(autoscrollPointX, selectionY);
        if (pos) applyDragSelectionAt(pos);
      }
    }

    autoscrollRaf = requestAnimationFrame(autoscrollTick);
  }

  function forceStopDrag() {
    if (!dragActive) return;
    stopAutoscroll();
    unlockScrollAfterDrag();
    hideMagnifyBubble();
    activeSelectionHandle = null;
  }

  ["touchend", "touchcancel", "pointerup", "pointercancel"].forEach((type) => {
    document.addEventListener(type, forceStopDrag, true);
  });
  window.addEventListener("blur", forceStopDrag);

  function startAutoscroll(applyFn) {
    dragActive = true;
    applyDragSelectionAt = applyFn;
    if (autoscrollRaf === null) autoscrollRaf = requestAnimationFrame(autoscrollTick);
  }

  function updateAutoscrollPoint(x, y) {
    autoscrollPointX = x;
    autoscrollPointY = y;
  }

  function stopAutoscroll() {
    dragActive = false;
    autoscrollPointX = null;
    autoscrollPointY = null;
    applyDragSelectionAt = () => {};
    if (autoscrollRaf !== null) cancelAnimationFrame(autoscrollRaf);
    autoscrollRaf = null;
    window.keyboardToolbar?.refreshLayout?.();
  }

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

    const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);

    const startPos = editorInstance.getScrolledVisiblePosition({
      lineNumber: selection.startLineNumber, column: selection.startColumn
    });
    const endPos = editorInstance.getScrolledVisiblePosition({
      lineNumber: selection.endLineNumber, column: selection.endColumn
    });

    if (!startPos || !endPos) { hideSelectionHandles(); return; }

    positionSelectionHandle(startHandle, startPos.left, TOP_BAR_HEIGHT + startPos.top, lineHeight);
    positionSelectionHandle(endHandle, endPos.left, TOP_BAR_HEIGHT + endPos.top, lineHeight);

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
    showContextMenu(topPos.left, TOP_BAR_HEIGHT + topPos.top - lineHeight - 26);
  }

  // Shared by both drag paths (handle drag and long-press drag): applies
  // the new selection, re-pins the scroll position so the view doesn't
  // jump while dragging, then refreshes the handles and the magnify
  // bubble that follows the finger.
  function commitDragSelection(selection, pointX, pointY) {
    editorInstance.setSelection(selection);

    if (lockedScrollTop !== null) {
      allowScrollChange = true;
      editorInstance.setScrollPosition({ scrollTop: lockedScrollTop, scrollLeft: lockedScrollLeft });
      allowScrollChange = false;
    }

    updateSelectionHandles();

    const liveSelection = editorInstance.getSelection();
    const liveText = liveSelection ? editorInstance.getModel()?.getValueInRange(liveSelection) : "";
    const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
    showMagnifyBubble(pointX, pointY - lineHeight, liveText || "");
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

      const applyAt = (pos) => {
        const current = editorInstance.getSelection();
        if (!current) return;

        const fixedEnd = activeSelectionHandle === "start"
          ? { lineNumber: current.endLineNumber, column: current.endColumn }
          : { lineNumber: current.startLineNumber, column: current.startColumn };

        const newSelection = activeSelectionHandle === "start"
          ? monacoInstance.Selection.fromPositions(pos, fixedEnd)
          : monacoInstance.Selection.fromPositions(fixedEnd, pos);

        commitDragSelection(newSelection, pendingX, pendingY);
      };

      startAutoscroll(applyAt);
      updateAutoscrollPoint(pendingX, pendingY);

      const applyFrame = () => {
        rafId = null;
        if (!editorInstance || !monacoInstance) return;

        const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
        const pos = getEditorPositionFromPoint(pendingX, pendingY - lineHeight);
        if (!pos) return;

        const key = pos.lineNumber + "," + pos.column;
        if (key === lastAppliedKey) return;
        lastAppliedKey = key;

        applyAt(pos);
      };

      const scheduleFrame = () => {
        if (rafId === null) rafId = requestAnimationFrame(applyFrame);
      };

      const onMove = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        pendingX = ev.clientX;
        pendingY = ev.clientY;
        updateAutoscrollPoint(pendingX, pendingY);
        scheduleFrame();
      };

      const onUp = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        if (rafId !== null) cancelAnimationFrame(rafId);
        stopAutoscroll();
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

    function applyAt(pos) {
      commitDragSelection(monacoInstance.Selection.fromPositions(anchorPos, pos), pendingX, pendingY);
    }

    startAutoscroll(applyAt);

    function applyFrame() {
      rafId = null;
      if (pendingX === null || !editorInstance || !monacoInstance) return;

      const lineHeight = editorInstance.getOption(monacoInstance.editor.EditorOption.lineHeight);
      const pos = getEditorPositionFromPoint(pendingX, pendingY - lineHeight);
      if (!pos) return;

      const key = pos.lineNumber + "," + pos.column;
      if (key === lastKey) return;
      lastKey = key;

      applyAt(pos);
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
      updateAutoscrollPoint(pendingX, pendingY);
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
      stopAutoscroll();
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

  // ── Double tap: select word, menu above, info panel below ───────────────
  let infoPanel = null;
  let infoRange = null;
  let infoToken = 0;

  function closeInfoPanel() {
    infoToken++;
    infoRange = null;
    if (infoPanel) infoPanel.style.display = "none";
  }

  function openDoubleTap(x, y) {
    closeInfoPanel();
    const pos = getEditorPositionFromPoint(x, y);
    const range = pos && getWordRangeAtPosition(pos);
    if (!range) {
      hideSelectionHandles();
      showContextMenu(x, y);
      return;
    }

    editorInstance.setSelection(range);
    editorInstance.focus();
    updateSelectionHandles();

    const start = editorInstance.getScrolledVisiblePosition({
      lineNumber: range.startLineNumber, column: range.startColumn
    });
    const menu = document.getElementById("context-menu");
    if (!start || !menu) return;

    menu.style.display = "flex";
    const menuH = menu.offsetHeight;
    const lineTop = TOP_BAR_HEIGHT + start.top;
    const handleBottom = lineTop + start.height + 16;

    let menuTop = lineTop - menuH - 8;
    let panelTop = handleBottom + 8;
    if (menuTop < TOP_BAR_HEIGHT) {
      menuTop = handleBottom + 14;
      panelTop = menuTop + menuH + 6;
    }
    showContextMenu(start.left, menuTop);
    loadInfo(range, pos, panelTop);
  }

  async function loadInfo(range, pos, panelTop) {
    const model = editorInstance.getModel();
    const token = ++infoToken;
    const language = model.getLanguageId();
    const uri = model.uri.toString();
    let code = "";
    let text = "";

    try {
      if (language === "javascript") {
        const access = await monacoInstance.languages.typescript.getJavaScriptWorker();
        const client = await access(model.uri);
        const offset = model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn });
        const info = await client.getQuickInfoAtPosition(uri, offset);
        if (info) {
          const join = (parts) => Array.isArray(parts) ? parts.map((p) => p.text).join("") : (parts || "");
          code = join(info.displayParts);
          const tags = (info.tags || []).map((t) => "@" + t.name + " " + join(t.text));
          text = [join(info.documentation)].concat(tags).filter(Boolean).join("\n");
        }
      } else if (language === "json") {
        const api = monacoInstance.json?.getWorker ? monacoInstance.json : monacoInstance.languages.json;
        const access = await api.getWorker();
        const client = await access(model.uri);
        const hover = await client.doHover(uri, { line: pos.lineNumber - 1, character: pos.column - 1 });
        if (hover) {
          text = [].concat(hover.contents)
            .map((c) => typeof c === "string" ? c : c.value)
            .join("\n")
            .replace(/\\([\\`*_{}\[\]()#+\-.!<>])/g, "$1")
            .trim();
        }
      }

      if (!code && !text) return;
      const html = code ? await monacoInstance.editor.colorize(code, language, {}) : "";
      if (token !== infoToken) return;

      infoPanel.innerHTML = "";
      if (html) {
        const codeEl = document.createElement("div");
        codeEl.className = "info-panel-code";
        codeEl.innerHTML = html;
        infoPanel.appendChild(codeEl);
      }
      if (text) {
        const textEl = document.createElement("div");
        textEl.className = "info-panel-text";
        textEl.textContent = text;
        infoPanel.appendChild(textEl);
      }

      infoRange = range;
      infoPanel.style.top = panelTop + "px";
      infoPanel.style.display = "block";
      infoPanel.scrollTop = 0;
      infoPanel.scrollLeft = 0;
      fitInfoPanel();
    } catch (err) {
      console.warn("Info panel failed", err);
    }
  }

  function fitInfoPanel() {
    if (!infoRange) return;
    const bottom = window.keyboardToolbar?.getVisibleBottom?.() ?? window.innerHeight;
    const space = bottom - parseFloat(infoPanel.style.top) - 6;
    infoPanel.style.maxHeight = Math.max(48, Math.min(space, 220)) + "px";
  }

  function bindInfoPanel() {
    infoPanel = document.createElement("div");
    infoPanel.id = "info-panel";
    document.body.appendChild(infoPanel);

    // Keep touches inside from closing things or dropping the keyboard
    ["pointerdown", "mousedown", "touchstart", "touchend", "click"].forEach((type) => {
      infoPanel.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === "pointerdown" || type === "mousedown") e.preventDefault();
      }, { passive: false });
    });

    document.addEventListener("pointerdown", (e) => {
      if (!infoPanel.contains(e.target)) closeInfoPanel();
    }, true);

    editorInstance.onDidScrollChange((e) => {
      if (e.scrollTopChanged || e.scrollLeftChanged) closeInfoPanel();
    });
    editorInstance.onKeyDown(closeInfoPanel);
    editorInstance.onDidChangeModelContent(closeInfoPanel);
    editorInstance.onDidChangeModel(closeInfoPanel);
    editorInstance.onDidChangeCursorSelection((e) => {
      if (infoRange && !e.selection.equalsRange(infoRange)) closeInfoPanel();
    });

    window.visualViewport?.addEventListener("resize", () => requestAnimationFrame(fitInfoPanel));
  }

  // ── Tapping moves the cursor but never the view ─────────────────────────
  function bindTapViewLock() {
    let saved = null;
    let lockUntil = 0;

    const release = () => { lockUntil = 0; };

    const restore = () => {
      if (Date.now() > lockUntil || !saved || dragActive) return;
      if (editorInstance.getScrollTop() !== saved.scrollTop || editorInstance.getScrollLeft() !== saved.scrollLeft) {
        editorInstance.setScrollPosition(saved);
      }
    };

    document.addEventListener("pointerdown", (e) => {
      release();
      saved = isInsideEditorSurface(e.target)
        ? { scrollTop: editorInstance.getScrollTop(), scrollLeft: editorInstance.getScrollLeft() }
        : null;
    }, true);

    editorInstance.onDidChangeCursorPosition((e) => {
      if (e.source !== "mouse" || !saved) return;
      lockUntil = Date.now() + 300;
      requestAnimationFrame(restore);
    });

    editorInstance.onDidScrollChange(restore);
    editorInstance.onKeyDown(release);
    editorInstance.onDidChangeModelContent(release);
    editorInstance.onDidChangeModel(release);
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
    bindInfoPanel();
    bindTapViewLock();
  }

  return {
    init,
    hideSelectionHandles,
    onScrollChange,
    onSelectionChange,
    isDragging
  };
})();
