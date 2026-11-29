// Audience view entry. Loaded via presenter.js barrel from audience.html.

import {
  readConfig,
  loadDocument,
  renderPage,
  clampSlide,
} from "./modules/pdf-render.js";
import { createWebSocketTransport } from "./modules/websocket.js";
import { createOverlay } from "./modules/overlay.js";
import { createSlideViewport } from "./modules/slide-viewport.js";

export async function initAudience() {
  const config = readConfig();
  const pdf = await loadDocument(config.pdfUrl);
  const total = pdf.numPages;
  const canvas = document.getElementById("slide-canvas");
  const stage = document.getElementById("stage");
  const overlayCanvas = document.getElementById("overlay-layer");
  const blackOverlay = document.getElementById("black-overlay");
  const freezeIndicator = document.getElementById("freeze-indicator");
  const status = document.getElementById("status");

  let currentSlide = 1;
  let frozenAt = null;
  let navAllowed = true;
  const socket = createWebSocketTransport("audience");
  const strokesBySlide = new Map();

  // Follow the presenter to another PDF. Polled, and also checked on every
  // snapshot: the server sends one when the presenter opens a different
  // PDF, and browsers slow intervals in hidden windows to once a minute.
  const pdfId = config.pdfId ?? config.pdfName;
  const followsCurrentPdf = window.location.pathname === "/" && !!pdfId;
  let checkingCurrentPdf = false;
  async function checkCurrentPdf() {
    if (!followsCurrentPdf || checkingCurrentPdf) return;
    checkingCurrentPdf = true;
    try {
      const response = await fetch("/api/current", { cache: "no-store" });
      const current = await response.json();
      if (current.pdfName && current.pdfName !== pdfId) {
        window.location.reload();
      }
    } catch {
      // Keep the current audience view during transient server disconnects.
    } finally {
      checkingCurrentPdf = false;
    }
  }
  if (followsCurrentPdf) window.setInterval(checkCurrentPdf, 1000);

  // Opened by the presenter's Audience button: close together with it. The
  // opener stays the same across presenter reloads, so only a real close counts.
  if (window.opener) {
    const watcher = window.setInterval(() => {
      if (!window.opener || window.opener.closed) {
        window.clearInterval(watcher);
        window.close();
      }
    }, 1000);
  }

  const overlay = createOverlay({
    canvas,
    overlay: overlayCanvas,
    getStrokes: () => strokesBySlide.get(currentSlide) ?? [],
  });
  const slideViewport = createSlideViewport({
    viewport: stage,
    content: canvas.closest(".slide-stack"),
    canPan: () => false,
  });

  async function show(n) {
    const slide = clampSlide(n, total);
    if (frozenAt !== null) return;
    currentSlide = slide;
    overlay.setLaser({ hidden: true });
    overlay.redraw();
    await renderPage(pdf, slide, canvas, stage);
    // Another slide was requested while this one rendered: its call sets
    // the status (renders finish out of order).
    if (slide !== currentSlide) return;
    overlay.resize();
    slideViewport.resize();
    if (status) status.textContent = `${slide} / ${total}`;
  }

  function setFrozen(frozen) {
    if (frozen) {
      frozenAt = currentSlide;
      freezeIndicator.classList.remove("hidden");
    } else {
      frozenAt = null;
      freezeIndicator.classList.add("hidden");
      show(currentSlide);
    }
    updateNavAvailability();
  }

  // Audience navigation: ask the server; its broadcast moves everyone,
  // presenter included. It refuses while frozen or when not allowed.
  function canNavigate() {
    return navAllowed && frozenAt === null;
  }

  function updateNavAvailability() {
    document.body.classList.toggle("nav-disabled", !canNavigate());
  }

  function requestSlide(n) {
    if (!canNavigate()) return;
    const slide = clampSlide(n, total);
    if (slide === currentSlide) return;
    socket.send({ type: "slide", slide });
  }

  function setNavAllowed(value) {
    navAllowed = value;
    updateNavAvailability();
  }

  function setBlack(on) {
    blackOverlay.classList.toggle("hidden", !on);
  }

  function setCursor(msg) {
    overlay.setLaser(msg);
  }

  socket.onMessage((msg) => {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "slide":
        if (frozenAt === null) show(msg.slide);
        break;
      case "freeze":
        setFrozen(!!msg.value);
        break;
      case "black":
        setBlack(!!msg.value);
        break;
      case "cursor":
        setCursor(msg);
        break;
      case "viewport":
        slideViewport.setState(msg);
        break;
      case "stroke": {
        const strokes = strokesBySlide.get(msg.slide) ?? [];
        const index = strokes.findIndex((stroke) => stroke.id === msg.id);
        if (index >= 0) strokes[index] = msg;
        else strokes.push(msg);
        strokesBySlide.set(msg.slide, strokes);
        if (msg.slide === currentSlide) overlay.redraw();
        break;
      }
      case "audience-nav":
        setNavAllowed(!!msg.value);
        break;
      case "erase-strokes": {
        if (!Array.isArray(msg.ids)) break;
        const slide = msg.slide;
        const ids = new Set(msg.ids);
        const remove = () =>
          strokesBySlide.set(
            slide,
            (strokesBySlide.get(slide) ?? []).filter((stroke) => !ids.has(stroke.id)),
          );
        if (slide === currentSlide) overlay.flash(msg.ids, remove);
        else remove();
        break;
      }
      case "erase-stroke":
        strokesBySlide.set(
          msg.slide,
          (strokesBySlide.get(msg.slide) ?? []).filter((stroke) => stroke.id !== msg.id),
        );
        if (msg.slide === currentSlide) overlay.redraw();
        break;
      case "clear-slide":
        strokesBySlide.delete(msg.slide);
        if (msg.slide === currentSlide) overlay.redraw();
        break;
      case "shutdown":
        socket.close();
        showWaitingScreen();
        // Waiting screen first: browsers often refuse to close tabs the
        // page did not open itself, and then it stays visible.
        if (msg.close) window.setTimeout(() => window.close(), 300);
        waitForServer();
        break;
      case "snapshot":
        checkCurrentPdf();
        strokesBySlide.clear();
        for (const [slide, strokes] of Object.entries(msg.strokes ?? {})) {
          strokesBySlide.set(Number(slide), strokes);
        }
        frozenAt = null;
        show(msg.slide).then(() => setFrozen(!!msg.frozen));
        slideViewport.setState(msg.viewport);
        setBlack(!!msg.black);
        setNavAllowed(msg.audienceNav !== false);
        break;
    }
  });

  // Same look as the server's waiting page, built locally because the
  // server is already gone.
  function showWaitingScreen() {
    document.body.innerHTML = `
      <main style="height:100vh;display:grid;place-items:center;text-align:center;background:#0d1117;color:#e6edf3;font:16px system-ui,sans-serif">
        <div><h1>Waiting for presentation</h1><p style="color:#8b949e">The audience view will appear when a presenter opens a PDF.</p></div>
      </main>`;
    document.body.style.margin = "0";
  }

  async function waitForServer() {
    for (;;) {
      await new Promise((resolve) => window.setTimeout(resolve, 2000));
      try {
        const response = await fetch("/", { method: "HEAD", cache: "no-store" });
        if (response.ok) return window.location.replace("/");
      } catch {
        // Still down.
      }
    }
  }

  // Derive presenter URL from current location (works for both single and directory mode)
  const presenterUrl = window.location.pathname.replace(/\/?$/, "") + "/presenter";

  // Toolbar: show only when cursor is near top-right corner, hide otherwise
  const toolbar = document.getElementById("audience-toolbar");
  let hideTimer = null;
  function showToolbar() {
    if (!toolbar) return;
    toolbar.classList.add("visible");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!toolbar.matches(":hover")) toolbar.classList.remove("visible");
    }, 1500);
  }
  function hideToolbar() {
    if (!toolbar) return;
    toolbar.classList.remove("visible");
    clearTimeout(hideTimer);
  }
  window.addEventListener("mousemove", (ev) => {
    if (ev.clientX > window.innerWidth - 250 && ev.clientY < 80) {
      showToolbar();
    } else if (toolbar && !toolbar.matches(":hover")) {
      hideToolbar();
    }
  });
  if (toolbar) {
    toolbar.addEventListener("mouseleave", hideToolbar);
  }

  // Toolbar buttons
  document.getElementById("fullscreen-btn")?.addEventListener("click", () => {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      document.documentElement.requestFullscreen();
    }
  });
  document.getElementById("presenter-btn")?.addEventListener("click", () => {
    window.open(presenterUrl, "_blank");
  });

  // Bottom navigation buttons appear when the pointer nears the bottom.
  const nav = document.getElementById("audience-nav");
  let navHideTimer = null;
  window.addEventListener("mousemove", (ev) => {
    if (!nav) return;
    if (ev.clientY > window.innerHeight - 100) {
      nav.classList.add("visible");
      clearTimeout(navHideTimer);
      navHideTimer = setTimeout(() => {
        if (!nav.matches(":hover")) nav.classList.remove("visible");
      }, 1500);
    } else if (!nav.matches(":hover")) {
      nav.classList.remove("visible");
    }
  });
  document.getElementById("audience-prev")?.addEventListener("click", () => requestSlide(currentSlide - 1));
  document.getElementById("audience-next")?.addEventListener("click", () => requestSlide(currentSlide + 1));

  // Same keys as the presenter (clickers often send Up/Down or PageUp/Down).
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "p" || ev.key === "P") {
      window.open(presenterUrl, "pdf-presenter-presenter");
    } else if (ev.key === "ArrowRight" || ev.key === "ArrowDown" || ev.key === "PageDown" || ev.key === " ") {
      ev.preventDefault();
      requestSlide(currentSlide + 1);
    } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp" || ev.key === "PageUp") {
      ev.preventDefault();
      requestSlide(currentSlide - 1);
    } else if (ev.key === "Home") {
      requestSlide(1);
    } else if (ev.key === "End") {
      requestSlide(total);
    }
  });

  // Horizontal swipe on touch screens: left for next, right for previous.
  let swipeStart = null;
  stage.addEventListener("touchstart", (ev) => {
    swipeStart = ev.touches.length === 1
      ? { x: ev.touches[0].clientX, y: ev.touches[0].clientY }
      : null;
  }, { passive: true });
  stage.addEventListener("touchend", (ev) => {
    if (!swipeStart || ev.changedTouches.length !== 1) return;
    const dx = ev.changedTouches[0].clientX - swipeStart.x;
    const dy = ev.changedTouches[0].clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    requestSlide(currentSlide + (dx < 0 ? 1 : -1));
  }, { passive: true });

  window.addEventListener("resize", () => {
    if (frozenAt === null) {
      renderPage(pdf, currentSlide, canvas, stage).then(() => overlay.resize());
    }
  });

  await show(1);
}
