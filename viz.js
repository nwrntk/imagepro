/* viz.js — interactive widgets on real photos (canvas) for Image Lab
   Markup: <div class="viz" data-viz="morphlab|countlab|colorspaces|pixel|sampq|hsvmask|histlab|heqanim|histmatch" data-photos="a,b"></div>
   Photos come from img/photos.js (data URLs, so canvas works on file:// too).
   IP = pure image maths, mirrors OpenCV 8-bit behaviour; tested against cv2 with node. */

const IP = {
  // cv2.COLOR_RGB2GRAY for uint8: fixed point, 15-bit coefficients (exact match with OpenCV 5.1 on 20,000 random pixels;
  // other OpenCV versions may differ by 1)
  gray(r, g, b) { return (r * 9798 + g * 19235 + b * 3735 + 16384) >> 15; },
  // HSV below can differ from OpenCV by 1 (OpenCV uses lookup-table division)
  // cv2.COLOR_RGB2HSV for uint8: H 0..179, S/V 0..255
  hsv(r, g, b) {
    const v = Math.max(r, g, b), d = v - Math.min(r, g, b);
    const s = v === 0 ? 0 : Math.round(255 * d / v);
    let h = 0;
    if (d) {
      if (v === r) h = 60 * (g - b) / d;
      else if (v === g) h = 120 + 60 * (b - r) / d;
      else h = 240 + 60 * (r - g) / d;
      if (h < 0) h += 360;
    }
    return [Math.round(h / 2) % 180, s, v];
  },
  hist(gray) { const h = new Array(256).fill(0); for (const v of gray) h[v]++; return h; },
  clip(v) { return v < 0 ? 0 : v > 255 ? 255 : Math.round(v); },
  lut(f) { return Array.from({ length: 256 }, (_, r) => IP.clip(f(r))); },
  apply(gray, lut) { const o = new Uint8ClampedArray(gray.length); for (let i = 0; i < gray.length; i++) o[i] = lut[gray[i]]; return o; },
  percentile(hist, p) {           // smallest value v with CDF(v) >= p% of N
    const n = hist.reduce((a, b) => a + b, 0), want = n * p / 100;
    let c = 0;
    for (let v = 0; v < 256; v++) { c += hist[v]; if (c >= want && c > 0) return v; }
    return 255;
  },
  equalizeLut(hist) {              // same steps as cv2.equalizeHist
    const n = hist.reduce((a, b) => a + b, 0);
    let i = 0; while (i < 255 && !hist[i]) i++;
    if (hist[i] === n) return IP.lut(() => i);
    const scale = 255 / (n - hist[i]), lut = new Array(256).fill(0);
    let sum = 0;
    for (let v = i + 1; v < 256; v++) { sum += hist[v]; lut[v] = IP.clip(sum * scale); }
    return lut;
  },
  // ---- neighborhood filters on a gray image (w × h), border = replicate ----
  at(g, w, h, r, c) { r = r < 0 ? 0 : r >= h ? h - 1 : r; c = c < 0 ? 0 : c >= w ? w - 1 : c; return g[r * w + c]; },
  conv1(g, w, h, k, horiz) {             // separable pass, float output
    const o = new Float32Array(w * h), R = k.length >> 1;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      let s = 0;
      for (let i = -R; i <= R; i++) s += k[i + R] * (horiz ? IP.at(g, w, h, r, c + i) : IP.at(g, w, h, r + i, c));
      o[r * w + c] = s;
    }
    return o;
  },
  toU8(f) { const o = new Uint8ClampedArray(f.length); for (let i = 0; i < f.length; i++) o[i] = Math.round(f[i]); return o; },
  box(g, w, h, k) { const t = new Array(k).fill(1 / k); return IP.toU8(IP.conv1(IP.conv1(g, w, h, t, true), w, h, t, false)); },
  gaussKernel(sigma) {                   // same size rule as OpenCV for 8-bit images
    const n = (Math.round(sigma * 3 * 2 + 1) | 1), R = n >> 1, k = [];
    for (let i = -R; i <= R; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
    const s = k.reduce((a, b) => a + b, 0); return k.map(v => v / s);
  },
  gauss(g, w, h, sigma) { const k = IP.gaussKernel(sigma); return IP.toU8(IP.conv1(IP.conv1(g, w, h, k, true), w, h, k, false)); },
  median(g, w, h, k) {
    const o = new Uint8ClampedArray(w * h), R = k >> 1, buf = new Uint8Array(k * k), mid = (k * k) >> 1;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      let n = 0;
      for (let i = -R; i <= R; i++) for (let j = -R; j <= R; j++) buf[n++] = IP.at(g, w, h, r + i, c + j);
      buf.sort(); o[r * w + c] = buf[mid];
    }
    return o;
  },
  filter3(g, w, h, K) {                  // 3×3 correlation like cv2.filter2D, float output
    const o = new Float32Array(w * h);
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      let s = 0;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) s += K[i + 1][j + 1] * IP.at(g, w, h, r + i, c + j);
      o[r * w + c] = s;
    }
    return o;
  },
  rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; },
  noiseGauss(g, sd, seed = 1) {
    const rnd = IP.rng(seed), o = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) { const z = Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd()); o[i] = Math.round(g[i] + sd * z); }
    return o;
  },
  noiseSP(g, pct, seed = 2) {
    const rnd = IP.rng(seed), o = Uint8ClampedArray.from(g), p = pct / 200;
    for (let i = 0; i < g.length; i++) { const u = rnd(); if (u < p) o[i] = 0; else if (u > 1 - p) o[i] = 255; }
    return o;
  },
  // ---- session 4: gradient, Canny, thresholds ----
  sobel(g, w, h) {                       // 3×3 Sobel like cv2.Sobel(ksize=3), replicate border
    const gx = IP.filter3(g, w, h, [[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]]), gy = IP.filter3(g, w, h, [[-1, -2, -1], [0, 0, 0], [1, 2, 1]]);
    return { gx, gy };
  },
  canny(g, w, h, lo, hi, steps) {        // same stages as cv2.Canny (L1 magnitude, 4 directions, 8-connected hysteresis)
    const { gx, gy } = IP.sobel(g, w, h), n = w * h, mag = new Float32Array(n), nms = new Float32Array(n);
    for (let i = 0; i < n; i++) mag[i] = Math.abs(gx[i]) + Math.abs(gy[i]);
    const T = Math.tan(Math.PI / 8), M = (r, c) => (r < 0 || c < 0 || r >= h || c >= w) ? 0 : mag[r * w + c];
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const i = r * w + c, m = mag[i], x = gx[i], y = gy[i], ax = Math.abs(x), ay = Math.abs(y);
      let keep;                                                              // comparisons follow OpenCV's Canny
      if (ay < ax * T) keep = m > M(r, c - 1) && m >= M(r, c + 1);                  // gradient horizontal: left / right
      else if (ay > ax * (T + 2)) keep = m > M(r - 1, c) && m >= M(r + 1, c);       // gradient vertical: up / down
      else if ((x < 0) !== (y < 0)) keep = m > M(r - 1, c + 1) && m > M(r + 1, c - 1);
      else keep = m > M(r - 1, c - 1) && m > M(r + 1, c + 1);
      nms[i] = keep ? m : 0;
    }
    const lab = new Uint8Array(n), out = new Uint8ClampedArray(n), stack = [];  // 2 = strong, 1 = weak
    for (let i = 0; i < n; i++) { if (nms[i] > hi) { lab[i] = 2; stack.push(i); } else if (nms[i] > lo) lab[i] = 1; }
    const dbl = Uint8Array.from(lab);
    while (stack.length) {
      const i = stack.pop(), r = (i / w) | 0, c = i % w; out[i] = 255;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= h || cc >= w) continue;
        const j = rr * w + cc; if (lab[j] === 1) { lab[j] = 2; stack.push(j); }
      }
    }
    return steps ? { mag, nms, dbl, out } : out;
  },
  otsu(hist) {                           // threshold that maximises between-class variance (as cv2.THRESH_OTSU)
    const n = hist.reduce((a, b) => a + b, 0); let sum = 0; for (let v = 0; v < 256; v++) sum += v * hist[v];
    let w0 = 0, s0 = 0, best = -1, T = 0; const curve = new Array(256).fill(0);
    for (let t = 0; t < 256; t++) {
      w0 += hist[t]; s0 += t * hist[t]; const w1 = n - w0; if (!w0 || !w1) continue;
      const m0 = s0 / w0, m1 = (sum - s0) / w1, v = w0 * w1 * (m0 - m1) ** 2 / (n * n);
      curve[t] = v; if (v > best) { best = v; T = t; }
    }
    return { T, curve };
  },
  adaptiveMean(g, w, h, block, C) {      // like cv2.adaptiveThreshold(MEAN_C, BINARY): pixel > mean(block) − C → 255
    const m = IP.box(g, w, h, block), o = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) o[i] = g[i] > m[i] - C ? 255 : 0;
    return o;
  },
  // ---- session 5: binary morphology and connected components (images are 0 / 255) ----
  se(shape, k) {                         // offsets [dr, dc] of cv2.getStructuringElement(shape, (k, k)), anchor at centre
    const R = k >> 1, o = [];
    for (let i = 0; i < k; i++) {
      let j1 = 0, j2 = k;
      if (shape === 'cross' && i !== R) { j1 = R; j2 = R + 1; }
      if (shape === 'ellipse') {
        const dy = i - R; j1 = j2 = 0;
        if (Math.abs(dy) <= R) { const dx = Math.round(R * Math.sqrt((R * R - dy * dy) / (R * R || 1))); j1 = Math.max(R - dx, 0); j2 = Math.min(R + dx + 1, k); }
      }
      for (let j = j1; j < j2; j++) o.push([i - R, j - R]);
    }
    return o;
  },
  // like cv2.erode / cv2.dilate with the default border: outside counts as object for erosion, as background for dilation
  morph(b, w, h, offs, dilate) {
    const o = new Uint8ClampedArray(w * h);
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      let hit = !dilate;
      for (const [dr, dc] of offs) {
        const rr = r + dr, cc = c + dc, inside = rr >= 0 && cc >= 0 && rr < h && cc < w;
        const v = inside ? b[rr * w + cc] > 0 : !dilate;
        if (dilate && v) { hit = true; break; }
        if (!dilate && !v) { hit = false; break; }
      }
      o[r * w + c] = hit ? 255 : 0;
    }
    return o;
  },
  morphOp(b, w, h, op, offs) {
    const E = x => IP.morph(x, w, h, offs, false), D = x => IP.morph(x, w, h, offs, true);
    if (op === 'erode') return E(b);
    if (op === 'dilate') return D(b);
    if (op === 'open') return D(E(b));
    if (op === 'close') return E(D(b));
    const o = new Uint8ClampedArray(w * h);
    if (op === 'gradient') { const d = D(b), e = E(b); for (let i = 0; i < o.length; i++) o[i] = d[i] - e[i]; }
    else { const e = E(b); for (let i = 0; i < o.length; i++) o[i] = b[i] - e[i]; }   // 'boundary': A − erosion(A)
    return o;
  },
  // connected components like cv2.connectedComponentsWithStats (labels may be numbered in a different order)
  label(b, w, h, conn) {
    const lab = new Int32Array(w * h), stats = [], st = [];
    const nb = conn === 4 ? [[-1, 0], [1, 0], [0, -1], [0, 1]] : [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
    for (let i = 0; i < w * h; i++) {
      if (!b[i] || lab[i]) continue;
      const id = stats.length + 1, s = { area: 0, x0: w, y0: h, x1: 0, y1: 0, sx: 0, sy: 0 };
      lab[i] = id; st.push(i);
      while (st.length) {
        const j = st.pop(), r = (j / w) | 0, c = j % w;
        s.area++; s.sx += c; s.sy += r;
        if (c < s.x0) s.x0 = c; if (c > s.x1) s.x1 = c; if (r < s.y0) s.y0 = r; if (r > s.y1) s.y1 = r;
        for (const [dr, dc] of nb) {
          const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= h || cc >= w) continue;
          const k = rr * w + cc; if (b[k] && !lab[k]) { lab[k] = id; st.push(k); }
        }
      }
      stats.push(s);
    }
    return { lab, stats };
  },
  variance(f) { let s = 0, s2 = 0; for (const v of f) { s += v; s2 += v * v; } const n = f.length, m = s / n; return s2 / n - m * m; },
  mae(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; },
  stats(gray) {
    let s = 0, s2 = 0, lo = 255, hi = 0, z = 0, f = 0;
    for (const v of gray) { s += v; s2 += v * v; if (v < lo) lo = v; if (v > hi) hi = v; if (v === 0) z++; if (v === 255) f++; }
    const n = gray.length, m = s / n;
    return { mean: m, std: Math.sqrt(Math.max(0, s2 / n - m * m)), lo, hi, zeros: z, fulls: f, n };
  },
};
if (typeof module !== 'undefined') module.exports = IP;

if (typeof document !== 'undefined') (() => {
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const el = (tag, attrs = {}, html = '') => { const e = document.createElement(tag); Object.assign(e, attrs); if (html) e.innerHTML = html; return e; };
  const fmt = x => (Math.round(x * 10) / 10).toString();

  const cache = {};
  function photo(key) {
    if (cache[key]) return cache[key];
    return cache[key] = new Promise((ok, bad) => {
      const p = PHOTOS[key]; if (!p) return bad(new Error('no photo ' + key));
      const img = new Image();
      img.onload = () => {
        const c = el('canvas', { width: img.width, height: img.height }), x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        const rgba = x.getImageData(0, 0, img.width, img.height).data, n = img.width * img.height;
        const gray = new Uint8ClampedArray(n);
        for (let i = 0; i < n; i++) gray[i] = IP.gray(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]);
        ok({ key, w: img.width, h: img.height, rgba, gray, name: p.name, credit: p.credit });
      };
      img.onerror = bad; img.src = p.src;
    });
  }
  // a simulated over-exposed version, built from camera, clearly labelled as simulated
  async function photoOrSim(key) {
    if (key !== 'bright') return photo(key);
    const p = await photo('camera'), lut = IP.lut(r => r + 90);
    return { ...p, key, gray: IP.apply(p.gray, lut), rgba: null, name: 'ช่างภาพ (จำลอง: ถ่ายเกินแสง +90)', credit: p.credit };
  }

  function putGray(cv, gray, w, h) {
    cv.width = w; cv.height = h;
    const x = cv.getContext('2d'), id = x.createImageData(w, h);
    for (let i = 0; i < w * h; i++) { const v = gray[i]; id.data.set([v, v, v, 255], 4 * i); }
    x.putImageData(id, 0, 0);
  }
  function putRGBA(cv, rgba, w, h) {
    cv.width = w; cv.height = h;
    cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  }
  // histogram: 256 bars; height capped at the 99th-percentile bar so one spike does not flatten the rest
  function drawHist(cv, hist, color, opt = {}) {
    const W = cv.width = 512, H = cv.height = opt.h || 200, x = cv.getContext('2d');
    x.clearRect(0, 0, W, H);
    const sorted = [...hist].sort((a, b) => a - b), cap = Math.max(1, sorted[Math.floor(255 * 0.99)]);
    if (opt.under) { x.fillStyle = css('--rule'); opt.under.forEach((c, v) => { const h = Math.min(1, c / cap) * (H - 18); x.fillRect(v * 2, H - 16 - h, 2, h); }); }
    x.fillStyle = color;
    hist.forEach((c, v) => { const h = Math.min(1, c / cap) * (H - 18); if (c) x.fillRect(v * 2, H - 16 - h, 2, h); });
    if (opt.cdf) {
      const n = hist.reduce((a, b) => a + b, 0); let s = 0;
      x.strokeStyle = css('--wrong'); x.lineWidth = 2; x.beginPath();
      hist.forEach((c, v) => { s += c; const y = H - 16 - s / n * (H - 18); v ? x.lineTo(v * 2, y) : x.moveTo(0, y); });
      x.stroke();
    }
    x.fillStyle = css('--ink-soft'); x.font = '11px Inter, sans-serif';
    x.fillText('0', 0, H - 2); x.textAlign = 'right'; x.fillText('255', W, H - 2); x.textAlign = 'left';
    if (opt.marks) { x.strokeStyle = css('--accent-hot'); x.setLineDash([4, 3]); opt.marks.forEach(m => { x.beginPath(); x.moveTo(m * 2, 0); x.lineTo(m * 2, H - 16); x.stroke(); }); x.setLineDash([]); }
  }
  function drawCurve(cv, lut, extra) {
    const S = cv.width = cv.height = 260, x = cv.getContext('2d'), p = 22, w = S - 2 * p;
    x.clearRect(0, 0, S, S);
    x.strokeStyle = css('--ink-soft'); x.lineWidth = 1;
    x.strokeRect(p, p, w, w);
    x.setLineDash([4, 3]); x.beginPath(); x.moveTo(p, p + w); x.lineTo(p + w, p); x.stroke(); x.setLineDash([]);
    if (extra) { x.strokeStyle = css('--rule-2'); x.lineWidth = 1.5; x.beginPath(); extra.forEach((s, r) => { const X = p + r / 255 * w, Y = p + w - s / 255 * w; r ? x.lineTo(X, Y) : x.moveTo(X, Y); }); x.stroke(); }
    x.strokeStyle = css('--accent-hot'); x.lineWidth = 2.5; x.beginPath();
    lut.forEach((s, r) => { const X = p + r / 255 * w, Y = p + w - s / 255 * w; r ? x.lineTo(X, Y) : x.moveTo(X, Y); });
    x.stroke();
    x.fillStyle = css('--ink-soft'); x.font = '11px Inter, sans-serif';
    x.fillText('r (ค่าเดิม) →', p + w - 70, S - 6); x.fillText('↑ s (ค่าใหม่)', p + 4, p - 7);
  }

  const slider = (label, min, max, step, val) => {
    const wrap = el('label', { className: 'viz-sl' }, `<span>${label}</span>`);
    const inp = el('input', { type: 'range', min, max, step, value: val });
    inp.setAttribute('aria-label', label);
    const out = el('output', {}, String(val));
    wrap.append(inp, out);
    return { wrap, inp, set: t => out.textContent = t, get v() { return +inp.value; } };
  };
  const chooser = (keys, onPick, labels) => {
    const bar = el('div', { className: 'viz-pick' });
    keys.forEach((k, i) => {
      const b = el('button', { type: 'button', className: 'viz-btn' + (i ? '' : ' on') }, labels ? labels[i] : (PHOTOS[k] ? PHOTOS[k].name : k));
      b.onclick = () => { bar.querySelectorAll('.viz-btn').forEach(x => x.classList.remove('on')); b.classList.add('on'); onPick(k); };
      bar.append(b);
    });
    return bar;
  };
  const panel = (title, node) => { const f = el('figure', { className: 'viz-pane' }); f.append(node, el('figcaption', {}, title)); return f; };
  const credit = p => `ภาพ: ${p.name} (${p.credit})`;

  /* ---------- 00. zoom into a real photo until pixels and their numbers show ---------- */
  async function zoom(box, keys) {
    const Z = [1, 2, 4, 8, 16, 40], V = 360;
    const view = el('canvas', { className: 'viz-img viz-cross', width: V, height: V }), full = el('canvas', { className: 'viz-img viz-cross' });
    const sz = slider('ซูม', 0, Z.length - 1, 1, 0), info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const ctl = el('div', { className: 'viz-ctl' });
    const row = el('div', { className: 'viz-row' });
    row.append(panel('ภาพเต็ม แตะเพื่อเลือกจุดที่จะซูม', full), panel('ซูมเข้าไปที่กรอบแดง', view));
    box.append(ctl, row, info, cap);
    let P, src, cx = 0, cy = 0;
    const draw = () => {
      // view keeps the photo's aspect ratio, so 1x shows the whole photo with no empty band
      const z = Z[sz.v], VH = view.height, nw = V / z, nh = VH / z;
      const x0 = Math.round(Math.max(0, Math.min(P.w - nw, cx - nw / 2))), y0 = Math.round(Math.max(0, Math.min(P.h - nh, cy - nh / 2)));
      const fx = full.getContext('2d'); fx.drawImage(src, 0, 0);
      if (z > 1) { fx.strokeStyle = css('--wrong'); fx.lineWidth = 2; fx.strokeRect(x0, y0, nw, nh); }
      const v = view.getContext('2d'); v.imageSmoothingEnabled = false;
      v.drawImage(src, x0, y0, nw, nh, 0, 0, V, VH);
      if (z >= 16) {                       // grid lines between pixels
        v.strokeStyle = 'rgba(255,255,255,.55)'; v.lineWidth = 1; v.beginPath();
        for (let k = 0; k <= nw; k++) { v.moveTo(k * z, 0); v.lineTo(k * z, VH); }
        for (let k = 0; k <= nh; k++) { v.moveTo(0, k * z); v.lineTo(V, k * z); }
        v.stroke();
      }
      if (z >= 40) {                       // the number stored in each pixel
        v.font = '12px JetBrains Mono, monospace'; v.textAlign = 'center';
        for (let r = 0; r < Math.ceil(nh) && y0 + r < P.h; r++) for (let c = 0; c < Math.ceil(nw) && x0 + c < P.w; c++) {
          const g = P.gray[(y0 + r) * P.w + x0 + c];
          v.fillStyle = g < 128 ? '#fff' : '#000'; v.fillText(g, c * z + z / 2, r * z + z / 2 + 4);
        }
      }
      sz.set(z + '×');
      const say = { 1: 'ดูไกล ๆ เห็นเป็นภาพเรียบ ๆ เหมือนภาพจริง', 2: 'ยังดูเรียบ', 4: 'เริ่มเห็นขอบหยัก', 8: 'เห็นเป็นสี่เหลี่ยมเล็ก ๆ ชัดแล้ว',
        16: 'สี่เหลี่ยมแต่ละช่องคือ 1 pixel ซึ่งมีสีเดียวทั้งช่อง', 40: 'ทุก pixel เก็บไว้เป็นตัวเลข 1 ตัว (ค่าเทา 0–255) ภาพดิจิทัลก็คือตารางตัวเลขนี้' };
      info.innerHTML = `<b>${z}×</b> ${say[z]}<br>ในกรอบมี ${Math.ceil(nh)} × ${Math.ceil(nw)} pixel จากทั้งภาพ ${P.h} × ${P.w} pixel`;
    };
    full.addEventListener('pointerdown', e => {
      const b = full.getBoundingClientRect(); cx = (e.clientX - b.left) / b.width * P.w; cy = (e.clientY - b.top) / b.height * P.h;
      if (!sz.v) sz.inp.value = 3; draw();
    });
    sz.inp.oninput = draw;
    const load = async k => {
      P = await photo(k); src = el('canvas', { width: P.w, height: P.h }); putRGBA(src, P.rgba, P.w, P.h);
      full.width = P.w; full.height = P.h; view.height = Math.round(V * P.h / P.w); cap.textContent = credit(P);
      const c = (box.dataset.center || '').split(',').map(Number);
      [cx, cy] = c.length === 2 && k === keys[0] ? [c[0] * P.w, c[1] * P.h] : [P.w / 2, P.h / 2];
      draw();
    };
    ctl.append(chooser(keys, load), sz.wrap);
    await load(keys[0]);
  }

  /* ---------- 0. a real photo is a matrix: move a window, read its numbers ---------- */
  async function matrix(box, keys) {
    const K = 8, cv = el('canvas', { className: 'viz-img viz-cross' }), patch = el('canvas', { className: 'viz-zoom viz-px' });
    const mat = el('canvas', { className: 'viz-mat' }), info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const row = el('div', { className: 'viz-row three' });
    row.append(panel('ภาพจริง แตะหรือลากเพื่อย้ายกรอบแดง', cv), panel(`ขยายกรอบ ${K} × ${K} pixel`, patch), panel('ส่วนเดียวกันในรูปเมทริกซ์', mat));
    const ctl = el('div', { className: 'viz-ctl' });
    box.append(ctl, row, info, cap);
    let P, r0 = 0, c0 = 0;
    const draw = () => {
      putGray(cv, P.gray, P.w, P.h);
      const x = cv.getContext('2d'); x.strokeStyle = css('--wrong'); x.lineWidth = 2; x.strokeRect(c0 - 1, r0 - 1, K + 2, K + 2);
      const sub = new Uint8ClampedArray(K * K);
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) sub[i * K + j] = P.gray[(r0 + i) * P.w + c0 + j];
      putGray(patch, sub, K, K);
      const cs = 34, pad = 44, top = 30, W = mat.width = pad + K * cs + 30, H = mat.height = top + K * cs + 12, m = mat.getContext('2d');
      m.clearRect(0, 0, W, H); m.fillStyle = css('--paper'); m.fillRect(0, 0, W, H);
      m.strokeStyle = css('--ink'); m.lineWidth = 2; m.beginPath();
      m.moveTo(pad - 2, top - 4); m.lineTo(pad - 10, top - 4); m.lineTo(pad - 10, top + K * cs + 4); m.lineTo(pad - 2, top + K * cs + 4);
      m.moveTo(pad + K * cs + 2, top - 4); m.lineTo(pad + K * cs + 10, top - 4); m.lineTo(pad + K * cs + 10, top + K * cs + 4); m.lineTo(pad + K * cs + 2, top + K * cs + 4);
      m.stroke();
      m.textAlign = 'center'; m.font = '13px JetBrains Mono, monospace'; m.fillStyle = css('--ink');
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) m.fillText(sub[i * K + j], pad + j * cs + cs / 2, top + i * cs + cs / 2 + 5);
      m.font = '10px Inter, sans-serif'; m.fillStyle = css('--ink-soft');
      for (let j = 0; j < K; j += 2) m.fillText(c0 + j, pad + j * cs + cs / 2, top - 10);
      m.textAlign = 'right'; for (let i = 0; i < K; i += 2) m.fillText(r0 + i, pad - 14, top + i * cs + cs / 2 + 4);
      m.strokeStyle = css('--wrong'); m.lineWidth = 2; m.strokeRect(pad + 2, top + 2, cs - 4, cs - 4);
      const s = IP.stats(sub);
      info.innerHTML = `ภาพนี้คือเมทริกซ์ขนาด <b>${P.h} × ${P.w}</b> (${(P.h * P.w).toLocaleString()} ตัวเลข) กรอบแดงคือเมทริกซ์ย่อยขนาด ${K} × ${K} ที่เริ่มจากแถว ${r0} คอลัมน์ ${c0}<br>` +
        `สมาชิกมุมซ้ายบน f(${r0}, ${c0}) = <b>${sub[0]}</b> ซึ่งใน NumPy เขียนว่า <code>img[${r0}, ${c0}]</code> และค่าในกรอบอยู่ระหว่าง ${s.lo} ถึง ${s.hi}`;
    };
    const pick = e => {
      if (e.type === 'pointermove' && !e.buttons) return;
      const b = cv.getBoundingClientRect();
      c0 = Math.max(0, Math.min(P.w - K, Math.round((e.clientX - b.left) / b.width * P.w - K / 2)));
      r0 = Math.max(0, Math.min(P.h - K, Math.round((e.clientY - b.top) / b.height * P.h - K / 2)));
      draw();
    };
    cv.addEventListener('pointerdown', pick); cv.addEventListener('pointermove', pick);
    const load = async k => { P = await photo(k); cap.textContent = credit(P); r0 = Math.round(P.h * 0.3); c0 = Math.round(P.w * 0.45); draw(); };
    ctl.append(chooser(keys, load));
    await load(keys[0]);
  }

  /* ---------- 1. pixel inspector ---------- */
  async function pixel(box, keys) {
    const cv = el('canvas', { className: 'viz-img viz-cross' }), zoom = el('canvas', { className: 'viz-zoom', width: 252, height: 252 });
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const ctl = el('div', { className: 'viz-ctl' });
    const grid = el('div', { className: 'viz-row' });
    grid.append(panel('แตะหรือเลื่อนเมาส์บนภาพ', cv), panel('ขยาย 7×7 รอบจุด ตัวเลขคือค่าเทา', zoom));
    box.append(ctl, grid, info, cap);
    let P, at = [0, 0];
    const show = () => {
      const [r, c] = at, i = r * P.w + c, R = P.rgba[4 * i], G = P.rgba[4 * i + 1], B = P.rgba[4 * i + 2];
      const [h, s, v] = IP.hsv(R, G, B);
      info.innerHTML = `<b>[แถว ${r}, คอลัมน์ ${c}]</b> ในภาพ shape (${P.h}, ${P.w}, 3)<br>` +
        `RGB = (${R}, ${G}, ${B}) ซึ่ง OpenCV เก็บเป็น BGR = (${B}, ${G}, ${R})<br>` +
        `ค่าเทา = ${P.gray[i]} และ HSV แบบ OpenCV = (${h}, ${s}, ${v})`;
      const x = zoom.getContext('2d'), k = 36;
      x.clearRect(0, 0, 252, 252); x.font = '11px JetBrains Mono, monospace'; x.textAlign = 'center';
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const rr = r + dy, cc = c + dx, X = (dx + 3) * k, Y = (dy + 3) * k;
        if (rr < 0 || cc < 0 || rr >= P.h || cc >= P.w) { x.fillStyle = css('--bg'); x.fillRect(X, Y, k, k); continue; }
        const j = rr * P.w + cc, g = P.gray[j];
        x.fillStyle = `rgb(${P.rgba[4 * j]},${P.rgba[4 * j + 1]},${P.rgba[4 * j + 2]})`; x.fillRect(X, Y, k, k);
        x.fillStyle = g < 128 ? '#fff' : '#000'; x.fillText(g, X + k / 2, Y + k / 2 + 4);
      }
      x.strokeStyle = css('--wrong'); x.lineWidth = 3; x.strokeRect(3 * k, 3 * k, k, k);
    };
    const load = async k => { P = await photo(k); putRGBA(cv, P.rgba, P.w, P.h); at = [P.h >> 1, P.w >> 1]; cap.textContent = credit(P); show(); };
    const pick = e => {
      const b = cv.getBoundingClientRect(), t = e.touches ? e.touches[0] : e;
      at = [Math.min(P.h - 1, Math.max(0, Math.floor((t.clientY - b.top) / b.height * P.h))), Math.min(P.w - 1, Math.max(0, Math.floor((t.clientX - b.left) / b.width * P.w)))];
      show();
    };
    cv.addEventListener('pointermove', pick); cv.addEventListener('pointerdown', pick);
    ctl.append(chooser(keys, load));
    await load(keys[0]);
  }

  /* ---------- 2. sampling + quantization ---------- */
  async function sampq(box, keys) {
    const P = await photo(keys[0]);
    const cv = el('canvas', { className: 'viz-img viz-px' }), hc = el('canvas', { className: 'viz-hist' }), info = el('div', { className: 'viz-info' });
    const ks = [1, 2, 4, 8, 16, 32];
    const sk = slider('Sampling: เก็บทุก k pixel', 0, ks.length - 1, 1, 0), sb = slider('Quantization: บิตต่อ pixel', 1, 8, 1, 8);
    const ctl = el('div', { className: 'viz-ctl stack' }); ctl.append(sk.wrap, sb.wrap);
    const row = el('div', { className: 'viz-row' });
    row.append(panel('ผลลัพธ์ (ขยายกลับขนาดเดิมแบบ nearest)', cv), panel('histogram ของผลลัพธ์ จำนวนแท่งคือจำนวนระดับที่ใช้จริง', hc));
    box.append(ctl, row, info, el('p', { className: 'viz-credit' }, credit(P)));
    const draw = () => {
      const k = ks[sk.v], bits = sb.v, L = 2 ** bits, step = 256 / L, back = bits === 1 ? 255 : Math.floor(255 / (L - 1));
      const h = Math.ceil(P.h / k), w = Math.ceil(P.w / k), out = new Uint8ClampedArray(P.w * P.h), small = [];
      for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) small.push(Math.floor(P.gray[r * k * P.w + c * k] / step) * back);
      for (let y = 0; y < P.h; y++) for (let x = 0; x < P.w; x++) out[y * P.w + x] = small[Math.floor(y / k) * w + Math.floor(x / k)];
      putGray(cv, out, P.w, P.h); drawHist(hc, IP.hist(small), css('--accent'));
      sk.set(`k = ${k}`); sb.set(`${bits} บิต = ${L} ระดับ`);
      info.innerHTML = `เก็บไว้ <b>${h} × ${w}</b> pixel (จากเดิม ${P.h} × ${P.w}) ใช้ <b>${L}</b> ระดับ และใช้หน่วยความจำ ${h} × ${w} × ${bits} บิต = <b>${Math.ceil(h * w * bits / 8).toLocaleString()} byte</b>` +
        (bits <= 4 ? '<br>สังเกตว่าท้องฟ้าและพื้นที่เรียบเริ่มเป็นขั้น (false contour)' : '') + (k >= 8 ? '<br>ภาพเป็นบล็อกเพราะ pixel น้อยเกินไป' : '');
    };
    sk.inp.oninput = sb.inp.oninput = draw; draw();
  }

  /* ---------- 3. HSV mask vs RGB rule under changing light ---------- */
  async function hsvmask(box, keys) {
    const P = await photo(keys[0]);
    const src = el('canvas', { className: 'viz-img' }), mh = el('canvas', { className: 'viz-img' }), mr = el('canvas', { className: 'viz-img' });
    const info = el('div', { className: 'viz-info' });
    const sl = slider('แสง (% ของภาพจริง)', 20, 100, 5, 100), h1 = slider('H ต่ำสุด', 0, 179, 1, 170), h2 = slider('H สูงสุด', 0, 179, 1, 10),
      ss = slider('S ต่ำสุด', 0, 255, 5, 120), vv = slider('V ต่ำสุด', 0, 255, 5, 40);
    const ctl = el('div', { className: 'viz-ctl' }); ctl.append(sl.wrap, h1.wrap, h2.wrap, ss.wrap, vv.wrap);
    const row = el('div', { className: 'viz-row three' });
    row.append(panel('ภาพที่เข้า (ปรับแสงได้)', src), panel('mask จาก HSV', mh), panel('mask จากกฎ RGB: R ≥ 150 และ R > G + 40', mr));
    box.append(ctl, row, info, el('p', { className: 'viz-credit' }, credit(P)));
    const draw = () => {
      const f = sl.v / 100, n = P.w * P.h, img = new Uint8ClampedArray(P.rgba.length), a = new Uint8ClampedArray(n), b = new Uint8ClampedArray(n);
      const lo = h1.v, hi = h2.v; let ca = 0, cb = 0;
      for (let i = 0; i < n; i++) {
        const R = Math.round(P.rgba[4 * i] * f), G = Math.round(P.rgba[4 * i + 1] * f), B = Math.round(P.rgba[4 * i + 2] * f);
        img.set([R, G, B, 255], 4 * i);
        const [h, s, v] = IP.hsv(R, G, B), inH = lo <= hi ? (h >= lo && h <= hi) : (h >= lo || h <= hi);
        if (inH && s >= ss.v && v >= vv.v) { a[i] = 255; ca++; }
        if (R >= 150 && R > G + 40) { b[i] = 255; cb++; }
      }
      putRGBA(src, img, P.w, P.h); putGray(mh, a, P.w, P.h); putGray(mr, b, P.w, P.h);
      sl.set(sl.v + '%'); h1.set(lo); h2.set(hi); ss.set(ss.v); vv.set(vv.v);
      info.innerHTML = `HSV เลือกได้ <b>${ca.toLocaleString()}</b> pixel ส่วนกฎ RGB เลือกได้ <b>${cb.toLocaleString()}</b> pixel` +
        (lo > hi ? ` (ช่วง H ${lo}–179 รวมกับ 0–${hi} เพราะสีแดงอยู่ที่สองปลาย)` : '') +
        `<br>ลองลดแสงเหลือ 50% จะเห็นว่า HSV แทบไม่เปลี่ยน เพราะ H และ S คงที่ แต่กฎ RGB หายเกือบหมด เพราะค่า R ลดลงตามแสง`;
    };
    [sl, h1, h2, ss, vv].forEach(s => s.inp.oninput = draw); draw();
  }

  /* ---------- 4. histogram lab ---------- */
  const OPS = {          // f(param, hist) → raw formula r → s (before clipping); equalize is built directly
    none:     { name: 'ไม่แปลง', p: null, f: () => r => r },
    bright:   { name: 'ความสว่าง s = r + b', p: ['b', -120, 120, 5, 60], f: b => r => r + b },
    contrast: { name: 'contrast s = a × r', p: ['a', 0.2, 3, 0.1, 1.5], f: a => r => a * r },
    negative: { name: 'negative s = 255 − r', p: null, f: () => r => 255 - r },
    log:      { name: 'log s = c × log(1 + r)', p: null, f: () => r => 255 * Math.log(1 + r) / Math.log(256) },
    gamma:    { name: 'gamma s = 255 (r/255)^γ', p: ['γ', 0.2, 3, 0.05, 0.5], f: g => r => 255 * (r / 255) ** g },
    stretch:  { name: 'stretch ตัดหัวท้าย p%', p: ['p (%)', 0, 5, 0.5, 0],
                f: (p, h) => { const lo = IP.percentile(h, p), hi = IP.percentile(h, 100 - p); return hi > lo ? r => (r - lo) * 255 / (hi - lo) : r => r; } },
    equalize: { name: 'histogram equalization', p: null, lut: (_, h) => IP.equalizeLut(h) },
  };
  async function histlab(box, keys) {
    // layout: [ภาพเดิม + histogram + สถิติ] → [กราฟการแปลง] → [ภาพใหม่ + histogram + สถิติ]
    const a = el('canvas', { className: 'viz-img viz-thumb' }), b = el('canvas', { className: 'viz-img viz-thumb' });
    const ha = el('canvas', { className: 'viz-hist' }), hb = el('canvas', { className: 'viz-hist' }), cu = el('canvas', { className: 'viz-curve' });
    const sa = el('div', { className: 'viz-stat' }), sb = el('div', { className: 'viz-stat' });
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const sel = el('select', { className: 'viz-sel' }); sel.setAttribute('aria-label', 'เลือกการแปลง');
    Object.entries(OPS).forEach(([k, o]) => sel.append(el('option', { value: k }, o.name)));
    const ps = slider('ค่า', 0, 1, 1, 0);
    const ctl = el('div', { className: 'viz-ctl' }), ctl2 = el('div', { className: 'viz-ctl' });
    const labels = keys.map(k => k === 'bright' ? 'ถ่ายเกินแสง (จำลอง)' : PHOTOS[k].name);
    let P;
    const draw = () => {
      if (!P) return;                      // photo not loaded yet
      const op = OPS[sel.value], h0 = IP.hist(P.gray);
      ps.wrap.style.display = op.p ? '' : 'none';
      const f = op.f && op.f(ps.v, h0), lut = f ? IP.lut(f) : op.lut(ps.v, h0);
      const out = IP.apply(P.gray, lut), h1 = IP.hist(out), s0 = IP.stats(P.gray), s1 = IP.stats(out);
      const clip = f ? h0.reduce((n, c, r) => n + (f(r) < -0.5 || f(r) > 255.5 ? c : 0), 0) : 0;
      putGray(a, P.gray, P.w, P.h); putGray(b, out, P.w, P.h);
      drawHist(ha, h0, css('--ink-soft'), { cdf: sel.value === 'equalize' });
      drawHist(hb, h1, css('--accent'), { cdf: sel.value === 'equalize' });
      drawCurve(cu, lut);
      if (op.p) ps.set(`${op.p[0]} = ${ps.v}`);
      const stat = (st, h) => `mean <b>${fmt(st.mean)}</b>, std <b>${fmt(st.std)}</b><br>ช่วงค่า ${st.lo}–${st.hi}, ใช้ ${h.filter(Boolean).length} ระดับ`;
      sa.innerHTML = stat(s0, h0); sb.innerHTML = stat(s1, h1);
      info.innerHTML = (clip > 0 ? `<b>สูตรให้ค่าเกิน 0–255 แล้วถูก clip ${clip.toLocaleString()} pixel (${fmt(100 * clip / s1.n)}%)</b> ความต่างระหว่าง pixel เหล่านี้หายไปถาวร` : '') +
        (sel.value === 'equalize' ? (clip > 0 ? '<br>' : '') + 'เส้นสีแดงบน histogram คือ CDF หลัง equalize แล้ว CDF เกือบเป็นเส้นตรง' : '');
      info.style.display = info.innerHTML ? '' : 'none';
    };
    sel.onchange = () => {
      const p = OPS[sel.value].p;
      if (p) Object.assign(ps.inp, { min: p[1], max: p[2], step: p[3], value: p[4] });
      draw();
    };
    ps.inp.oninput = draw;
    const load = async k => { P = await photoOrSim(k); cap.textContent = credit(P); draw(); };
    ctl.append(chooser(keys, load, labels));
    ctl2.append(el('span', { className: 'viz-lbl' }, 'การแปลง'), sel, ps.wrap);
    const col = (title, img, hist, stat) => {
      const c = el('div', { className: 'viz-col' });
      c.append(el('div', { className: 'viz-coltitle' }, title), img, hist, stat);
      return c;
    };
    const mid = el('div', { className: 'viz-col viz-mid' });
    mid.append(el('div', { className: 'viz-coltitle' }, 'กราฟการแปลง r → s'), cu,
      el('div', { className: 'viz-stat' }, 'เส้นประคือไม่เปลี่ยน เหนือเส้นประแปลว่าสว่างขึ้น ใต้เส้นประแปลว่ามืดลง'));
    const flow = el('div', { className: 'viz-flow' });
    flow.append(col('ภาพเดิม', a, ha, sa), el('div', { className: 'viz-arrow' }, '→'), mid, el('div', { className: 'viz-arrow' }, '→'), col('ภาพใหม่', b, hb, sb));
    box.append(ctl, ctl2, flow, info, cap);
    if (box.dataset.op) { sel.value = box.dataset.op; sel.onchange(); }
    await load(keys[0]);
  }

  /* ---------- 5. equalization step by step (animated) ---------- */
  async function heqanim(box, keys) {
    const P = await photo(keys[0]), h0 = IP.hist(P.gray), lut = IP.equalizeLut(h0), out = IP.apply(P.gray, lut), h1 = IP.hist(out);
    const img = el('canvas', { className: 'viz-img' }), hc = el('canvas', { className: 'viz-hist tall' }), cu = el('canvas', { className: 'viz-curve' });
    const msg = el('div', { className: 'viz-info' });
    const nav = el('div', { className: 'viz-ctl viz-nav' });
    const bPrev = el('button', { type: 'button', className: 'viz-btn' }, '◀'), bNext = el('button', { type: 'button', className: 'viz-btn' }, '▶'),
      bPlay = el('button', { type: 'button', className: 'viz-btn' }, '▶▶ เล่นทั้งหมด'), cnt = el('span', { className: 'viz-cnt' });
    nav.append(bPrev, bNext, bPlay, cnt);
    const row = el('div', { className: 'viz-row three' });
    row.append(panel('ภาพ', img), panel('histogram', hc), panel('ตารางแปลง r → s', cu));
    box.append(nav, row, msg, el('p', { className: 'viz-credit' }, credit(P)));
    const N = P.gray.length, cdf = []; h0.reduce((s, c, v) => (cdf[v] = s + c), 0);
    const lo = IP.percentile(h0, 1), hi = IP.percentile(h0, 99);
    const steps = [
      `<b>ขั้นที่ 1: histogram</b> นับจำนวน pixel ของแต่ละค่า ภาพนี้มี pixel 98% อยู่ในช่วง ${lo}–${hi} กองแคบแบบนี้แปลว่า contrast ต่ำ`,
      `<b>ขั้นที่ 2: PDF และ CDF</b> PDF คือ <span class="frac"><span>จำนวน</span><span>${N.toLocaleString()}</span></span> ส่วน CDF (เส้นสีแดง) คือผลบวกสะสมจากซ้ายไปขวา ซึ่งจะชันตรงที่มี pixel มาก`,
      `<b>ขั้นที่ 3: ตารางแปลง</b> ค่าใหม่ = <span class="frac"><span>CDF − CDF<sub>min</sub></span><span>N − CDF<sub>min</sub></span></span> × 255 ตารางนี้ก็คือ CDF ที่ยืดให้สูงถึง 255 พอดี`,
      `<b>ขั้นที่ 4: ย้ายแท่ง</b> ทุกแท่งย้ายไปอยู่ที่ค่าใหม่ของตัวเอง แต่แท่งแตกออกไม่ได้ จึงเกิดช่องว่างระหว่างแท่ง`,
      `<b>ขั้นที่ 5: ผลลัพธ์</b> histogram กระจายเต็มช่วง 0–255 และ CDF ใหม่เกือบเป็นเส้นตรง ค่า std เพิ่มจาก ${fmt(IP.stats(P.gray).std)} เป็น ${fmt(IP.stats(out).std)}`,
    ];
    let k = 0, timer = null;
    const ident = IP.lut(r => r);
    const frame = (k, t) => {           // t in 0..1 = animation progress within step
      const x = hc.getContext('2d');
      if (k === 0) { putGray(img, P.gray, P.w, P.h); drawHist(hc, h0, css('--ink-soft'), { h: 170 }); drawCurve(cu, ident); }
      if (k === 1) {
        drawHist(hc, h0, css('--ink-soft'), { h: 170 });
        const H = 170, upto = Math.round(255 * t); x.strokeStyle = css('--wrong'); x.lineWidth = 2; x.beginPath();
        for (let v = 0; v <= upto; v++) { const y = H - 16 - cdf[v] / N * (H - 18); v ? x.lineTo(v * 2, y) : x.moveTo(0, y); }
        x.stroke(); drawCurve(cu, ident);
      }
      if (k === 2) { drawHist(hc, h0, css('--ink-soft'), { h: 170, cdf: true }); drawCurve(cu, ident.map((r, i) => Math.round(r + (lut[i] - r) * t)), ident); }
      if (k === 3) {
        const moved = new Array(256).fill(0);
        h0.forEach((c, v) => { if (c) moved[Math.round(v + (lut[v] - v) * t)] += c; });
        drawHist(hc, moved, css('--accent'), { h: 170, under: h0 }); drawCurve(cu, lut, ident);
        const mix = new Uint8ClampedArray(N); for (let i = 0; i < N; i++) mix[i] = P.gray[i] + (out[i] - P.gray[i]) * t;
        putGray(img, mix, P.w, P.h);
      }
      if (k === 4) { putGray(img, out, P.w, P.h); drawHist(hc, h1, css('--accent'), { h: 170, cdf: true, under: h0 }); drawCurve(cu, lut, ident); }
    };
    const go = (to, animate) => {
      k = Math.max(0, Math.min(steps.length - 1, to));
      msg.innerHTML = steps[k]; cnt.textContent = `${k + 1} / ${steps.length}`;
      bPrev.disabled = k === 0; bNext.disabled = k === steps.length - 1;
      if (!animate || still || ![1, 2, 3].includes(k)) return frame(k, 1);
      const t0 = performance.now();
      const tick = now => { const t = Math.min(1, (now - t0) / 1200); frame(k, t); if (t < 1) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    };
    bPrev.onclick = () => { clearInterval(timer); go(k - 1, false); };
    bNext.onclick = () => { clearInterval(timer); go(k + 1, true); };
    bPlay.onclick = () => { clearInterval(timer); go(0, false); timer = setInterval(() => { if (k >= steps.length - 1) return clearInterval(timer); go(k + 1, true); }, still ? 900 : 1900); };
    go(0, false);
  }

  /* ---------- 6. match photo to histogram ---------- */
  async function histmatch(box, keys) {
    const ps = await Promise.all(keys.map(photoOrSim));
    const order = ps.map((_, i) => i).sort(() => Math.random() - 0.5);   // histogram i shows photo order[i]
    const imgs = el('div', { className: 'viz-row four' }), hists = el('div', { className: 'viz-row four viz-gap' });
    const sels = ps.map((p, i) => {
      const cv = el('canvas', { className: 'viz-img viz-thumb' }); putGray(cv, p.gray, p.w, p.h);
      const s = el('select', { className: 'viz-sel' }); s.setAttribute('aria-label', `histogram ของภาพ ${'ABCD'[i]}`);
      s.append(el('option', { value: '' }, 'histogram ที่…'), ...order.map((_, j) => el('option', { value: j }, `หมายเลข ${j + 1}`)));
      const f = panel(`ภาพ ${'ABCD'[i]}`, cv); f.append(s); imgs.append(f); return s;
    });
    order.forEach((pi, j) => { const hc = el('canvas', { className: 'viz-hist' }); drawHist(hc, IP.hist(ps[pi].gray), css('--accent')); hists.append(panel(`histogram หมายเลข ${j + 1}`, hc)); });
    const check = el('button', { type: 'button', className: 'viz-btn' }, 'ตรวจคำตอบ'), msg = el('div', { className: 'viz-info' });
    const why = { hubble: 'มืดมาก histogram กองชิดซ้าย', camera: 'contrast สูง histogram กระจายถึงสองปลาย', chelsea: 'contrast ต่ำ histogram กองแคบอยู่ตรงกลาง', bright: 'สว่างเกิน histogram กองทางขวาและมีแท่งสูงที่ 255', rocket: 'ค่อนข้างมืด histogram กองทางซ้ายแต่กว้างกว่าภาพ Hubble' };
    check.onclick = () => {
      let ok = 0;
      const lines = ps.map((p, i) => { const right = order.indexOf(i), got = sels[i].value === '' ? -1 : +sels[i].value; if (got === right) ok++;
        return `${got === right ? '✔' : '✘'} ภาพ ${'ABCD'[i]} → หมายเลข ${right + 1} เพราะ${why[p.key] || ''}`; });
      msg.innerHTML = `<b>ถูก ${ok} / ${ps.length}</b><br>` + lines.join('<br>');
    };
    const ctl = el('div', { className: 'viz-ctl' }); ctl.append(check);
    box.append(imgs, hists, ctl, msg, el('p', { className: 'viz-credit' }, 'ภาพ: ' + ps.map(p => p.name + ' (' + p.credit + ')').join(', ')));
  }

  /* ---------- 7. noise + filter on a real photo (session 3) ---------- */
  async function filterlab(box, keys) {
    const cvs = [0, 1, 2].map(() => el('canvas', { className: 'viz-img viz-thumb' }));
    const zs = [0, 1, 2].map(() => el('canvas', { className: 'viz-img viz-px viz-zoomsm' }));
    const st = [0, 1, 2].map(() => el('div', { className: 'viz-stat' }));
    const nsel = el('select', { className: 'viz-sel' }), fsel = el('select', { className: 'viz-sel' });
    nsel.setAttribute('aria-label', 'เลือกสัญญาณรบกวน'); fsel.setAttribute('aria-label', 'เลือกตัวกรอง');
    [['none', 'ไม่มี'], ['gauss', 'Gaussian noise'], ['sp', 'salt-and-pepper']].forEach(([v, t]) => nsel.append(el('option', { value: v }, t)));
    [['none', 'ไม่กรอง'], ['mean', 'mean filter'], ['gauss', 'Gaussian filter'], ['median', 'median filter'], ['unsharp', 'unsharp masking (เพิ่มความคม)']].forEach(([v, t]) => fsel.append(el('option', { value: v }, t)));
    const ns = slider('ความแรง', 0, 1, 1, 0), fs = slider('ขนาด', 0, 1, 1, 0);
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const NOISE = { none: null, gauss: ['σ', 5, 50, 5, 20], sp: ['%', 1, 20, 1, 5] };
    const FILT = { none: null, mean: ['k', 3, 9, 2, 3], gauss: ['σ', 0.5, 3, 0.5, 1], median: ['k', 3, 7, 2, 3], unsharp: ['ความแรง', 0.5, 3, 0.5, 1] };
    let P, zc = null;
    const setRange = (sl, spec) => { sl.wrap.style.display = spec ? '' : 'none'; if (spec) Object.assign(sl.inp, { min: spec[1], max: spec[2], step: spec[3], value: spec[4] }); };
    const zoom = (cv, g) => {               // 60 × 60 crop around the chosen point, drawn 4× with no smoothing
      const n = 60, x0 = Math.max(0, Math.min(P.w - n, zc[0] - n / 2)), y0 = Math.max(0, Math.min(P.h - n, zc[1] - n / 2)), sub = new Uint8ClampedArray(n * n);
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) sub[r * n + c] = g[(y0 + r) * P.w + x0 + c];
      putGray(cv, sub, n, n); return [x0, y0, n];
    };
    const mark = (cv, g, z) => { putGray(cv, g, P.w, P.h); const x = cv.getContext('2d'); x.strokeStyle = css('--wrong'); x.lineWidth = 2; x.strokeRect(z[0], z[1], z[2], z[2]); };
    const draw = () => {
      if (!P) return;
      const W = P.w, H = P.h, clean = P.gray;
      const noisy = nsel.value === 'gauss' ? IP.noiseGauss(clean, ns.v) : nsel.value === 'sp' ? IP.noiseSP(clean, ns.v) : clean;
      let out = noisy;
      if (fsel.value === 'mean') out = IP.box(noisy, W, H, fs.v);
      if (fsel.value === 'gauss') out = IP.gauss(noisy, W, H, fs.v);
      if (fsel.value === 'median') out = IP.median(noisy, W, H, fs.v);
      if (fsel.value === 'unsharp') { const b = IP.gauss(noisy, W, H, 1.5); out = new Uint8ClampedArray(noisy.length); for (let i = 0; i < out.length; i++) out[i] = Math.round(noisy[i] + fs.v * (noisy[i] - b[i])); }
      [clean, noisy, out].forEach((g, i) => { const z = zoom(zs[i], g); mark(cvs[i], g, z); });
      const e1 = IP.mae(noisy, clean), e2 = IP.mae(out, clean);
      st[0].innerHTML = 'ภาพที่ใช้เทียบ (ไม่มีสัญญาณรบกวน)';
      st[1].innerHTML = `ต่างจากต้นฉบับเฉลี่ย <b>${fmt(e1)}</b> ต่อ pixel`;
      st[2].innerHTML = `ต่างจากต้นฉบับเฉลี่ย <b>${fmt(e2)}</b> ต่อ pixel`;
      const N = NOISE[nsel.value], F = FILT[fsel.value];
      if (N) ns.set(`${N[0]} = ${ns.v}`); if (F) fs.set(fsel.value === 'mean' || fsel.value === 'median' ? `${fs.v} × ${fs.v}` : `${F[0]} = ${fs.v}`);
      const better = e2 < e1 - 0.05, worse = e2 > e1 + 0.05;
      info.innerHTML = fsel.value === 'none' ? 'เลือกตัวกรองเพื่อดูว่าลดสัญญาณรบกวนได้แค่ไหน ยิ่งตัวเลขความต่างน้อยยิ่งใกล้ภาพต้นฉบับ' :
        fsel.value === 'unsharp' ? 'unsharp masking ไม่ได้ลด noise แต่เพิ่มความคม จึงขยาย noise ให้ชัดขึ้นด้วย ลองใช้กับภาพที่ไม่มีสัญญาณรบกวน' :
        better ? `ตัวกรองนี้ลดความต่างจาก ${fmt(e1)} เหลือ ${fmt(e2)}` : worse ? `ตัวกรองนี้ทำให้ต่างจากต้นฉบับมากขึ้น (${fmt(e1)} เป็น ${fmt(e2)}) เพราะค่าที่ผิดปกติถูกเฉลี่ยกระจายไปยัง pixel รอบ ๆ และรายละเอียดของภาพก็ถูกเบลอไปด้วย` : 'ตัวกรองนี้แทบไม่เปลี่ยนความต่างจากต้นฉบับ';
    };
    nsel.onchange = () => { setRange(ns, NOISE[nsel.value]); draw(); };
    fsel.onchange = () => { setRange(fs, FILT[fsel.value]); draw(); };
    ns.inp.oninput = fs.inp.oninput = draw;
    cvs.forEach(cv => cv.addEventListener('pointerdown', e => { const b = cv.getBoundingClientRect(); zc = [Math.round((e.clientX - b.left) / b.width * P.w), Math.round((e.clientY - b.top) / b.height * P.h)]; draw(); }));
    const load = async k => { P = await photo(k); zc = zc || [Math.round(P.w * 0.45), Math.round(P.h * 0.35)]; cap.textContent = credit(P); draw(); };
    const ctl = el('div', { className: 'viz-ctl' }), c2 = el('div', { className: 'viz-ctl' }), c3 = el('div', { className: 'viz-ctl' });
    ctl.append(chooser(keys, k => { zc = null; load(k); }));
    c2.append(el('span', { className: 'viz-lbl' }, 'สัญญาณรบกวน'), nsel, ns.wrap);
    c3.append(el('span', { className: 'viz-lbl' }, 'ตัวกรอง'), fsel, fs.wrap);
    const col = (t, i) => { const c = el('div', { className: 'viz-col' }); c.append(el('div', { className: 'viz-coltitle' }, t), cvs[i], zs[i], st[i]); return c; };
    const flow = el('div', { className: 'viz-flow even' });
    flow.append(col('ภาพต้นฉบับ', 0), el('div', { className: 'viz-arrow' }, '→'), col('เติมสัญญาณรบกวน', 1), el('div', { className: 'viz-arrow' }, '→'), col('หลังกรอง', 2));
    box.append(ctl, c2, c3, flow, info, cap);
    nsel.value = box.dataset.noise || 'sp'; fsel.value = box.dataset.filter || 'median'; nsel.onchange(); fsel.onchange();
    await load(keys[0]);
  }

  /* ---------- 8. design your own 3×3 kernel (session 3) ---------- */
  async function kernellab(box, keys) {
    const PRE = {
      identity: ['identity (ไม่เปลี่ยน)', [[0, 0, 0], [0, 1, 0], [0, 0, 0]], 1],
      mean: ['mean (เบลอ)', [[1, 1, 1], [1, 1, 1], [1, 1, 1]], 9],
      gauss: ['Gaussian (เบลอนุ่ม)', [[1, 2, 1], [2, 4, 2], [1, 2, 1]], 16],
      sharpen: ['sharpen (คมขึ้น)', [[0, -1, 0], [-1, 5, -1], [0, -1, 0]], 1],
      laplace: ['Laplacian (หาขอบ)', [[0, 1, 0], [1, -4, 1], [0, 1, 0]], 1],
      vert: ['ขอบแนวตั้ง', [[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]], 1],
      emboss: ['emboss (นูน)', [[-2, -1, 0], [-1, 1, 1], [0, 1, 2]], 1],
    };
    const a = el('canvas', { className: 'viz-img viz-thumb' }), b = el('canvas', { className: 'viz-img viz-thumb' });
    const grid = el('div', { className: 'viz-kgrid' }), inputs = [];
    for (let i = 0; i < 9; i++) { const t = el('input', { type: 'number', step: 1, value: 0, className: 'viz-kin' }); t.setAttribute('aria-label', `ค่าใน kernel แถว ${(i / 3 | 0) + 1} คอลัมน์ ${i % 3 + 1}`); inputs.push(t); grid.append(t); }
    const div = el('input', { type: 'number', step: 1, value: 1, min: 1, className: 'viz-kin' }); div.setAttribute('aria-label', 'ตัวหาร');
    const kside = el('div', { className: 'viz-col viz-mid' }), note = el('div', { className: 'viz-stat' });
    const dline = el('div', { className: 'viz-kdiv' }); dline.append(el('span', {}, 'หารด้วย'), div);
    kside.append(el('div', { className: 'viz-coltitle' }, 'kernel 3 × 3'), grid, dline, note);
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    let P;
    const draw = () => {
      if (!P) return;
      const d = Math.max(1, +div.value || 1), K = [0, 1, 2].map(r => [0, 1, 2].map(c => (+inputs[r * 3 + c].value || 0) / d));
      const sum = inputs.reduce((t, x) => t + (+x.value || 0), 0) / d, f = IP.filter3(P.gray, P.w, P.h, K), out = new Uint8ClampedArray(f.length);
      const absMode = Math.abs(sum) < 1e-9;
      for (let i = 0; i < f.length; i++) out[i] = Math.round(absMode ? Math.abs(f[i]) : f[i]);
      putGray(a, P.gray, P.w, P.h); putGray(b, out, P.w, P.h);
      note.innerHTML = `ผลรวมของ kernel หลังหาร = <b>${fmt(sum)}</b>`;
      info.innerHTML = absMode ? 'ผลรวมเป็น 0 แปลว่า kernel นี้ตอบสนองต่อ<b>การเปลี่ยนแปลง</b> พื้นที่เรียบจะได้ใกล้ 0 (ดำ) และขอบจะสว่าง ผลมีทั้งค่าบวกและค่าลบ ภาพนี้จึงแสดงเป็นค่าสัมบูรณ์' :
        Math.abs(sum - 1) < 1e-9 ? 'ผลรวมเป็น 1 ความสว่างโดยรวมของภาพจึงเท่าเดิม' :
        sum > 1 ? 'ผลรวมมากกว่า 1 ภาพจะสว่างขึ้นทั้งภาพ' : 'ผลรวมน้อยกว่า 1 ภาพจะมืดลงทั้งภาพ';
    };
    const setK = key => { const [, K, d] = PRE[key]; K.flat().forEach((v, i) => inputs[i].value = v); div.value = d; draw(); };
    inputs.forEach(t => t.oninput = draw); div.oninput = draw;
    const pre = chooser(Object.keys(PRE), setK, Object.values(PRE).map(p => p[0]));
    const load = async k => { P = await photo(k); cap.textContent = credit(P); draw(); };
    const ctl = el('div', { className: 'viz-ctl' }), c2 = el('div', { className: 'viz-ctl' });
    ctl.append(chooser(keys, load)); c2.append(el('span', { className: 'viz-lbl' }, 'ตัวอย่าง kernel'), pre);
    const col = (t, cv) => { const c = el('div', { className: 'viz-col' }); c.append(el('div', { className: 'viz-coltitle' }, t), cv); return c; };
    const flow = el('div', { className: 'viz-flow' });
    flow.append(col('ภาพเดิม', a), el('div', { className: 'viz-arrow' }, '→'), kside, el('div', { className: 'viz-arrow' }, '→'), col('ผลลัพธ์', b));
    box.append(ctl, c2, flow, info, cap);
    pre.querySelectorAll('.viz-btn')[1].click();          // start on "mean" with its button shown as selected
    await load(keys[0]);
  }

  /* ---------- 9. edge detectors on a real photo (session 4) ---------- */
  function absU8(f, scale = 1) { const o = new Uint8ClampedArray(f.length); for (let i = 0; i < f.length; i++) o[i] = Math.round(Math.abs(f[i]) * scale); return o; }
  async function edgelab(box, keys) {
    const a = el('canvas', { className: 'viz-img viz-thumb' }), b = el('canvas', { className: 'viz-img viz-thumb' });
    const sa = el('div', { className: 'viz-stat' }), sb = el('div', { className: 'viz-stat' });
    const op = el('select', { className: 'viz-sel' }); op.setAttribute('aria-label', 'เลือกตัวหาขอบ');
    [['gx', 'Sobel Gx (ขอบแนวตั้ง)'], ['gy', 'Sobel Gy (ขอบแนวนอน)'], ['mag', 'Sobel ขนาดของ gradient'], ['prewitt', 'Prewitt ขนาดของ gradient'], ['lap', 'Laplacian'], ['canny', 'Canny']].forEach(([v, t]) => op.append(el('option', { value: v }, t)));
    const nz = slider('noise σ', 0, 30, 5, 0), bl = slider('เบลอก่อน σ', 0, 3, 0.5, 0), lo = slider('Canny ต่ำ', 0, 200, 5, 50), hi = slider('Canny สูง', 0, 400, 5, 150);
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    let P;
    const draw = () => {
      if (!P) return;
      const W = P.w, H = P.h;
      let g = nz.v ? IP.noiseGauss(P.gray, nz.v) : P.gray;
      if (bl.v) g = IP.gauss(g, W, H, bl.v);
      lo.wrap.style.display = hi.wrap.style.display = op.value === 'canny' ? '' : 'none';
      let out, note = '';
      if (op.value === 'gx' || op.value === 'gy' || op.value === 'mag') {
        const { gx, gy } = IP.sobel(g, W, H);
        if (op.value === 'mag') { const m = new Float32Array(gx.length); for (let i = 0; i < m.length; i++) m[i] = Math.hypot(gx[i], gy[i]); out = absU8(m, 0.25); }
        else out = absU8(op.value === 'gx' ? gx : gy, 0.25);
        note = 'แสดงค่าสัมบูรณ์หาร 4 เพื่อให้อยู่ในช่วงที่มองเห็น (Sobel ให้ค่าได้สูงถึงราว 1,020)';
      } else if (op.value === 'prewitt') {
        const gx = IP.filter3(g, W, H, [[-1, 0, 1], [-1, 0, 1], [-1, 0, 1]]), gy = IP.filter3(g, W, H, [[-1, -1, -1], [0, 0, 0], [1, 1, 1]]), m = new Float32Array(gx.length);
        for (let i = 0; i < m.length; i++) m[i] = Math.hypot(gx[i], gy[i]); out = absU8(m, 1 / 3);
        note = 'แสดงค่าสัมบูรณ์หาร 3 เพื่อให้อยู่ในช่วงที่มองเห็น';
      } else if (op.value === 'lap') {
        const L = IP.filter3(g, W, H, [[0, 1, 0], [1, -4, 1], [0, 1, 0]]); out = absU8(L, 1);
        note = `ความแปรปรวนของ Laplacian = <b>${Math.round(IP.variance(L)).toLocaleString()}</b> ยิ่งภาพเบลอค่ายิ่งต่ำ (ใช้ตรวจภาพเบลอในโปรเจกต์)`;
      } else {
        out = IP.canny(g, W, H, lo.v, hi.v); let e = 0; for (const v of out) if (v) e++;
        note = `Canny ได้ขอบ <b>${e.toLocaleString()}</b> pixel (${fmt(100 * e / out.length)}% ของภาพ)`;
      }
      putGray(a, g, W, H); putGray(b, out, W, H);
      nz.set(nz.v ? `σ = ${nz.v}` : 'ไม่เติม'); bl.set(bl.v ? `σ = ${bl.v}` : 'ไม่เบลอ'); lo.set(lo.v); hi.set(hi.v);
      sa.innerHTML = nz.v ? `เติม Gaussian noise σ = ${nz.v}` : 'ภาพไม่มี noise'; sb.innerHTML = note;
      info.innerHTML = nz.v && !bl.v ? 'ภาพมี noise แต่ยังไม่ได้เบลอ ตัวหาขอบจะเห็นจุด noise เป็นขอบไปทั่วภาพ ลองเพิ่ม "เบลอก่อน" เป็น σ = 1 หรือ 2' :
        nz.v && bl.v ? 'การเบลอก่อนช่วยให้ตัวหาขอบเห็นเฉพาะขอบจริง แต่ถ้าเบลอมากเกินไป ขอบเล็ก ๆ ก็จะหายไปด้วย' : 'ลองเติม noise แล้วดูว่าตัวหาขอบแต่ละแบบไวต่อ noise แค่ไหน';
    };
    op.onchange = draw; [nz, bl, lo, hi].forEach(x => x.inp.oninput = draw);
    const load = async k => { P = await photo(k); cap.textContent = credit(P); draw(); };
    const c1 = el('div', { className: 'viz-ctl' }), c2 = el('div', { className: 'viz-ctl' }), c3 = el('div', { className: 'viz-ctl' });
    c1.append(chooser(keys, load)); c2.append(el('span', { className: 'viz-lbl' }, 'ตัวหาขอบ'), op, lo.wrap, hi.wrap); c3.append(nz.wrap, bl.wrap);
    const col = (t, cv, st) => { const c = el('div', { className: 'viz-col' }); c.append(el('div', { className: 'viz-coltitle' }, t), cv, st); return c; };
    const flow = el('div', { className: 'viz-row' });
    flow.append(col('ภาพที่ป้อนเข้า', a, sa), col('ผลการหาขอบ', b, sb));
    box.append(c1, c2, c3, flow, info, cap);
    op.value = box.dataset.op || 'mag';
    await load(keys[0]);
  }

  /* ---------- 10. Canny step by step (session 4) ---------- */
  async function cannysteps(box, keys) {
    const P = await photo(keys[0]), W = P.w, H = P.h, lo = 30, hi = 90;
    const blur = IP.gauss(P.gray, W, H, 1.4), st = IP.canny(blur, W, H, lo, hi, true);
    const img = el('canvas', { className: 'viz-img viz-thumb' }), zoom = el('canvas', { className: 'viz-img viz-px viz-zoomsm' });
    img.getContext('2d', { willReadFrequently: true });       // the zoom reads pixels back on every step
    const msg = el('div', { className: 'viz-info' }), nav = el('div', { className: 'viz-ctl viz-nav' });
    const bPrev = el('button', { type: 'button', className: 'viz-btn' }, '◀'), bNext = el('button', { type: 'button', className: 'viz-btn' }, '▶'), cnt = el('span', { className: 'viz-cnt' });
    nav.append(bPrev, bNext, cnt);
    const row = el('div', { className: 'viz-row' });
    const c1 = el('div', { className: 'viz-col' }); c1.append(el('div', { className: 'viz-coltitle' }, 'ทั้งภาพ'), img);
    const c2 = el('div', { className: 'viz-col' }); c2.append(el('div', { className: 'viz-coltitle' }, 'ขยายกรอบแดง'), zoom);
    row.append(c1, c2);
    box.append(nav, row, msg, el('p', { className: 'viz-credit' }, credit(P)));
    const count = a => { let e = 0; for (const v of a) if (v) e++; return e; };
    const scaleMag = f => absU8(f, 0.25);
    const dbl = new Uint8ClampedArray(W * H * 4);              // weak = accent colour, strong = white
    const acc = css('--accent').match(/[0-9a-f]{2}/gi).map(h => parseInt(h, 16));
    for (let i = 0; i < W * H; i++) { const v = st.dbl[i]; dbl.set(v === 2 ? [255, 255, 255, 255] : v === 1 ? [...acc, 255] : [0, 0, 0, 255], 4 * i); }
    const steps = [
      ['ภาพต้นฉบับ', P.gray, 'ภาพเทาที่จะหาขอบ'],
      ['ขั้นที่ 1: เบลอด้วย Gaussian σ = 1.4', blur, 'ลด noise ก่อน เพราะการหาอนุพันธ์ไวต่อ noise มาก'],
      ['ขั้นที่ 2: ขนาดของ gradient', scaleMag(st.mag), 'Sobel หา Gx และ Gy แล้วรวมเป็นขนาด |Gx| + |Gy| ขอบหนาหลาย pixel'],
      ['ขั้นที่ 3: non-maximum suppression', scaleMag(st.nms), `เก็บเฉพาะจุดที่มากที่สุดตามทิศของ gradient ขอบจึงบางเหลือ 1 pixel (เหลือ ${count(st.nms).toLocaleString()} จุดที่ไม่เป็น 0)`],
      ['ขั้นที่ 4: double threshold', null, `สีขาวคือขอบแข็ง (มากกว่า ${hi}) สีชมพูคือขอบอ่อน (ระหว่าง ${lo} ถึง ${hi}) นอกนั้นตัดทิ้ง`],
      ['ขั้นที่ 5: hysteresis', st.out, `เก็บขอบอ่อนเฉพาะที่ต่อกับขอบแข็ง ได้ขอบสุดท้าย ${count(st.out).toLocaleString()} pixel (ตรงกับ cv2.Canny)`],
    ];
    let k = 0, zc = [Math.round(W * 0.45), Math.round(H * 0.3)];
    const show = () => {
      const [t, g, d] = steps[k], n = 64, x0 = Math.max(0, Math.min(W - n, zc[0] - n / 2)), y0 = Math.max(0, Math.min(H - n, zc[1] - n / 2));
      if (g) putGray(img, g, W, H); else putRGBA(img, dbl, W, H);
      const zx = zoom; zx.width = zx.height = n; const sub = img.getContext('2d').getImageData(x0, y0, n, n); zx.getContext('2d').putImageData(sub, 0, 0);
      const x = img.getContext('2d'); x.strokeStyle = css('--wrong'); x.lineWidth = 2; x.strokeRect(x0, y0, n, n);
      msg.innerHTML = `<b>${t}</b> ${d}`; cnt.textContent = `${k + 1} / ${steps.length}`; bPrev.disabled = k === 0; bNext.disabled = k === steps.length - 1;
    };
    bPrev.onclick = () => { k = Math.max(0, k - 1); show(); }; bNext.onclick = () => { k = Math.min(steps.length - 1, k + 1); show(); };
    img.addEventListener('pointerdown', e => { const b = img.getBoundingClientRect(); zc = [Math.round((e.clientX - b.left) / b.width * W), Math.round((e.clientY - b.top) / b.height * H)]; show(); });
    show();
  }

  /* ---------- 11. global / Otsu / adaptive threshold (session 4) ---------- */
  async function threshlab(box, keys) {
    const a = el('canvas', { className: 'viz-img viz-thumb' }), b = el('canvas', { className: 'viz-img viz-thumb' }), hc = el('canvas', { className: 'viz-hist' });
    const sa = el('div', { className: 'viz-stat' }), sb = el('div', { className: 'viz-stat' });
    const m = el('select', { className: 'viz-sel' }); m.setAttribute('aria-label', 'เลือกวิธี threshold');
    [['global', 'global threshold (เลือก T เอง)'], ['otsu', 'Otsu (เลือก T ให้อัตโนมัติ)'], ['adaptive', 'adaptive (T ต่างกันในแต่ละบริเวณ)']].forEach(([v, t]) => m.append(el('option', { value: v }, t)));
    const t = slider('T', 0, 255, 1, 100), bs = slider('ขนาดบริเวณ', 3, 51, 2, 25), cc = slider('C', 0, 20, 1, 5);
    const uneven = el('label', { className: 'viz-sl' }); const ub = el('input', { type: 'checkbox', checked: true }); uneven.append(ub, el('span', {}, 'จำลองแสงไม่สม่ำเสมอ (ซ้ายมืด ขวาสว่าง)'));
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    let P;
    const draw = () => {
      if (!P) return;
      const W = P.w, H = P.h, g = new Uint8ClampedArray(W * H);
      for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) g[r * W + c] = ub.checked ? Math.round(P.gray[r * W + c] * (0.3 + 0.7 * c / (W - 1))) : P.gray[r * W + c];
      const h = IP.hist(g), o = IP.otsu(h);
      t.wrap.style.display = m.value === 'global' ? '' : 'none'; bs.wrap.style.display = cc.wrap.style.display = m.value === 'adaptive' ? '' : 'none';
      let out, T = null;
      if (m.value === 'adaptive') out = IP.adaptiveMean(g, W, H, bs.v, cc.v);
      else { T = m.value === 'otsu' ? o.T : t.v; out = new Uint8ClampedArray(g.length); for (let i = 0; i < g.length; i++) out[i] = g[i] > T ? 255 : 0; }
      putGray(a, g, W, H); putGray(b, out, W, H);
      drawHist(hc, h, css('--ink-soft'), { marks: T === null ? [] : [T] });
      if (m.value === 'otsu') {                      // overlay the between-class variance curve, peak = Otsu's T
        const x = hc.getContext('2d'), Hh = hc.height, mx = Math.max(...o.curve) || 1;
        x.strokeStyle = css('--good'); x.lineWidth = 2; x.beginPath();
        o.curve.forEach((v, i) => { const y = Hh - 16 - v / mx * (Hh - 18); i ? x.lineTo(i * 2, y) : x.moveTo(0, y); }); x.stroke();
      }
      let white = 0; for (const v of out) if (v) white++;
      t.set(t.v); bs.set(`${bs.v} × ${bs.v}`); cc.set(cc.v);
      sa.innerHTML = m.value === 'adaptive' ? 'histogram ของทั้งภาพ (adaptive ไม่ได้ใช้ T เดียว)' : `เส้นประคือ T = <b>${T}</b>` + (m.value === 'otsu' ? ' เส้นสีเขียวคือความแปรปรวนระหว่างกลุ่ม จุดสูงสุดคือ T ของ Otsu' : '');
      sb.innerHTML = `pixel สีขาว ${fmt(100 * white / out.length)}% ของภาพ`;
      info.innerHTML = m.value === 'adaptive' ? 'แต่ละ pixel เทียบกับค่าเฉลี่ยของบริเวณรอบตัวลบด้วย C จึงรับมือกับแสงที่ไม่เท่ากันได้ ลองเพิ่มขนาดบริเวณหรือ C แล้วดูว่ารายละเอียดเปลี่ยนอย่างไร' :
        ub.checked ? 'เมื่อแสงไม่สม่ำเสมอ T ค่าเดียวใช้กับทั้งภาพไม่ได้ ฝั่งซ้ายที่มืดจะกลายเป็นดำทั้งหมด ฝั่งขวาที่สว่างจะกลายเป็นขาวทั้งหมด ลองเปลี่ยนเป็น adaptive' :
        'ภาพที่แสงสม่ำเสมอ T ค่าเดียวก็แยกวัตถุออกจากพื้นหลังได้พอสมควร';
    };
    m.onchange = draw; ub.onchange = draw; [t, bs, cc].forEach(x => x.inp.oninput = draw);
    const load = async k => { P = await photo(k); cap.textContent = credit(P); draw(); };
    const c1 = el('div', { className: 'viz-ctl' }), c2 = el('div', { className: 'viz-ctl' });
    c1.append(chooser(keys, load), uneven); c2.append(el('span', { className: 'viz-lbl' }, 'วิธี'), m, t.wrap, bs.wrap, cc.wrap);
    const col = (tt, ...xs) => { const c = el('div', { className: 'viz-col' }); c.append(el('div', { className: 'viz-coltitle' }, tt), ...xs); return c; };
    const flow = el('div', { className: 'viz-flow even' });
    flow.append(col('ภาพที่ป้อนเข้า', a), el('div', { className: 'viz-arrow' }, '→'), col('histogram', hc, sa), el('div', { className: 'viz-arrow' }, '→'), col('ภาพขาวดำ (binary)', b, sb));
    box.append(c1, c2, flow, info, cap);
    m.value = box.dataset.method || 'global';
    await load(keys[0]);
  }

  /* ---------- 1.7 one photo in every colour form: RGB, BGR, Gray, Binary, R/G/B, negative, H/S/V ---------- */
  async function colorspaces(box, keys) {
    const t = slider('T ของภาพ binary', 0, 255, 1, 127);
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const defs = [
      ['rgb', 'RGB (ถูกต้อง): plt.imshow(rgb)'], ['bgr', 'BGR ที่แสดงเป็น RGB: plt.imshow(cv2.imread(...)) แดงกับน้ำเงินสลับกัน'],
      ['gray', 'Gray: ค่าเดียวต่อ pixel'], ['bin', 'Binary: Gray > T เป็น 255 นอกนั้นเป็น 0'],
      ['r', 'channel R (แสดงเป็นค่าเทา)'], ['g', 'channel G (แสดงเป็นค่าเทา)'], ['b', 'channel B (แสดงเป็นค่าเทา)'], ['neg', 'Negative: 255 − ค่าเดิม'],
      ['h', 'channel H แสดงเป็นเฉดสี (S และ V เต็ม)'], ['s', 'channel S ความสด'], ['v', 'channel V ความสว่าง'], ['hsvraw', 'HSV ที่ส่งให้ plt ตรง ๆ (ผิด)'],
    ];
    const cv = {}, rows = [0, 4, 8].map(() => el('div', { className: 'viz-row four' }));
    defs.forEach(([k, tt], i) => { cv[k] = el('canvas', { className: 'viz-img viz-cross' }); rows[(i / 4) | 0].append(panel(tt, cv[k])); });
    rows.slice(1).forEach(r => r.style.marginTop = '.8rem');
    let P, F;
    const build = () => {   // all forms except binary, computed once per photo
      const n = P.w * P.h, F = {};
      for (const k of ['bgr', 'neg', 'hsvraw', 'hue']) F[k] = new Uint8ClampedArray(4 * n);
      for (const k of ['r', 'g', 'b', 'h', 's', 'v']) F[k] = new Uint8ClampedArray(n);
      for (let i = 0; i < n; i++) {
        const R = P.rgba[4 * i], G = P.rgba[4 * i + 1], B = P.rgba[4 * i + 2], [h, s, v] = IP.hsv(R, G, B);
        F.bgr.set([B, G, R, 255], 4 * i); F.neg.set([255 - R, 255 - G, 255 - B, 255], 4 * i); F.hsvraw.set([h, s, v, 255], 4 * i); F.hue.set(hueRGB(h), 4 * i);
        F.r[i] = R; F.g[i] = G; F.b[i] = B; F.h[i] = h; F.s[i] = s; F.v[i] = v;
      }
      return F;
    };
    const drawBin = () => {
      const o = new Uint8ClampedArray(P.w * P.h); for (let i = 0; i < o.length; i++) o[i] = P.gray[i] > t.v ? 255 : 0;
      putGray(cv.bin, o, P.w, P.h); t.set('T = ' + t.v);
    };
    const hueRGB = h => {   // pure colour of OpenCV hue h (0..179) at S = V = 255
      const x = (h * 2) / 60, k = n => (n + x) % 6, f = n => Math.round(255 * (1 - Math.max(0, Math.min(k(n), 4 - k(n), 1))));
      return [f(5), f(3), f(1), 255];
    };
    const show = i => {
      const R = P.rgba[4 * i], G = P.rgba[4 * i + 1], B = P.rgba[4 * i + 2], g = P.gray[i], r = (i / P.w) | 0, c = i % P.w;
      info.innerHTML = `pixel [${r}, ${c}] มีค่า RGB เป็น <b>(${R}, ${G}, ${B})</b> และ BGR เป็น <b>(${B}, ${G}, ${R})</b><br>Gray เป็น <b>${g}</b> และ Binary ที่ T = ${t.v} เป็น <b>${g > t.v ? 255 : 0}</b><br>` +
        `Negative เป็น <b>(${255 - R}, ${255 - G}, ${255 - B})</b> และ HSV เป็น <b>(${F.h[i]}, ${F.s[i]}, ${F.v[i]})</b>`;
    };
    const load = async k => {
      P = await photo(k); F = build(); cap.textContent = credit(P);
      putRGBA(cv.rgb, P.rgba, P.w, P.h); putGray(cv.gray, P.gray, P.w, P.h);
      for (const k2 of ['bgr', 'neg', 'hsvraw']) putRGBA(cv[k2], F[k2], P.w, P.h);
      putRGBA(cv.h, F.hue, P.w, P.h);
      for (const k2 of ['r', 'g', 'b', 's', 'v']) putGray(cv[k2], F[k2], P.w, P.h);
      drawBin(); show(((P.h / 2) | 0) * P.w + ((P.w / 2) | 0));
    };
    Object.values(cv).forEach(c => c.onpointermove = e => {
      if (!P) return; const b = c.getBoundingClientRect();
      const x = Math.min(P.w - 1, Math.max(0, ((e.clientX - b.left) / b.width * P.w) | 0)), y = Math.min(P.h - 1, Math.max(0, ((e.clientY - b.top) / b.height * P.h) | 0));
      show(y * P.w + x);
    });
    t.inp.oninput = drawBin;
    const ctl = el('div', { className: 'viz-ctl' }); ctl.append(chooser(keys, load), t.wrap);
    box.append(ctl, ...rows, info, cap);
    await load(keys[0]);
  }

  /* ---------- 5.1–5.2 morphology lab: erosion, dilation, opening, closing on a binary image ---------- */
  const MORPH = { erode: 'Erosion (กร่อน)', dilate: 'Dilation (ขยาย)', open: 'Opening (erosion แล้ว dilation)', close: 'Closing (dilation แล้ว erosion)',
    gradient: 'Morphological gradient (dilation − erosion)', boundary: 'ขอบวัตถุ (A − erosion ของ A)' };
  function binOf(P) {                    // object = white: dark silhouette (horse) is inverted, bright nuclei use Otsu
    if (P.key === 'horse') return Uint8ClampedArray.from(P.gray, v => v < 128 ? 255 : 0);
    const T = IP.otsu(IP.hist(P.gray)).T; return Uint8ClampedArray.from(P.gray, v => v > T ? 255 : 0);
  }
  function putDiff(cv, a, b, w, h) {     // same pixels white/black, removed = pink, added = dark rose
    cv.width = w; cv.height = h;
    const x = cv.getContext('2d'), id = x.createImageData(w, h), hex = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16));
    const rm = hex(css('--rule-2')), ad = hex(css('--accent-hot'));
    for (let i = 0; i < w * h; i++) {
      const p = a[i] > 0, q = b[i] > 0, c = p && q ? [255, 255, 255] : !p && !q ? [0, 0, 0] : p ? rm : ad;
      id.data.set([...c, 255], 4 * i);
    }
    x.putImageData(id, 0, 0);
  }
  async function morphlab(box, keys) {
    const a = el('canvas', { className: 'viz-img' }), b = el('canvas', { className: 'viz-img' }), d = el('canvas', { className: 'viz-img' });
    const info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const op = el('select', { className: 'viz-sel' }), sh = el('select', { className: 'viz-sel' });
    op.setAttribute('aria-label', 'เลือก operation'); sh.setAttribute('aria-label', 'เลือกรูปร่างของ structuring element');
    Object.entries(MORPH).forEach(([k, t]) => op.append(el('option', { value: k }, t)));
    [['rect', 'สี่เหลี่ยม'], ['cross', 'กากบาท'], ['ellipse', 'วงรี']].forEach(([k, t]) => sh.append(el('option', { value: k }, t)));
    const ks = slider('ขนาด k × k', 3, 15, 2, 3), nz = slider('noise (%)', 0, 10, 1, box.dataset.noise ? +box.dataset.noise : 0);
    let P, base;
    const noisy = () => {                // salt and pepper on the binary image, fixed seed so the picture does not jump
      const rnd = IP.rng(7), p = nz.v / 200, o = Uint8ClampedArray.from(base);
      for (let i = 0; i < o.length; i++) { const u = rnd(); if (u < p) o[i] = 0; else if (u > 1 - p) o[i] = 255; }
      return o;
    };
    const draw = () => {
      if (!P) return;
      const src = noisy(), out = IP.morphOp(src, P.w, P.h, op.value, IP.se(sh.value, ks.v));
      putGray(a, src, P.w, P.h); putGray(b, out, P.w, P.h); putDiff(d, src, out, P.w, P.h);
      ks.set(`${ks.v} × ${ks.v}`); nz.set(nz.v + '%');
      const cnt = x => x.reduce((n, v) => n + (v > 0), 0), obj = x => IP.label(x, P.w, P.h, 8).stats.length;
      const n0 = cnt(src), n1 = cnt(out);
      info.innerHTML = `pixel ของวัตถุ <b>${n0.toLocaleString()}</b> → <b>${n1.toLocaleString()}</b> และจำนวนวัตถุ (8-connected) <b>${obj(src).toLocaleString()}</b> → <b>${obj(out).toLocaleString()}</b><br>` +
        'ภาพขวาสุด สีชมพูคือ pixel ที่ถูกลบออก และสีแดงเข้มคือ pixel ที่ถูกเติมเข้ามา';
    };
    const load = async k => { P = await photo(k); base = binOf(P); cap.textContent = credit(P) + (k === 'horse' ? '' : ' แปลงเป็นภาพขาวดำด้วย Otsu'); draw(); };
    op.onchange = draw; sh.onchange = draw; ks.inp.oninput = draw; nz.inp.oninput = draw;
    const c1 = el('div', { className: 'viz-ctl' }), c2 = el('div', { className: 'viz-ctl' });
    c1.append(chooser(keys, load), nz.wrap); c2.append(el('span', { className: 'viz-lbl' }, 'operation'), op, el('span', { className: 'viz-lbl' }, 'รูปร่าง'), sh, ks.wrap);
    const row = el('div', { className: 'viz-row three' });
    row.append(panel('ภาพขาวดำที่ป้อนเข้า', a), panel('ผลลัพธ์', b), panel('เทียบกัน: ชมพู = ลบออก แดงเข้ม = เติมเข้า', d));
    box.append(c1, c2, row, info, cap);
    op.value = box.dataset.op || 'erode';
    await load(keys[0]);
  }

  /* ---------- 5.3 count objects: threshold → opening → connected components → filter by area ---------- */
  async function countlab(box, keys) {
    const P = await photo(keys[0]), n = P.w * P.h;
    const a = el('canvas', { className: 'viz-img' }), b = el('canvas', { className: 'viz-img' }), c = el('canvas', { className: 'viz-img' });
    const info = el('div', { className: 'viz-info' });
    const otsuT = IP.otsu(IP.hist(P.gray)).T;
    const t = slider('T', 5, 120, 1, otsuT), ok = slider('opening k × k', 1, 9, 2, 3), ma = slider('พื้นที่ขั้นต่ำ (pixel)', 0, 150, 5, 20);
    const conn = el('select', { className: 'viz-sel' }); conn.setAttribute('aria-label', 'เลือก connectivity');
    [['8', '8-connected'], ['4', '4-connected']].forEach(([k, s]) => conn.append(el('option', { value: k }, s)));
    const shown = Uint8ClampedArray.from(P.gray, v => Math.min(255, v * 4));       // display only: brighten ×4 so nuclei are visible
    putGray(a, shown, P.w, P.h);
    const draw = () => {
      const bin = Uint8ClampedArray.from(P.gray, v => v > t.v ? 255 : 0);
      const op = ok.v > 1 ? IP.morphOp(bin, P.w, P.h, 'open', IP.se('ellipse', ok.v)) : bin;
      putGray(b, op, P.w, P.h);
      const { lab, stats } = IP.label(op, P.w, P.h, +conn.value), keep = stats.map(s => s.area >= ma.v);
      c.width = P.w; c.height = P.h;
      const x = c.getContext('2d'), id = x.createImageData(P.w, P.h);
      for (let i = 0; i < n; i++) {
        const L = lab[i]; if (!L) { id.data.set([0, 0, 0, 255], 4 * i); continue; }
        if (!keep[L - 1]) { id.data.set([90, 90, 90, 255], 4 * i); continue; }
        const hue = (L * 137.508) % 360, f = k => { const q = (k + hue / 30) % 12; return Math.round(255 * (0.62 - 0.38 * Math.max(-1, Math.min(q - 3, 9 - q, 1)))); };
        id.data.set([f(0), f(8), f(4), 255], 4 * i);   // one colour per object (golden-angle hues), image data not theme colour
      }
      x.putImageData(id, 0, 0);
      x.strokeStyle = '#fff'; x.lineWidth = 1;
      stats.forEach((s, i) => { if (keep[i]) x.strokeRect(s.x0 - .5, s.y0 - .5, s.x1 - s.x0 + 2, s.y1 - s.y0 + 2); });
      const kept = stats.filter((_, i) => keep[i]), mean = kept.length ? kept.reduce((s, o) => s + o.area, 0) / kept.length : 0;
      t.set(`T = ${t.v}` + (t.v === otsuT ? ' (Otsu)' : '')); ok.set(ok.v > 1 ? `${ok.v} × ${ok.v}` : 'ไม่ทำ'); ma.set(ma.v);
      info.innerHTML = `พบวัตถุทั้งหมด <b>${stats.length}</b> ชิ้น ตัดชิ้นที่เล็กกว่า ${ma.v} pixel ออก ${stats.length - kept.length} ชิ้น จึงนับได้ <b>${kept.length}</b> นิวเคลียส` +
        ` พื้นที่เฉลี่ย <b>${fmt(mean)}</b> pixel<br>ชิ้นสีเทาคือชิ้นที่เล็กเกินเกณฑ์ ส่วนชิ้นที่ใหญ่ผิดปกติมักเป็นนิวเคลียสหลายอันติดกัน ซึ่ง opening และการกรองพื้นที่แยกให้ไม่ได้`;
    };
    [t, ok, ma].forEach(s => s.inp.oninput = draw); conn.onchange = draw;
    const c1 = el('div', { className: 'viz-ctl' }); c1.append(t.wrap, ok.wrap, ma.wrap, conn);
    const row = el('div', { className: 'viz-row three' });
    row.append(panel('ภาพเดิม (เพิ่มความสว่าง 4 เท่าเพื่อให้มองเห็น)', a), panel('threshold แล้ว opening', b), panel('แต่ละวัตถุคนละสี พร้อมกรอบ (bounding box)', c));
    box.append(c1, row, info, el('p', { className: 'viz-credit' }, credit(P)));
    draw();
  }

  /* ---------- 4.0 walk along one row: brightness, how much it changes, and where it jumps (= edge) ---------- */
  async function edgeprofile(box, keys) {
    const img = el('canvas', { className: 'viz-img viz-cross' }), pr = el('canvas', { className: 'viz-hist' }), df = el('canvas', { className: 'viz-hist' });
    const all = el('canvas', { className: 'viz-img' }), info = el('div', { className: 'viz-info' }), cap = el('p', { className: 'viz-credit' });
    const row = slider('แถวที่เดิน', 0, 1, 1, 0), th = slider('ถือว่าเป็นขอบเมื่อเปลี่ยนเกิน', 10, 150, 5, 60);
    let P, D;   // D = |right − left| for every pixel (whole image)
    const W = 512, H = 150, X = c => c / (P.w - 1) * (W - 1);
    const plot = (cv, ys, max, color, mark) => {
      cv.width = W; cv.height = H; const x = cv.getContext('2d'); x.clearRect(0, 0, W, H);
      if (mark !== undefined) { x.strokeStyle = css('--wrong'); x.setLineDash([4, 3]); const y = H - 14 - mark / max * (H - 24); x.beginPath(); x.moveTo(0, y); x.lineTo(W, y); x.stroke(); x.setLineDash([]); }
      x.strokeStyle = color; x.lineWidth = 2; x.beginPath();
      ys.forEach((v, c) => { const y = H - 14 - v / max * (H - 24); c ? x.lineTo(X(c), y) : x.moveTo(X(c), y); }); x.stroke();
      if (mark !== undefined) { x.fillStyle = css('--wrong'); ys.forEach((v, c) => { if (v > mark) { x.beginPath(); x.arc(X(c), H - 14 - v / max * (H - 24), 3, 0, 7); x.fill(); } }); }
      x.fillStyle = css('--ink-soft'); x.font = '11px Inter, sans-serif'; x.fillText('ซ้าย', 2, H - 2); x.textAlign = 'right'; x.fillText('ขวา', W - 2, H - 2); x.textAlign = 'left';
    };
    const draw = () => {
      if (!P) return;
      const r = row.v, g = Array.from({ length: P.w }, (_, c) => P.gray[r * P.w + c]), d = Array.from({ length: P.w }, (_, c) => D[r * P.w + c]);
      putRGBA(img, P.rgba, P.w, P.h);
      const x = img.getContext('2d');
      x.strokeStyle = css('--accent-hot'); x.lineWidth = 2; x.beginPath(); x.moveTo(0, r + .5); x.lineTo(P.w, r + .5); x.stroke();
      x.fillStyle = css('--wrong'); let n = 0;
      x.strokeStyle = '#fff'; x.lineWidth = 1.5;
      d.forEach((v, c) => { if (v > th.v) { n++; x.beginPath(); x.arc(c, r, 4.5, 0, 7); x.fill(); x.stroke(); } });
      plot(pr, g, 255, css('--accent'));
      plot(df, d, 255, css('--accent-hot'), th.v);
      const e = Uint8ClampedArray.from(D, v => v > th.v ? 255 : 0); putGray(all, e, P.w, P.h);
      const ax = all.getContext('2d'); ax.strokeStyle = css('--accent-hot'); ax.beginPath(); ax.moveTo(0, r + .5); ax.lineTo(P.w, r + .5); ax.stroke();
      row.set(r); th.set(th.v);
      info.innerHTML = `บนแถวนี้มี <b>${n}</b> จุดที่ความสว่างเปลี่ยนเกิน ${th.v} ระดับ (จุดสีแดง) ซึ่งตรงกับเส้นขอบของวัตถุในภาพ<br>` +
        'ช่วงที่กราฟบนเป็นเส้นราบ (สีเดียวกัน) กราฟล่างจะอยู่ใกล้ 0 ส่วนช่วงที่กราฟบนกระโดดขึ้นหรือลงฉับพลัน กราฟล่างจะพุ่งสูง';
    };
    const load = async k => {
      P = await photo(k); cap.textContent = credit(P);
      D = new Uint8ClampedArray(P.w * P.h);
      for (let r = 0; r < P.h; r++) for (let c = 0; c < P.w; c++) D[r * P.w + c] = Math.abs(IP.at(P.gray, P.w, P.h, r, c + 1) - IP.at(P.gray, P.w, P.h, r, c - 1));
      Object.assign(row.inp, { max: P.h - 1, value: Math.round(P.h * (+box.dataset.row || 0.5)) }); draw();
    };
    img.onpointerdown = img.onpointermove = e => {
      if (!P || (e.type === 'pointermove' && !e.buttons)) return;
      const b = img.getBoundingClientRect(); row.inp.value = Math.min(P.h - 1, Math.max(0, ((e.clientY - b.top) / b.height * P.h) | 0)); draw();
    };
    row.inp.oninput = draw; th.inp.oninput = draw;
    const ctl = el('div', { className: 'viz-ctl' }); ctl.append(chooser(keys, load), row.wrap, th.wrap);
    const top = el('div', { className: 'viz-row' });
    const col = (t, ...xs) => { const c = el('div', { className: 'viz-col' }); c.append(el('div', { className: 'viz-coltitle' }, t), ...xs); return c; };
    top.append(panel('ภาพจริง เส้นแดงคือแถวที่เดิน (ลากบนภาพเพื่อเลือกแถว)', img), col('① ความสว่างตามแถว จากซ้ายไปขวา', pr, el('div', { className: 'viz-coltitle' }, '② เปลี่ยนไปเท่าไร (ค่าทางขวาลบค่าทางซ้าย ไม่สนเครื่องหมาย)'), df));
    const bottom = el('div', { className: 'viz-row' }); bottom.style.marginTop = '.8rem';
    bottom.append(panel('③ ทำแบบเดียวกันทุกแถว แล้วระบายจุดที่เปลี่ยนเกินเกณฑ์เป็นสีขาว ก็ได้ภาพขอบ', all),
      el('div', { className: 'viz-stat' }, 'ภาพ ③ ดูเฉพาะการเปลี่ยนตามแนวนอน จึงเห็นขอบแนวตั้งชัด แต่ขอบแนวนอน (เช่น เส้นขอบฟ้า) จางกว่า<br>ถ้าทำแบบเดียวกันตามแนวตั้งด้วย แล้วรวมสองทิศเข้าด้วยกัน ก็คือแนวคิดของ Sobel ในหัวข้อ 4.1'));
    box.append(ctl, top, bottom, info, cap);
    await load(keys[0]);
  }

  const KINDS = { edgeprofile, morphlab, countlab, colorspaces, edgelab, cannysteps, threshlab, filterlab, kernellab, zoom, matrix, pixel, sampq, hsvmask, histlab, heqanim, histmatch };
  for (const box of document.querySelectorAll('.viz')) {
    const fn = KINDS[box.dataset.viz]; if (!fn) continue;
    const keys = (box.dataset.photos || 'camera').split(',');
    fn(box, keys).catch(e => { box.append(el('p', { className: 'viz-info' }, 'โหลดภาพไม่สำเร็จ: ' + e.message)); console.error(e); });
  }
})();
