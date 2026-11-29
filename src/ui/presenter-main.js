// Presenter view entry. Loaded via presenter.js barrel from presenter.html.
// This file is a thin orchestrator — all subsystem logic lives under
// ./modules/ and is composed here via factory functions.

import {
  readConfig,
  loadDocument,
  loadNotes,
  renderPage,
  cancelRender,
  clampSlide,
} from "./modules/pdf-render.js";
import { createTimer } from "./modules/timer.js";
import { createNotesEditor } from "./modules/notes-editor.js";
import { wireImportExport } from "./modules/import-export.js";
import { createRecordingDialog } from "./modules/recording-dialog.js";
import { createRecorder } from "./modules/recording.js";
import { createResizableLayout } from "./modules/resizable-layout.js";
import { createConsoleScale } from "./modules/console-scale.js";
import { createGridView } from "./modules/grid-view.js";
import { createWebSocketTransport } from "./modules/websocket.js";
import { createOverlay } from "./modules/overlay.js";
import { createLinkLayer } from "./modules/link-layer.js";
import { readSlideDurations } from "./modules/slide-duration.js";
import { createSlideViewport } from "./modules/slide-viewport.js";
import { createUpdateButton } from "./modules/update-check.js";
import { createAnnotationStore, readPageLabels } from "./modules/annotations.js";

export async function initPresenter() {
  const config = readConfig();
  const pdf = await loadDocument(config.pdfUrl);
  const total = pdf.numPages;
  const slideDurations = await readSlideDurations(pdf);
  const pageLabels = await readPageLabels(pdf);
  const notesFile = await loadNotes(config.notesUrl);
  const notes = (notesFile && notesFile.notes) || {};

  const currentCanvas = document.getElementById("current-canvas");
  const nextCanvas = document.getElementById("next-canvas");
  const currentContainer = currentCanvas?.closest(".canvas-wrap");
  const nextContainer = nextCanvas?.closest(".canvas-wrap");
  const notesBody = document.getElementById("notes-body");
  const notesStatus = document.getElementById("notes-status");
  const notesHint = document.getElementById("notes-hint");
  const counter = document.getElementById("counter");
  const timerEl = document.getElementById("timer");
  const pdfNameEl = document.getElementById("pdf-name");
  const gridBtn = document.getElementById("grid-btn");
  const linkLayerEl = document.getElementById("link-layer");
  const overlayCanvas = document.getElementById("overlay-layer");
  const notesPanel = document.getElementById("notes-panel");
  const notesToggle = document.getElementById("toggle-notes");
  const leftColumn = document.querySelector(".col-left");

  if (pdfNameEl && config.pdfName) {
    pdfNameEl.textContent = config.pdfName;
    pdfNameEl.title = config.pdfName;
  }

  createUpdateButton(document.getElementById("update-btn"), {
    reloadUrl: config.listUrl ?? window.location.href,
  });

  // Show "back to list" button when launched from directory mode
  if (config.listUrl) {
    const backBtn = document.getElementById("back-to-list");
    if (backBtn) {
      backBtn.href = config.listUrl;
      backBtn.classList.remove("hidden");
    }
    const stopButton = document.getElementById("stop-presenting");
    stopButton?.classList.remove("hidden");
    stopButton?.addEventListener("click", async () => {
      if (!window.confirm("Stop presenting? Audience screens show the waiting page and close.")) return;
      stopButton.disabled = true;
      try {
        await editor.flushPending();
        const response = await fetch("/api/stop-presenting", { method: "POST" });
        if (!response.ok) throw new Error(await response.text());
        window.location.href = config.listUrl;
      } catch (err) {
        stopButton.disabled = false;
        alert(`Could not stop presenting: ${err.message}`);
      }
    });
  }

  // "Audience" button — open audience view in new tab
  document.getElementById("open-audience")?.addEventListener("click", () => {
    const base = window.location.href.replace(/\/presenter\/?$/, "/");
    window.open(base, "_blank");
  });

  const socket = createWebSocketTransport("presenter");
  const annotations = createAnnotationStore({ labels: pageLabels });
  let selectedTool = "link";
  let penColor = "#2563eb";
  let highlightColor = "#facc15";
  let laserColor = "#2563eb";
  let overlay;
  let linkLayer;
  let transitionTimer = null;
  let notesHidden = true;

  function scheduleTransition() {
    if (transitionTimer !== null) window.clearTimeout(transitionTimer);
    transitionTimer = null;
    const seconds = slideDurations[currentSlide - 1];
    if (
      currentSlide >= total ||
      frozen ||
      blackedOut ||
      typeof seconds !== "number"
    ) {
      return;
    }
    transitionTimer = window.setTimeout(() => {
      transitionTimer = null;
      show(currentSlide + 1);
    }, seconds * 1000);
  }
  let currentSlide = 1;
  let frozen = false;
  let blackedOut = false;

  const editor = createNotesEditor({
    notesBody,
    statusEl: notesStatus,
    hintEl: notesHint,
    notesCache: notes,
    getCurrentSlide: () => currentSlide,
  });

  async function show(n, { remote = false } = {}) {
    const target = clampSlide(n, total);
    const slideChanged = target !== currentSlide;
    await editor.flushPending();
    currentSlide = target;
    counter.textContent = `${currentSlide} / ${total}`;
    editor.loadForSlide(currentSlide);
    if (slideChanged) {
      recorder.onSlideChanged(currentSlide);
      timer.resetSlide();
    }
    await Promise.all([
      renderPage(pdf, currentSlide, currentCanvas, currentContainer),
      currentSlide < total
        ? renderPage(pdf, currentSlide + 1, nextCanvas, nextContainer)
        : clearNext(),
    ]);
    await linkLayer?.render(currentSlide);
    slideViewport.reset();
    // A remote request that had to be clamped (e.g. from an audience still on
    // a longer PDF) is corrected so the server agrees with what is shown.
    if (!remote || target !== n) socket.send({ type: "slide", slide: currentSlide });
    overlay?.resize();
    scheduleTransition();
  }

  overlay = createOverlay({
    canvas: currentCanvas,
    overlay: overlayCanvas,
    interactive: true,
    getTool: () => selectedTool,
    getPenColor: () => penColor,
    getHighlightColor: () => highlightColor,
    // Visible ink may live on other pages (label / all modes); new ink is
    // stored on the current page, erasing goes to the page that owns it.
    getStrokes: () => annotations.visible(currentSlide),
    onStroke: (stroke) => {
      annotations.upsert(currentSlide, stroke);
      overlay.redraw();
      socket.send({ type: "stroke", ...stroke, slide: currentSlide });
    },
    onErase: (id) => {
      for (const [slide, ids] of annotations.groupByPage([id], currentSlide)) {
        annotations.remove(slide, ids);
        socket.send({ type: "erase-stroke", slide, id });
      }
      overlay.redraw();
    },
    onLaser: (point) => {
      const message = { ...point, color: laserColor };
      overlay.setLaser(message);
      socket.send({ type: "cursor", ...message });
    },
    onScribbleErase: (scribbleId, targetIds) => {
      const groups = annotations.groupByPage([...targetIds, scribbleId], currentSlide);
      for (const [slide, ids] of groups) {
        socket.send({ type: "erase-strokes", slide, ids });
        flashAndRemove(slide, ids);
      }
    },
    onStrokeEnd: () => {
      if (pendingRemoteSlide === null) return;
      const slide = pendingRemoteSlide;
      pendingRemoteSlide = null;
      followRemoteSlide(slide);
    },
  });

  // Audience slide changes wait until the stroke being drawn is finished,
  // so the rest of it does not land on the next slide.
  let pendingRemoteSlide = null;
  function followRemoteSlide(slide) {
    if (overlay.isDrawing()) pendingRemoteSlide = slide;
    else if (slide !== currentSlide) show(slide, { remote: true });
  }

  // Glow first so it is clear what goes away, then drop the strokes.
  const flashing = new Set();
  function flashAndRemove(slide, ids) {
    const fresh = ids.filter((id) => !flashing.has(`${slide}:${id}`));
    if (fresh.length === 0) return;
    for (const id of fresh) flashing.add(`${slide}:${id}`);
    const remove = () => {
      const gone = new Set(fresh);
      for (const id of fresh) flashing.delete(`${slide}:${id}`);
      annotations.remove(slide, [...gone]);
    };
    if (annotations.isVisible(slide, currentSlide)) overlay.flash(fresh, remove);
    else remove();
  }

  // Ink mode: the server is authoritative, buttons follow its echo/snapshot.
  const modeButtons = [...document.querySelectorAll("[data-annotation-mode]")];
  function setAnnotationMode(mode) {
    if (annotations.setMode(mode)) overlay.redraw();
    for (const button of modeButtons) {
      const active = button.dataset.annotationMode === annotations.mode();
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }
  for (const button of modeButtons) {
    button.addEventListener("click", () => {
      socket.send({ type: "annotation-mode", value: button.dataset.annotationMode });
    });
  }
  setAnnotationMode(annotations.mode());

  const audienceNavToggle = document.getElementById("audience-nav-toggle");
  audienceNavToggle?.addEventListener("change", () => {
    socket.send({ type: "audience-nav", value: audienceNavToggle.checked });
  });

  linkLayer = createLinkLayer({
    pdf,
    canvas: currentCanvas,
    layer: linkLayerEl,
    onNavigate: (slide) => show(slide),
  });

  const slideViewport = createSlideViewport({
    viewport: currentContainer,
    content: currentCanvas.closest(".slide-stack"),
    canPan: () => selectedTool === "link",
    onSwipe: (direction) => show(currentSlide + direction),
    onChange: ({ scale, offsetX, offsetY }) => {
      // Zoom is by wheel or pinch on the slide; the chip only shows the
      // level while zoomed and resets it on click.
      const zoomReset = document.getElementById("zoom-reset");
      if (zoomReset) {
        zoomReset.textContent = `${Math.round(scale * 100)}%`;
        zoomReset.classList.toggle("hidden", scale <= 1.001);
      }
      socket.send({ type: "viewport", scale, offsetX, offsetY });
    },
  });

  document.getElementById("prev-slide")?.addEventListener("click", () => show(currentSlide - 1));
  document.getElementById("next-slide")?.addEventListener("click", () => show(currentSlide + 1));
  document.getElementById("zoom-reset")?.addEventListener("click", slideViewport.reset);
  // The toggle sits in the slide's title bar, away from where the palm rests
  // while annotating.
  function toggleNotes() {
    notesHidden = !notesHidden;
    notesPanel?.classList.toggle("notes-hidden", notesHidden);
    leftColumn?.classList.toggle("notes-collapsed", notesHidden);
    notesPanel?.setAttribute("aria-hidden", String(notesHidden));
    notesToggle.setAttribute("aria-expanded", String(!notesHidden));
    notesToggle.title = notesHidden ? "Show speaker notes" : "Hide speaker notes";
    notesToggle.setAttribute("aria-label", notesToggle.title);
    notesToggle.title += " (N)";
    slideViewport.resize();
    overlay.resize();
  }
  notesToggle?.addEventListener("click", toggleNotes);

  // The colour buttons are the tools: one tap picks pen or laser and its
  // colour. Pen and laser remember their colours separately.
  const toolButtons = [...document.querySelectorAll("[data-tool]")];
  for (const button of toolButtons) {
    button.addEventListener("click", () => {
      selectedTool = button.dataset.tool;
      const color = button.dataset.color;
      if (color && selectedTool === "pen") penColor = color;
      if (color && selectedTool === "laser") laserColor = color;
      if (color && selectedTool === "highlighter") highlightColor = color;
      for (const candidate of toolButtons) {
        const active = candidate === button;
        candidate.classList.toggle("active", active);
        candidate.setAttribute("aria-pressed", String(active));
      }
      overlay.setInteractive(selectedTool !== "link");
      linkLayerEl?.classList.toggle("active", selectedTool === "link");
    });
  }

  // Settings popover (native popover: Esc and outside taps close it). It
  // lives in the top layer, positioned next to its button.
  const settingsBtn = document.getElementById("settings-btn");
  const settingsPopover = document.getElementById("settings-popover");
  function placeSettings() {
    if (!settingsBtn || !settingsPopover) return;
    const margin = 8;
    const anchor = settingsBtn.getBoundingClientRect();
    const box = settingsPopover.getBoundingClientRect();
    const left = Math.min(
      Math.max(margin, anchor.right - box.width),
      window.innerWidth - box.width - margin,
    );
    const below = anchor.bottom + 6;
    const top = below + box.height <= window.innerHeight - margin
      ? below
      : Math.max(margin, anchor.top - 6 - box.height);
    settingsPopover.style.left = `${left}px`;
    settingsPopover.style.top = `${top}px`;
  }
  settingsPopover?.addEventListener("toggle", (ev) => {
    const open = ev.newState === "open";
    settingsBtn?.setAttribute("aria-expanded", String(open));
    settingsBtn?.classList.toggle("active", open);
    if (open) placeSettings();
  });
  window.addEventListener("resize", () => {
    if (settingsPopover?.matches(":popover-open")) placeSettings();
  });
  linkLayerEl?.classList.add("active");

  socket.onMessage((msg) => {
    if (msg.type === "snapshot") {
      annotations.load(msg.strokes);
      setAnnotationMode(msg.annotationMode);
      overlay.redraw();
      if (audienceNavToggle) audienceNavToggle.checked = msg.audienceNav !== false;
      // A reloaded presenter picks up freeze/black instead of fighting them.
      frozen = !!msg.frozen;
      blackedOut = !!msg.black;
      syncToggleButtons();
    } else if (msg.type === "annotation-mode") {
      setAnnotationMode(msg.value);
    } else if (msg.type === "audience-nav") {
      if (audienceNavToggle) audienceNavToggle.checked = !!msg.value;
    } else if (msg.type === "slide" && msg.by === "audience") {
      followRemoteSlide(msg.slide);
    } else if (msg.type === "erase-strokes" && msg.slide && Array.isArray(msg.ids)) {
      flashAndRemove(msg.slide, msg.ids);
    } else if (msg.type === "stroke" && msg.slide && msg.id) {
      annotations.upsert(msg.slide, msg);
      if (annotations.isVisible(msg.slide, currentSlide)) overlay.redraw();
    } else if (msg.type === "erase-stroke" && msg.slide && msg.id) {
      annotations.remove(msg.slide, [msg.id]);
      if (annotations.isVisible(msg.slide, currentSlide)) overlay.redraw();
    } else if (msg.type === "clear-slide" && msg.slide) {
      annotations.clear(msg.slide);
      if (annotations.isVisible(msg.slide, currentSlide)) overlay.redraw();
    } else if (msg.type === "viewport") {
      slideViewport.setState(msg);
    }
  });

  function clearNext() {
    cancelRender(nextCanvas);
    const ctx = nextCanvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
  }

  // ---- Import / export ----
  wireImportExport({
    exportBtn: document.getElementById("export-notes"),
    loadBtn: document.getElementById("load-notes"),
    loadInput: document.getElementById("load-notes-input"),
    statusEl: document.getElementById("notes-action-status"),
    config,
    notesCache: notes,
    flushPending: editor.flushPending,
    onLoaded: () => editor.loadForSlide(currentSlide),
  });

  // ---- Audio recording ----
  const dialog = createRecordingDialog({
    dialogEl: document.getElementById("record-dialog"),
    fileEl: document.getElementById("record-dialog-file"),
    rangeEl: document.getElementById("record-dialog-range"),
    durationEl: document.getElementById("record-dialog-duration"),
    sizeEl: document.getElementById("record-dialog-size"),
    segmentsEl: document.getElementById("record-dialog-segments"),
    errorEl: document.getElementById("record-dialog-error"),
    saveBtn: document.getElementById("record-dialog-save"),
    abandonBtn: document.getElementById("record-dialog-abandon"),
  });

  const recorder = createRecorder({
    config,
    getCurrentSlide: () => currentSlide,
    dialog,
    startBtn: document.getElementById("record-start"),
    pauseBtn: document.getElementById("record-pause"),
    stopBtn: document.getElementById("record-stop"),
    elapsedEl: document.getElementById("record-elapsed"),
    labelEl: document.getElementById("record-label"),
    indicatorEl: document.getElementById("record-indicator"),
  });

  const freezeBtn = document.getElementById("freeze-btn");
  const blackBtn = document.getElementById("black-btn");
  function syncToggleButtons() {
    freezeBtn?.classList.toggle("active", frozen);
    freezeBtn?.setAttribute("aria-pressed", String(frozen));
    blackBtn?.classList.toggle("active", blackedOut);
    blackBtn?.setAttribute("aria-pressed", String(blackedOut));
  }
  freezeBtn?.addEventListener("click", () => toggleFreeze());
  blackBtn?.addEventListener("click", () => toggleBlack());

  function toggleFreeze() {
    frozen = !frozen;
    syncToggleButtons();
    if (frozen) {
      if (transitionTimer !== null) window.clearTimeout(transitionTimer);
      transitionTimer = null;
    }
    socket.send({ type: "freeze", value: frozen });
    if (!frozen) scheduleTransition();
  }

  function toggleBlack() {
    blackedOut = !blackedOut;
    syncToggleButtons();
    if (blackedOut) {
      if (transitionTimer !== null) window.clearTimeout(transitionTimer);
      transitionTimer = null;
    }
    socket.send({ type: "black", value: blackedOut });
    if (!blackedOut) scheduleTransition();
  }

  // A button clicked with mouse/touch/pen gives focus back, so clicker and
  // arrow keys keep driving slides. Keyboard users (detail === 0) keep focus.
  document.addEventListener("click", (ev) => {
    const control = ev.target.closest?.("button, a.btn");
    if (control && ev.detail > 0 && !control.closest(".modal, .grid-overlay")) control.blur();
  });

  window.addEventListener("keydown", (ev) => {
    // When the notes editor is focused, let keys behave normally — but give
    // Escape as an explicit way to leave the editor and return to slide nav.
    if (editor.isFocused()) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        notesBody.blur();
      }
      return;
    }
    // Grid view owns the keyboard while open (arrows / Enter / Esc).
    if (gridView.isOpen()) return;
    // Leave typing and keyboard-operated controls alone: Space/Enter on a
    // focused button press it, arrows move a focused divider.
    const focused = document.activeElement;
    if (focused?.matches?.("input, select, textarea, [contenteditable]")) return;
    if ((ev.key === " " || ev.key === "Enter") && focused?.matches?.("button, a, [role=separator]")) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    // Up/Down too: some clickers send those instead of Left/Right.
    if (
      ev.key === "ArrowRight" ||
      ev.key === "ArrowDown" ||
      ev.key === "PageDown" ||
      ev.key === " "
    ) {
      ev.preventDefault();
      show(currentSlide + 1);
    } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp" || ev.key === "PageUp") {
      ev.preventDefault();
      show(currentSlide - 1);
    } else if (ev.key === "Home") {
      show(1);
    } else if (ev.key === "End") {
      show(total);
    } else if (ev.key === "f" || ev.key === "F") {
      toggleFreeze();
    } else if (ev.key === "b" || ev.key === "B") {
      toggleBlack();
    } else if (ev.key === "r" || ev.key === "R") {
      timer.reset();
    } else if (ev.key === "n" || ev.key === "N") {
      toggleNotes();
    } else if (ev.key === "+" || ev.key === "=") {
      slideViewport.zoomIn();
    } else if (ev.key === "-") {
      slideViewport.zoomOut();
    } else if (ev.key === "0") {
      slideViewport.reset();
    } else if (ev.key === "g" || ev.key === "G") {
      ev.preventDefault();
      gridView.open();
    }
  });

  window.addEventListener("resize", () => {
    show(currentSlide);
    overlay.resize();
    slideViewport.resize();
  });

  // ---- Timer ----
  const timerResetBtn = document.getElementById("timer-reset");
  const countdownMs =
    typeof config.timerMinutes === "number" && config.timerMinutes > 0
      ? config.timerMinutes * 60 * 1000
      : null;
  const timer = createTimer({
    timerEl,
    resetBtnEl: timerResetBtn,
    countdownMs,
    slideTimerEl: document.getElementById("slide-timer-value"),
    slideResetBtnEl: document.getElementById("slide-timer-reset"),
  });

  // ---- Grid view ----
  const gridView = createGridView({
    pdf,
    total,
    getCurrentSlide: () => currentSlide,
    onSelect: (n) => show(n),
  });
  if (gridBtn) gridBtn.addEventListener("click", () => gridView.open());

  // ---- Resizable layout dividers ----
  let consoleScale = null;
  const layout = createResizableLayout({
    layoutEl: document.querySelector(".layout"),
    colDividerEl: document.getElementById("divider-col"),
    leftColEl: document.querySelector(".col-left"),
    rowDividerLeftEl: document.getElementById("divider-row-left"),
    rightColEl: document.querySelector(".col-right"),
    rowDividerRightEl: document.getElementById("divider-row-right"),
    minBottomRightPx: () => consoleScale?.minHeight() ?? 0,
    idealBottomRightPx: () => consoleScale?.idealHeight() ?? 0,
    onResize: () => {
      show(currentSlide);
      overlay.resize();
      slideViewport.resize();
    },
  });

  // The console's controls grow with the space it gets (wider right column,
  // or the row divider dragged up).
  const stackedQuery = window.matchMedia("(max-width: 1199px)");
  consoleScale = createConsoleScale({
    container: document.querySelector(".meta"),
    content: document.querySelector(".meta-inner"),
    isStacked: () => stackedQuery.matches,
    onFit: () => layout.reclamp(),
  });

  await show(1);
  overlay.resize();
}
