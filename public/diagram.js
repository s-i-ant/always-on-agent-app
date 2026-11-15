/**
 * v89: draws ```mermaid blocks as diagrams.
 *
 * md.js renders every fenced block as a plain code block and only tags a
 * closed mermaid fence with a `mermaid` class, so its allowlist audit still
 * holds. This module watches the DOM for those blocks and draws them after
 * they are inserted — every renderMarkdown call site is covered without
 * touching it, including bubbles repainted on each streamed token.
 *
 * Security: the source is model output. Mermaid runs with securityLevel
 * 'strict' (its output goes through DOMPurify, click handlers and HTML labels
 * are off). The SVG never passes through md.js.
 *
 * Cost: the library is 5.5 MB (1.6 MB gzipped), so it is loaded on the first
 * diagram only, never at launch. The service worker caches it after that.
 */

const LIB = '/vendor/mermaid.min.js';

const drawn = new Map();     // palette + source → { svg } | { error }
const pending = new Map();   // same key → Promise, so a repaint mid-draw doesn't draw twice
const showCode = new Set();  // sources the user flipped to Code, kept across repaints
let lib = null;
let seq = 0;

function loadLib() {
  if (!lib) {
    lib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LIB;
      s.onload = () => (window.mermaid ? resolve(window.mermaid) : reject(new Error('mermaid missing')));
      s.onerror = () => { lib = null; s.remove(); reject(new Error('could not load the diagram library')); };
      document.head.append(s);
    });
  }
  return lib;
}

/** The app's own colours, read from CSS so diagrams follow light/dark and the palette. */
function palette() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  return {
    bg: v('--bg'), surface: v('--surface'), surface2: v('--surface-2'), text: v('--text'),
    muted: v('--muted'), accent: v('--accent'), border: v('--border'),
    font: v('--font-ui') || 'sans-serif',
  };
}

function isDark(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return matchMedia('(prefers-color-scheme: dark)').matches;
  const n = parseInt(m[1], 16);
  return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 128;
}

function configure(mermaid, p) {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    suppressErrorRendering: true,
    theme: 'base',
    // v96: Mermaid 12 defaults to its "neo" look — a gradient outline that fades
    // to nothing (a half border down one side) and a grey drop shadow,
    // also in dark mode. Classic draws one even stroke on every side.
    look: 'classic',
    fontFamily: p.font,
    // Gantt sizes itself to the screen, which crushed its date axis to an
    // unreadable smear at 390px. A fixed width scrolls sideways instead.
    gantt: { useWidth: 800 },
    themeVariables: {
      darkMode: isDark(p.bg),
      useGradient: false,
      dropShadow: 'none',
      strokeWidth: 1.5,
      background: p.surface,
      primaryColor: p.surface2,
      primaryTextColor: p.text,
      primaryBorderColor: p.accent,
      secondaryColor: p.surface,
      tertiaryColor: p.bg,
      lineColor: p.muted,
      textColor: p.text,
      fontFamily: p.font,
      fontSize: '14px',
    },
  });
}

/**
 * Fit to the bubble, but never below 60% scale: Mermaid's default shrinks a
 * wide diagram without limit, leaving labels unreadable on a phone, and
 * natural size made every real diagram pan sideways even on desktop. Past the
 * floor the wrapper scrolls sideways, like a table.
 */
const MIN_SCALE = 0.6;

function fitSize(svgText) {
  const tpl = document.createElement('template');
  tpl.innerHTML = svgText;
  const svg = tpl.content.querySelector('svg');
  if (!svg) return svgText;
  const vb = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb[2] > 0) {
    const w = Math.ceil(vb[2]);
    svg.removeAttribute('height');
    svg.setAttribute('width', '100%');
    svg.style.maxWidth = `${w}px`;
    svg.style.minWidth = `${Math.round(w * MIN_SCALE)}px`;
  }
  return tpl.innerHTML;
}

async function draw(src, key, p) {
  const mermaid = await loadLib();
  configure(mermaid, p);
  try {
    const { svg } = await mermaid.render(`mmd-${++seq}`, src);
    return { svg: fitSize(svg) };
  } catch (err) {
    return { error: String(err?.message ?? err).split('\n')[0].slice(0, 200) };
  }
}

function status(block, text, title = '') {
  let line = block.querySelector('.diagram-status');
  if (!line) {
    line = document.createElement('div');
    line.className = 'diagram-status';
    block.append(line);
  }
  line.textContent = text;
  line.title = title;
}

const FULL_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function apply(block, src, result) {
  if (!block.isConnected) return;
  if (result.error) {
    status(block, "Diagram couldn't render — showing source.", result.error);
    return;
  }
  block.querySelector('.diagram-status')?.remove();
  let fig = block.querySelector('.diagram');
  if (!fig) {
    fig = document.createElement('div');
    fig.className = 'diagram';
    fig.setAttribute('role', 'img');
    fig.setAttribute('aria-label', 'Diagram');
    block.querySelector('pre').before(fig);
    // v94: right-anchored row left of Copy, so a wider "Diagram" label
    // pushes the full-screen button left instead of overlapping it.
    const tools = document.createElement('div');
    tools.className = 'diagram-tools';
    tools.innerHTML = `<button type="button" class="diagram-full" aria-label="Full screen" title="Full screen">${FULL_ICON}</button><button type="button" class="diagram-toggle"></button>`;
    block.querySelector('.code-copy').before(tools);
  }
  fig.innerHTML = result.svg;
  setMode(block, src, !showCode.has(src));
  if (view?.src === src) view.setSvg(result.svg);   // redrawn (theme change) while open
}

function setMode(block, src, diagram) {
  block.classList.toggle('show-diagram', diagram);
  const btn = block.querySelector('.diagram-toggle');
  if (btn) btn.textContent = diagram ? 'Code' : 'Diagram';
  if (diagram) showCode.delete(src);
  else showCode.add(src);
}

function handle(block) {
  if (block.dataset.diagram) return;
  block.dataset.diagram = '1';
  const src = block.querySelector('code')?.textContent ?? '';
  if (!src.trim()) return;
  const p = palette();
  const key = `${JSON.stringify(p)}\n${src}`;
  const hit = drawn.get(key);
  // Synchronous on a cache hit: the observer runs before paint, so a bubble
  // repainted per streamed token never flashes back to source.
  if (hit) return apply(block, src, hit);
  if (!pending.has(key)) {
    pending.set(key, draw(src, key, p)
      .then((r) => { drawn.set(key, r); return r; })
      .catch((err) => ({ error: String(err?.message ?? err), noCache: true }))
      .finally(() => pending.delete(key)));
  }
  status(block, 'Drawing diagram…');
  pending.get(key).then((r) => {
    if (r.noCache) status(block, "Diagram viewer couldn't load — showing source.", r.error);
    else apply(block, src, r);
  });
}

function scan(node) {
  if (node.nodeType !== 1) return;
  if (node.matches('.code-block.mermaid')) handle(node);
  else node.querySelectorAll('.code-block.mermaid').forEach(handle);
}

new MutationObserver((records) => {
  for (const r of records) r.addedNodes.forEach(scan);
}).observe(document.body, { childList: true, subtree: true });
scan(document.body);

// Capture phase, so a row or card underneath never treats the tap as its own.
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.diagram-toggle, .diagram-full');
  // v94: a tap on the drawn diagram opens it full screen too. A sideways
  // scroll of the inline diagram never produces a click.
  const fig = btn ? null : e.target.closest('.code-block.show-diagram .diagram');
  if (!btn && !fig) return;
  e.preventDefault();
  e.stopPropagation();
  const block = (btn ?? fig).closest('.code-block');
  const src = block.querySelector('code').textContent;
  if (btn?.classList.contains('diagram-toggle')) {
    setMode(block, src, !block.classList.contains('show-diagram'));
    return;
  }
  const svg = block.querySelector('.diagram svg');
  if (svg) openViewer(src, block.querySelector('.diagram').innerHTML, btn ?? fig);
}, true);

// ---------------------------------------------------------------------------
// v94: full-screen viewer — zoom and move by gesture, buttons and keys.
//
// Zoom resizes the SVG (width/height) and moves it with left/top rather than a
// CSS transform: WebKit may rasterise a scaled layer and blur vector text
// (inference), while a resized SVG is redrawn sharp at every zoom.
// ---------------------------------------------------------------------------

let view = null;

/** The inline copy and this one share ids; markers would resolve to the inline one. */
function uniqueIds(svgText) {
  const id = /<svg[^>]*\sid="([^"]+)"/.exec(svgText)?.[1];
  if (!id) return svgText;
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Not followed by a digit: mmd-3 must not match mmd-31. Marker ids are
  // `mmd-3_flowchart-…`, so they and their url(#…) references move together.
  return svgText.replace(new RegExp(`${esc}(?![0-9])`, 'g'), `${id}-full`);
}

function buildViewer() {
  const root = document.createElement('div');
  root.className = 'diagram-viewer';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Diagram, full screen');
  root.innerHTML = `<div class="dv-stage"></div>
    <button type="button" class="dv-close" aria-label="Close">×</button>
    <div class="dv-bar">
      <button type="button" data-dv="out" aria-label="Zoom out">−</button>
      <span class="dv-pct" aria-live="polite">100%</span>
      <button type="button" data-dv="in" aria-label="Zoom in">+</button>
      <button type="button" data-dv="fit" class="dv-fit">Fit</button>
    </div>`;
  document.body.append(root);
  return root;
}

let viewerEl = null;

function openViewer(src, svgText, opener) {
  viewerEl ??= buildViewer();
  const stage = viewerEl.querySelector('.dv-stage');
  const pct = viewerEl.querySelector('.dv-pct');
  const pointers = new Map();
  let w = 0, h = 0, z = 1, x = 0, y = 0, fitZ = 1;
  let gesture = null;       // { z0, px, py } for a pinch or a trackpad gesture
  let pan = null;           // { x0, y0, px, py } for a one-pointer drag
  let lastTap = null;       // { t, x, y } for double-tap
  let moved = false;
  let frame = 0;
  let svg = null;

  const paint = () => {
    frame = 0;
    if (!svg) return;
    svg.setAttribute('width', String(w * z));
    svg.setAttribute('height', String(h * z));
    svg.style.left = `${x}px`;
    svg.style.top = `${y}px`;
    pct.textContent = `${Math.round((z / fitZ) * 100)}%`;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };
  const bounds = () => stage.getBoundingClientRect();
  const minZ = () => fitZ / 4;
  const maxZ = () => Math.max(fitZ * 8, 4);
  // Keep at least 80px of the diagram on screen, so it can't be lost.
  const clampPan = () => {
    const b = bounds();
    const keep = 80;
    x = Math.min(Math.max(x, keep - w * z), b.width - keep);
    y = Math.min(Math.max(y, keep - h * z), b.height - keep);
  };
  const zoomAt = (nz, cx, cy) => {
    nz = Math.min(Math.max(nz, minZ()), maxZ());
    x = cx - ((cx - x) * nz) / z;
    y = cy - ((cy - y) * nz) / z;
    z = nz;
    clampPan();
    schedule();
  };
  const centre = () => { const b = bounds(); return [b.width / 2, b.height / 2]; };
  const fit = () => {
    const b = bounds();
    // Fill the screen, but don't blow a tiny diagram up past 2×.
    fitZ = Math.min((b.width * 0.94) / w, (b.height * 0.94) / h, 2);
    z = fitZ;
    x = (b.width - w * z) / 2;
    y = (b.height - h * z) / 2;
    schedule();
  };
  const local = (e) => { const b = bounds(); return [e.clientX - b.left, e.clientY - b.top]; };

  const setSvg = (text) => {
    stage.innerHTML = uniqueIds(text);
    svg = stage.querySelector('svg');
    if (!svg) return;
    svg.removeAttribute('style');
    const vb = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
    w = vb[2] > 0 ? vb[2] : 400;
    h = vb[3] > 0 ? vb[3] : 300;
    if (!view?.fitted) fit(); else schedule();
  };

  const twoPointers = () => {
    const [a, b] = [...pointers.values()];
    return { mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
  };
  const startGesture = () => {
    pan = null;
    if (pointers.size >= 2) {
      const { mx, my, d } = twoPointers();
      gesture = { z0: z, d0: d, px: (mx - x) / z, py: (my - y) / z };
    } else if (pointers.size === 1) {
      gesture = null;
      const p = [...pointers.values()][0];
      pan = { x0: x, y0: y, px: p.x, py: p.y };
    }
  };

  const onDown = (e) => {
    e.preventDefault();
    stage.setPointerCapture?.(e.pointerId);
    const [px, py] = local(e);
    pointers.set(e.pointerId, { x: px, y: py });
    if (pointers.size === 1) moved = false;
    startGesture();
  };
  const onMove = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const [px, py] = local(e);
    pointers.set(e.pointerId, { x: px, y: py });
    if (pointers.size >= 2 && gesture) {
      moved = true;
      const { mx, my, d } = twoPointers();
      z = Math.min(Math.max(gesture.z0 * (d / gesture.d0), minZ()), maxZ());
      // The diagram point that started under the fingers stays under them.
      x = mx - gesture.px * z;
      y = my - gesture.py * z;
      clampPan();
      schedule();
    } else if (pan) {
      if (Math.hypot(px - pan.px, py - pan.py) > 6) moved = true;
      x = pan.x0 + (px - pan.px);
      y = pan.y0 + (py - pan.py);
      clampPan();
      schedule();
    }
  };
  const onUp = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const [px, py] = local(e);
    const wasSingle = pointers.size === 1;
    pointers.delete(e.pointerId);
    startGesture();   // two fingers → one: carry on panning from here
    if (!wasSingle || moved || e.type === 'pointercancel') return;
    const now = performance.now();
    if (lastTap && now - lastTap.t < 320 && Math.hypot(px - lastTap.x, py - lastTap.y) < 30) {
      lastTap = null;
      if (z > fitZ * 1.05) fit(); else zoomAt(fitZ * 2, px, py);
    } else {
      lastTap = { t: now, x: px, y: py };
    }
  };
  const onWheel = (e) => {
    e.preventDefault();
    const [px, py] = local(e);
    if (e.ctrlKey || e.metaKey) zoomAt(z * Math.exp(-e.deltaY * 0.01), px, py);
    else { x -= e.deltaX; y -= e.deltaY; clampPan(); schedule(); }
  };
  // Safari's own pinch events: the iPad trackpad sends these and no pointers.
  // A touch pinch sends them too, alongside pointers — those win.
  let g0 = null;
  const onGestureStart = (e) => {
    e.preventDefault();
    if (pointers.size >= 2) return;
    const [px, py] = local(e);
    g0 = { z0: z, px, py };
  };
  const onGestureChange = (e) => {
    e.preventDefault();
    if (!g0 || pointers.size >= 2) return;
    zoomAt(g0.z0 * e.scale, g0.px, g0.py);
  };
  const onGestureEnd = (e) => { e.preventDefault(); g0 = null; };

  const act = (target) => {
    const b = target.closest('[data-dv]');
    if (b) {
      const [cx, cy] = centre();
      if (b.dataset.dv === 'in') zoomAt(z * 1.5, cx, cy);
      else if (b.dataset.dv === 'out') zoomAt(z / 1.5, cx, cy);
      else fit();
    } else if (target.closest('.dv-close')) close();
  };
  // Buttons act when the finger lifts on the button it went down on, not on
  // click: Chromium swallows the click of a tap that lands while a flick is
  // still settling (it reads it as "stop the fling"), so × right after a fast
  // drag did nothing. Click is kept for keyboard activation only (detail 0).
  let pressed = null;
  const onBarDown = (e) => { pressed = e.target.closest('.dv-bar button, .dv-close'); };
  const onBarUp = (e) => {
    const b = e.target.closest('.dv-bar button, .dv-close');
    if (b && b === pressed) act(b);
    pressed = null;
  };
  const onBar = (e) => { if (e.detail === 0) act(e.target); };
  const onKey = (e) => {
    const [cx, cy] = centre();
    const step = 60;
    let used = true;
    if (e.key === 'Escape') close();
    else if (e.key === '+' || e.key === '=') zoomAt(z * 1.5, cx, cy);
    else if (e.key === '-' || e.key === '_') zoomAt(z / 1.5, cx, cy);
    else if (e.key === '0') fit();
    else if (e.key === 'ArrowLeft') { x += step; clampPan(); schedule(); }
    else if (e.key === 'ArrowRight') { x -= step; clampPan(); schedule(); }
    else if (e.key === 'ArrowUp') { y += step; clampPan(); schedule(); }
    else if (e.key === 'ArrowDown') { y -= step; clampPan(); schedule(); }
    else used = false;
    // Before the app's own Escape and arrow handlers, which would act on
    // the screen underneath.
    if (used) { e.preventDefault(); e.stopImmediatePropagation(); }
  };
  const onResize = () => { if (z === fitZ) fit(); else { clampPan(); schedule(); } };

  const listeners = [
    [stage, 'pointerdown', onDown], [stage, 'pointermove', onMove],
    [stage, 'pointerup', onUp], [stage, 'pointercancel', onUp],
    [stage, 'wheel', onWheel, { passive: false }],
    [stage, 'gesturestart', onGestureStart], [stage, 'gesturechange', onGestureChange],
    [stage, 'gestureend', onGestureEnd],
    [viewerEl, 'pointerdown', onBarDown], [viewerEl, 'pointerup', onBarUp], [viewerEl, 'click', onBar], [window, 'keydown', onKey, true], [window, 'resize', onResize],
  ];

  function close() {
    for (const [t, ev, fn, opt] of listeners) t.removeEventListener(ev, fn, opt === true ? true : undefined);
    if (frame) cancelAnimationFrame(frame);
    viewerEl.hidden = true;
    stage.innerHTML = '';
    document.documentElement.classList.remove('diagram-open');
    view = null;
    if (opener?.isConnected) opener.focus?.({ preventScroll: true });
  }

  view?.close();
  for (const [t, ev, fn, opt] of listeners) t.addEventListener(ev, fn, opt);
  view = { src, close, setSvg: (t) => setSvg(t), fitted: false };
  viewerEl.hidden = false;
  document.documentElement.classList.add('diagram-open');
  setSvg(svgText);
  view.fitted = true;
  viewerEl.querySelector('.dv-close').focus({ preventScroll: true });
}

// Light/dark switch: redraw in the new colours.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  document.querySelectorAll('.code-block.mermaid[data-diagram]').forEach((b) => {
    delete b.dataset.diagram;
    handle(b);
  });
});
