(() => {
  "use strict";

  const TOTAL_FRAMES = 597;
  const FRAME_DIR = "frames";
  const EASE_SPEED = 8.5; // refresh-rate-independent exponential smoothing (1/s)
  const SNAP_THRESHOLD = 0.00015;

  // Scroll beats normalized to [0..1] along the 500vh stage
  const BEATS = [
    { name: "start", fadeInStart: 0.0, fullStart: 0.0, fullEnd: 0.14, fadeOutEnd: 0.24 },
    { name: "middle", fadeInStart: 0.25, fullStart: 0.32, fullEnd: 0.43, fadeOutEnd: 0.50 },
    { name: "closeup", fadeInStart: 0.52, fullStart: 0.59, fullEnd: 0.71, fadeOutEnd: 0.78 },
    { name: "end", fadeInStart: 0.80, fullStart: 0.87, fullEnd: 1.0, fadeOutEnd: 1.0 }
  ];

  const canvas = document.getElementById("product-canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  const stage = document.getElementById("scroll-stage");
  const loaderEl = document.getElementById("loader");
  const loaderBar = document.getElementById("loader-bar");
  const loaderPercent = document.getElementById("loader-percent");
  const progressFill = document.getElementById("progress-fill");
  const scrollCue = document.getElementById("scroll-cue");
  const ctaBtn = document.getElementById("cta-btn");
  const ctaFeedback = document.getElementById("cta-feedback");

  const beatElements = new Map();
  document.querySelectorAll("[data-beat]").forEach((el) => {
    beatElements.set(el.dataset.beat, el);
  });

  const frames = new Array(TOTAL_FRAMES);
  let loadedCount = 0;
  let ready = false;

  let viewportW = 0;
  let viewportH = 0;
  let dpr = 1;

  let sampledBg = { r: 228, g: 228, b: 228, hex: "#e4e4e4" };

  let targetProgress = 0;
  let currentProgress = 0;
  let lastDrawnExactFrame = -1;
  let lastTickTime = 0;
  let rafId = null;

  function framePath(index) {
    const num = String(index + 1).padStart(4, "0");
    return `${FRAME_DIR}/frame_${num}.webp`;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function smoothstep(edge0, edge1, x) {
    if (edge0 === edge1) return x >= edge1 ? 1 : 0;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /**
   * Sample perimeter pixels from frame_0001.webp and apply the resulting
   * studio backdrop color to CSS custom properties and page background.
   */
  function sampleFrameBackground(img) {
    const offscreen = document.createElement("canvas");
    const w = img.naturalWidth || 1280;
    const h = img.naturalHeight || 720;
    offscreen.width = w;
    offscreen.height = h;
    const octx = offscreen.getContext("2d", { willReadFrequently: true });
    if (!octx) return;

    octx.drawImage(img, 0, 0, w, h);

    const samplePoints = [
      [4, 4],
      [w - 5, 4],
      [4, h - 5],
      [w - 5, h - 5],
      [Math.floor(w * 0.5), 4],
      [Math.floor(w * 0.5), h - 5],
      [4, Math.floor(h * 0.5)],
      [w - 5, Math.floor(h * 0.5)]
    ];

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    try {
      for (const [px, py] of samplePoints) {
        const pixel = octx.getImageData(px, py, 1, 1).data;
        rSum += pixel[0];
        gSum += pixel[1];
        bSum += pixel[2];
      }
    } catch (_) {
      // Fall back to pre-sampled CSS background if canvas read is restricted (e.g. file://)
      return;
    }

    const r = Math.round(rSum / samplePoints.length);
    const g = Math.round(gSum / samplePoints.length);
    const b = Math.round(bSum / samplePoints.length);
    const hex =
      "#" +
      [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");

    sampledBg = { r, g, b, hex };
    document.documentElement.style.setProperty("--bg", hex);
    document.documentElement.style.setProperty("--bg-rgb", `${r}, ${g}, ${b}`);
    document.body.style.backgroundColor = hex;
  }

  function resizeCanvas() {
    viewportW = window.innerWidth;
    viewportH = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 3);

    canvas.width = Math.round(viewportW * dpr);
    canvas.height = Math.round(viewportH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    lastDrawnExactFrame = -1;
    if (ready) {
      drawFrame(clamp(currentProgress * (TOTAL_FRAMES - 1), 0, TOTAL_FRAMES - 1));
    }
  }

  /**
   * Draw the interpolated frame position centered in the viewport.
   * Sub-frame alpha blending between adjacent 60 fps frames provides smooth
   * 60-120+ fps motion during slow or eased scrolling, while portrait mobile
   * viewports scale to fit the central subject width (~40% of frame) and
   * feather exposed edges into sampledBg.
   */
  function drawFrame(exactFrame) {
    const clampedFrame = clamp(exactFrame, 0, TOTAL_FRAMES - 1);
    const idxA = Math.floor(clampedFrame);
    const idxB = Math.min(idxA + 1, TOTAL_FRAMES - 1);
    const blend = clampedFrame - idxA;

    const imgA = frames[idxA];
    if (!imgA || !imgA.complete || imgA.naturalWidth === 0) return;

    const iw = imgA.naturalWidth;
    const ih = imgA.naturalHeight;

    ctx.globalAlpha = 1;
    ctx.fillStyle = sampledBg.hex;
    ctx.fillRect(0, 0, viewportW, viewportH);

    // Subject occupies middle ~40% horizontally; allow portrait screens to
    // zoom comfortably onto the central 56% without ever clipping the can.
    const containScale = Math.min(viewportW / iw, viewportH / ih);
    const portraitSafeScale = Math.min(viewportH / ih, viewportW / (iw * 0.56));
    const scale =
      viewportW < viewportH
        ? Math.max(containScale, portraitSafeScale)
        : containScale;

    const dw = iw * scale;
    const dh = ih * scale;
    const dx = (viewportW - dw) * 0.5;
    const dy = (viewportH - dh) * 0.5;

    ctx.drawImage(imgA, dx, dy, dw, dh);

    if (blend > 0.01 && idxB !== idxA) {
      const imgB = frames[idxB];
      if (imgB && imgB.complete && imgB.naturalWidth > 0) {
        ctx.globalAlpha = blend;
        ctx.drawImage(imgB, dx, dy, dw, dh);
        ctx.globalAlpha = 1;
      }
    }

    // Softly blend any exposed horizontal or vertical edges into sampledBg
    // so studio vignette or close-up crop edges never form a visible seam.
    const bgSolid = `rgb(${sampledBg.r}, ${sampledBg.g}, ${sampledBg.b})`;
    const bgClear = `rgba(${sampledBg.r}, ${sampledBg.g}, ${sampledBg.b}, 0)`;

    if (dy > 0.5) {
      const featherY = Math.min(36, dh * 0.12);
      const topGrad = ctx.createLinearGradient(0, dy, 0, dy + featherY);
      topGrad.addColorStop(0, bgSolid);
      topGrad.addColorStop(1, bgClear);
      ctx.fillStyle = topGrad;
      ctx.fillRect(dx - 1, dy - 1, dw + 2, featherY + 1);

      const botGrad = ctx.createLinearGradient(0, dy + dh - featherY, 0, dy + dh);
      botGrad.addColorStop(0, bgClear);
      botGrad.addColorStop(1, bgSolid);
      ctx.fillStyle = botGrad;
      ctx.fillRect(dx - 1, dy + dh - featherY, dw + 2, featherY + 2);
    }

    if (dx > 0.5) {
      const featherX = Math.min(48, dw * 0.08);
      const leftGrad = ctx.createLinearGradient(dx, 0, dx + featherX, 0);
      leftGrad.addColorStop(0, bgSolid);
      leftGrad.addColorStop(1, bgClear);
      ctx.fillStyle = leftGrad;
      ctx.fillRect(dx - 1, dy - 1, featherX + 1, dh + 2);

      const rightGrad = ctx.createLinearGradient(dx + dw - featherX, 0, dx + dw, 0);
      rightGrad.addColorStop(0, bgClear);
      rightGrad.addColorStop(1, bgSolid);
      ctx.fillStyle = rightGrad;
      ctx.fillRect(dx + dw - featherX, dy - 1, featherX + 2, dh + 2);
    }

    lastDrawnExactFrame = clampedFrame;
  }

  function computeTargetProgress() {
    const rect = stage.getBoundingClientRect();
    const scrollable = stage.offsetHeight - window.innerHeight;
    if (scrollable <= 0) return 0;
    return clamp(-rect.top / scrollable, 0, 1);
  }

  function updateBeats(progress) {
    for (const beat of BEATS) {
      const el = beatElements.get(beat.name);
      if (!el) continue;

      let alpha = 1;
      if (progress < beat.fadeInStart) {
        alpha = 0;
      } else if (progress < beat.fullStart) {
        alpha = smoothstep(beat.fadeInStart, beat.fullStart, progress);
      } else if (progress <= beat.fullEnd) {
        alpha = 1;
      } else if (progress < beat.fadeOutEnd) {
        alpha = 1 - smoothstep(beat.fullEnd, beat.fadeOutEnd, progress);
      } else {
        alpha = 0;
      }

      const translateY = (1 - alpha) * 18;
      el.style.opacity = alpha.toFixed(3);
      el.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0)`;

      if (beat.name === "end") {
        el.classList.toggle("is-interactive", alpha > 0.25);
      }
    }

    if (scrollCue) {
      const cueAlpha = 1 - smoothstep(0.0, 0.05, progress);
      scrollCue.style.opacity = cueAlpha.toFixed(3);
    }

    if (progressFill) {
      progressFill.style.height = `${(progress * 100).toFixed(2)}%`;
    }
  }

  function tick(now) {
    const dt = lastTickTime ? Math.min((now - lastTickTime) / 1000, 0.05) : 1 / 60;
    lastTickTime = now;

    const diff = targetProgress - currentProgress;
    if (Math.abs(diff) < SNAP_THRESHOLD) {
      currentProgress = targetProgress;
      lastTickTime = 0;
      rafId = null;
    } else {
      const alpha = 1 - Math.exp(-EASE_SPEED * dt);
      currentProgress += diff * alpha;
      rafId = requestAnimationFrame(tick);
    }

    const exactFrame = clamp(
      currentProgress * (TOTAL_FRAMES - 1),
      0,
      TOTAL_FRAMES - 1
    );

    if (Math.abs(exactFrame - lastDrawnExactFrame) > 0.002 || rafId === null) {
      drawFrame(exactFrame);
    }
    updateBeats(currentProgress);
  }

  function scheduleTick() {
    targetProgress = computeTargetProgress();
    if (rafId === null) {
      lastTickTime = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function finishLoading() {
    ready = true;
    document.body.classList.remove("is-loading");
    loaderEl.classList.add("is-hidden");

    targetProgress = computeTargetProgress();
    currentProgress = targetProgress;
    resizeCanvas();
    updateBeats(currentProgress);
  }

  function preloadFrames() {
    for (let i = 0; i < TOTAL_FRAMES; i++) {
      const img = new Image();
      img.decoding = "async";
      frames[i] = img;

      const onSettle = (ok) => {
        loadedCount += 1;
        if (ok && i === 0) {
          sampleFrameBackground(img);
        }
        const pct = Math.round((loadedCount / TOTAL_FRAMES) * 100);
        loaderBar.style.width = `${pct}%`;
        loaderPercent.textContent = `${pct}%`;

        if (loadedCount === TOTAL_FRAMES) {
          finishLoading();
        }
      };

      img.onload = () => onSettle(true);
      img.onerror = () => onSettle(false);
      img.src = framePath(i);
    }
  }

  if (ctaBtn && ctaFeedback) {
    ctaBtn.addEventListener("click", () => {
      ctaBtn.textContent = "ADDED TO CHILL CART";
      ctaFeedback.textContent = "12 × 330 mL VOLT COLA Pack reserved.";
    });
  }

  window.addEventListener("scroll", scheduleTick, { passive: true });
  window.addEventListener("resize", () => {
    resizeCanvas();
    scheduleTick();
  });

  resizeCanvas();
  preloadFrames();
})();
