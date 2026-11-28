/* Visione: caricamento OpenCV, rilevamento bordi documento, raddrizzamento prospettico, filtri. */
const Vision = (() => {
  let loading = null;
  let ready = false;

  function load() {
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'lib/opencv.js';
      s.async = true;
      s.onerror = () => { loading = null; reject(new Error('Impossibile caricare OpenCV')); };
      s.onload = () => {
        const c = window.cv;
        if (c && typeof c.then === 'function' && !c.Mat) {
          // build "modularizzata": cv è una promise/thenable
          c.then(m => { if (m && m.Mat) { try { delete m.then; } catch (e) {} window.cv = m; } });
        } else if (c && !c.Mat) {
          c.onRuntimeInitialized = () => {};
        }
        const t0 = Date.now();
        (function poll() {
          if (window.cv && window.cv.Mat && window.cv.getPerspectiveTransform) { ready = true; resolve(window.cv); return; }
          if (Date.now() - t0 > 60000) { reject(new Error('Timeout OpenCV')); return; }
          setTimeout(poll, 50);
        })();
      };
      document.head.appendChild(s);
    });
    return loading;
  }

  /* ---------- geometria ---------- */
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  // Ordina 4 punti: TL, TR, BR, BL
  function orderPts(pts) {
    const c = pts.reduce((s, p) => ({ x: s.x + p.x / 4, y: s.y + p.y / 4 }), { x: 0, y: 0 });
    const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
    // sorted: in senso orario partendo da ~ -180° (sinistra). Trova TL = min(x+y)
    let iTL = 0, best = Infinity;
    sorted.forEach((p, i) => { if (p.x + p.y < best) { best = p.x + p.y; iTL = i; } });
    return [0, 1, 2, 3].map(k => sorted[(iTL + k) % 4]);
  }

  function quadArea(q) {
    let a = 0;
    for (let i = 0; i < 4; i++) { const p = q[i], n = q[(i + 1) % 4]; a += p.x * n.y - n.x * p.y; }
    return Math.abs(a) / 2;
  }

  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cr) < 1e-9) return false;
      const s = Math.sign(cr);
      if (sign && s !== sign) return false;
      sign = s;
    }
    return true;
  }

  // ruota un punto di r quarti di giro in senso orario dentro un'immagine w×h
  function rotPt(p, w, h, r) {
    r = ((r % 4) + 4) % 4;
    let x = p.x, y = p.y, W = w, H = h;
    for (let i = 0; i < r; i++) { [x, y] = [H - y, x]; [W, H] = [H, W]; }
    return { x, y };
  }
  function rotDims(w, h, r) { return (r % 2) ? [h, w] : [w, h]; }

  function fullQuad(w, h, inset = 0) {
    const ix = w * inset, iy = h * inset;
    return [{ x: ix, y: iy }, { x: w - ix, y: iy }, { x: w - ix, y: h - iy }, { x: ix, y: h - iy }];
  }

  /* ---------- rilevamento ----------
     1) genera molti quadrilateri candidati (contorni + combinazioni di linee rette di Hough)
     2) dà a ognuno un punteggio in base a quanto i 4 lati coincidono con un bordo reale
        (contrasto netto e di segno coerente tra interno ed esterno lungo tutto il lato)
     3) tiene il migliore. */
  // parametri del punteggio (tarati su un banco di prova di scene sintetiche)
  const T = { ct: 9, signed: false, minMean: 0.55, minMin: 0, weakT: 0.35, meanExp: 2, minW: 0.5, areaExp: 0.7, darkPen: 1, debug: false,
    hLo: 12, hHi: 40, med: 7, medAll: 0, hVote: 0.05, hMin: 0.08, hGap: 0.04, nLines: 30 };

  function sampleGray(g, W, H, x, y) {
    const xi = x | 0, yi = y | 0;
    if (x < 0 || y < 0 || xi >= W - 1 || yi >= H - 1) return -1;
    const fx = x - xi, fy = y - yi, i = yi * W + xi;
    return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + W] * (1 - fx) + g[i + W + 1] * fx) * fy;
  }

  // supporto di un lato: frazione di campioni con contrasto netto e di segno coerente
  function sideSupport(g, W, H, p, q, cx, cy, d) {
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    let nx = -(q.y - p.y) / len, ny = (q.x - p.x) / len;
    const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny; } // n verso l'interno
    const N = 28;
    let pos = 0, neg = 0, valid = 0;
    for (let k = 0; k < N; k++) {
      const t = 0.06 + 0.88 * k / (N - 1);
      const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t;
      let best = 0, any = false;
      for (const s of [-1.5, 0, 1.5]) {
        const a = sampleGray(g, W, H, x + nx * (s + d), y + ny * (s + d));
        const b = sampleGray(g, W, H, x + nx * (s - d), y + ny * (s - d));
        if (a < 0 || b < 0) continue;
        any = true;
        const c = a - b;
        if (Math.abs(c) > Math.abs(best)) best = c;
      }
      if (!any) continue; // fuori immagine
      valid++;
      if (best > T.ct) pos++; else if (best < -T.ct) neg++;
    }
    // valore con segno: >0 interno più chiaro, <0 interno più scuro; campioni incoerenti penalizzano
    const v = T.signed ? (pos - neg) / Math.max(1, valid) : Math.max(pos, neg) / Math.max(1, valid);
    return valid < N * 0.5 ? v * 0.5 : v; // lato quasi tutto fuori dalla foto
  }

  function scoreQuad(g, W, H, q, frameA) {
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const d = Math.max(2, Math.min(W, H) / 160);
    const raw = [0, 1, 2, 3].map(i => sideSupport(g, W, H, q[i], q[(i + 1) % 4], cx, cy, d));
    // un foglio vero è più chiaro (o più scuro) dello sfondo lungo TUTTO il perimetro
    const sign = T.signed ? (Math.sign(raw.reduce((a, b) => a + b, 0)) || 1) : 1;
    const s = raw.map(v => Math.max(0, v * sign));
    const mean = (s[0] + s[1] + s[2] + s[3]) / 4, min = Math.min(...s);
    if (mean < T.minMean || min < T.minMin || s.filter(v => v < T.weakT).length > 1) return 0;
    return Math.pow(mean, T.meanExp) * (1 - T.minW + T.minW * min) * Math.pow(quadArea(q) / frameA, T.areaExp) * (sign > 0 ? 1 : T.darkPen);
  }

  function lineFromSeg(x1, y1, x2, y2) {
    let th = Math.atan2(y2 - y1, x2 - x1);
    if (th < 0) th += Math.PI;
    if (th >= Math.PI) th -= Math.PI;
    const nx = -Math.sin(th), ny = Math.cos(th);
    return { th, nx, ny, rho: nx * x1 + ny * y1, len: Math.hypot(x2 - x1, y2 - y1) };
  }
  function intersect(a, b) {
    const det = a.nx * b.ny - a.ny * b.nx;
    if (Math.abs(det) < 1e-6) return null;
    return { x: (a.rho * b.ny - a.ny * b.rho) / det, y: (a.nx * b.rho - a.rho * b.nx) / det };
  }
  const angDiff = (a, b) => { const d = Math.abs(a - b) % Math.PI; return Math.min(d, Math.PI - d); };

  // imageData: ImageData piccola (~300-600 px). Ritorna quad ordinato in coordinate di imageData, o null.
  function detect(imageData) {
    if (!ready) return null;
    const cv = window.cv;
    const W = imageData.width, H = imageData.height, frameA = W * H, mn = Math.min(W, H);
    const minA = frameA * 0.08;
    const mats = [];
    const M = m => (mats.push(m), m);
    const cands = [];

    const addCand = pts => {
      const q = orderPts(pts);
      for (const p of q) if (p.x < -0.03 * W || p.x > 1.03 * W || p.y < -0.03 * H || p.y > 1.03 * H) return;
      if (!isConvex(q)) return;
      const a = quadArea(q);
      if (a < minA || a > frameA * 0.995) return;
      for (let i = 0; i < 4; i++) {
        const p = q[i], a1 = q[(i + 3) % 4], b1 = q[(i + 1) % 4];
        const v1x = a1.x - p.x, v1y = a1.y - p.y, v2x = b1.x - p.x, v2y = b1.y - p.y;
        const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
        if (l2 < mn * 0.12) return;
        if (Math.abs((v1x * v2x + v1y * v2y) / (l1 * l2)) > 0.72) return; // angoli tra ~44° e ~136°
      }
      cands.push(q);
    };

    const fromContours = bin => {
      const contours = M(new cv.MatVector()), hier = M(new cv.Mat());
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        if (cv.contourArea(c) < minA * 0.7) { c.delete(); continue; }
        const hull = new cv.Mat();
        cv.convexHull(c, hull, false, true);
        const peri = cv.arcLength(c, true);
        for (const src of [c, hull]) {
          for (const eps of [0.015, 0.03, 0.05, 0.08]) {
            const ap = new cv.Mat();
            cv.approxPolyDP(src, ap, eps * peri, true);
            const n = ap.rows;
            if (n === 4) { const d = ap.data32S; addCand([{ x: d[0], y: d[1] }, { x: d[2], y: d[3] }, { x: d[4], y: d[5] }, { x: d[6], y: d[7] }]); }
            ap.delete();
            if (n <= 4) break;
          }
        }
        hull.delete(); c.delete();
      }
    };

    let best = null;
    try {
      const src = M(cv.matFromImageData(imageData));
      const gray = M(new cv.Mat());
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      // cancella il testo (scuro e sottile) prima di cercare i bordi
      const k = Math.max(3, Math.round(mn / 70)) | 1;
      const kText = M(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k)));
      const clean = M(new cv.Mat());
      cv.morphologyEx(gray, clean, cv.MORPH_CLOSE, kText);
      if (T.medAll) cv.medianBlur(clean, clean, T.medAll);
      cv.GaussianBlur(clean, clean, new cv.Size(5, 5), 0);

      const k3 = M(cv.Mat.ones(3, 3, cv.CV_8U));
      const eHi = M(new cv.Mat()), eLo = M(new cv.Mat());
      cv.Canny(clean, eHi, 40, 110);
      cv.Canny(clean, eLo, 12, 40);
      const eHiD = M(new cv.Mat());
      cv.dilate(eHi, eHiD, k3);
      fromContours(eHiD);
      const eLoD = M(new cv.Mat());
      cv.dilate(eLo, eLoD, k3);
      fromContours(eLoD);
      const th = M(new cv.Mat());
      cv.threshold(clean, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      fromContours(th);

      // linee rette (Hough) combinate a 4 a 4: trovano il foglio anche se un oggetto ne tocca il bordo
      const segs = M(new cv.Mat());
      const eH = M(new cv.Mat());
      let hsrc = clean;
      if (T.med) { hsrc = M(new cv.Mat()); cv.medianBlur(clean, hsrc, T.med); }
      cv.Canny(hsrc, eH, T.hLo, T.hHi);
      cv.HoughLinesP(eH, segs, 1, Math.PI / 180, Math.round(mn * T.hVote), mn * T.hMin, mn * T.hGap);
      const sd = segs.data32S, lines = [];
      for (let i = 0; i < segs.rows; i++) {
        const L = lineFromSeg(sd[i * 4], sd[i * 4 + 1], sd[i * 4 + 2], sd[i * 4 + 3]);
        const c = lines.find(o => angDiff(o.th, L.th) < 0.07 && Math.abs((o.nx * L.nx + o.ny * L.ny > 0 ? 1 : -1) * L.rho - o.rho) < mn * 0.02);
        if (c) c.total += L.len; else { L.total = L.len; lines.push(L); }
      }
      lines.sort((a, b) => b.total - a.total);
      if (T.debug) T.lastLines = lines.map(l => ({ th: l.th, rho: l.rho, nx: l.nx, ny: l.ny, total: l.total }));
      const top = lines.slice(0, T.nLines);
      const pairs = [];
      for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
        const a = top[i], b = top[j];
        if (angDiff(a.th, b.th) >= 0.6) continue;
        // distanza tra le due linee misurata al centro dell'immagine: lati opposti del foglio sono lontani
        const sg = a.nx * b.nx + a.ny * b.ny > 0 ? 1 : -1;
        const c0 = a.nx * W / 2 + a.ny * H / 2 - a.rho, c1 = sg * (b.nx * W / 2 + b.ny * H / 2) - sg * b.rho;
        if (Math.abs(c0 - c1) < mn * 0.18) continue;
        pairs.push([a, b]);
      }
      for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
        const [a, b] = pairs[i], [c, d] = pairs[j];
        if (angDiff(a.th, c.th) < 0.7 || angDiff(b.th, d.th) < 0.7) continue;
        const p1 = intersect(a, c), p2 = intersect(a, d), p3 = intersect(b, d), p4 = intersect(b, c);
        if (p1 && p2 && p3 && p4) addCand([p1, p2, p3, p4]);
      }

      const g = clean.data;
      const dbg = T.debug ? (T.last = []) : null;
      for (const q of cands) {
        const s = scoreQuad(g, W, H, q, frameA);
        if (dbg) dbg.push({ q, s });
        if (s > 0 && (!best || s > best.s)) best = { s, q };
      }
    } catch (e) {
      console.warn('detect error', e);
    } finally {
      mats.forEach(m => { try { m.delete(); } catch (e) {} });
    }
    return best ? best.q : null;
  }

  // Disegna una sorgente su un canvas ridotto e rileva. Ritorna quad in coordinate della sorgente.
  const _dc = document.createElement('canvas');
  function detectFrom(source, sw, sh, maxSide = 640) {
    if (!ready) return null;
    const s = Math.min(1, maxSide / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
    _dc.width = w; _dc.height = h;
    const ctx = _dc.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    const q = detect(ctx.getImageData(0, 0, w, h));
    return q ? q.map(p => ({ x: p.x / s, y: p.y / s })) : null;
  }

  /* Rifinitura degli angoli su una versione più grande della foto:
     per ogni lato cerca il punto di massimo contrasto lungo la normale, poi adatta una retta
     ai punti trovati (scartando quelli anomali) e interseca le rette adiacenti. */
  function refine(source, sw, sh, quad, refSide = 1600) {
    try {
      const s = Math.min(1, refSide / Math.max(sw, sh));
      const w = Math.round(sw * s), h = Math.round(sh * s);
      _dc.width = w; _dc.height = h;
      const ctx = _dc.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(source, 0, 0, w, h);
      const d = ctx.getImageData(0, 0, w, h).data;
      const g = new Uint8Array(w * h);
      for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
      _dc.width = _dc.height = 1;
      const I = (x, y) => sampleGray(g, w, h, x, y);
      const q = quad.map(p => ({ x: p.x * s, y: p.y * s }));
      const cx = q.reduce((a, p) => a + p.x, 0) / 4, cy = q.reduce((a, p) => a + p.y, 0) / 4;
      const r = Math.max(4, Math.min(w, h) * 0.012);
      const fitted = [];
      for (let i = 0; i < 4; i++) {
        const P = q[i], Q = q[(i + 1) % 4];
        const len = Math.hypot(Q.x - P.x, Q.y - P.y);
        let nx = -(Q.y - P.y) / len, ny = (Q.x - P.x) / len;
        if ((cx - (P.x + Q.x) / 2) * nx + (cy - (P.y + Q.y) / 2) * ny < 0) { nx = -nx; ny = -ny; }
        const N = 48, found = [];
        for (let k = 0; k < N; k++) {
          const t = 0.08 + 0.84 * k / (N - 1);
          const bx = P.x + (Q.x - P.x) * t, by = P.y + (Q.y - P.y) * t;
          let best = 0, bo = 0;
          for (let o = -r; o <= r; o += 0.5) {
            let a = 0, b = 0, ok = true;
            for (const lt of [-1.5, 0, 1.5]) { // media su 3 punti lungo il lato: meno rumore
              const tx = (Q.x - P.x) / len * lt, ty = (Q.y - P.y) / len * lt;
              const va = I(bx + nx * (o + 1.5) + tx, by + ny * (o + 1.5) + ty), vb = I(bx + nx * (o - 1.5) + tx, by + ny * (o - 1.5) + ty);
              if (va < 0 || vb < 0) { ok = false; break; }
              a += va; b += vb;
            }
            if (!ok) continue;
            const c = (a - b) / 3;
            if (Math.abs(c) > Math.abs(best)) { best = c; bo = o; }
          }
          if (Math.abs(best) > 8) found.push({ x: bx + nx * bo, y: by + ny * bo, c: best });
        }
        const sign = Math.sign(found.reduce((a, p) => a + p.c, 0));
        let pts = found.filter(p => Math.sign(p.c) === sign);
        if (pts.length < N * 0.35) { fitted.push(null); continue; }
        let L = fitLine(pts);
        for (let it = 0; it < 2; it++) { // scarta i punti più lontani e riadatta
          const res = pts.map(p => Math.abs(L.nx * p.x + L.ny * p.y - L.rho)).sort((a, b) => a - b);
          const lim = Math.max(1, res[Math.floor(res.length * 0.7)]);
          pts = pts.filter(p => Math.abs(L.nx * p.x + L.ny * p.y - L.rho) <= lim);
          L = fitLine(pts);
        }
        fitted.push(L);
      }
      // lato non rifinito: tiene la retta originale
      const lineOf = i => fitted[i] || (() => { const P = q[i], Q = q[(i + 1) % 4]; return fitLine([P, Q]); })();
      const out = [];
      for (let i = 0; i < 4; i++) {
        const p = intersect(lineOf((i + 3) % 4), lineOf(i));
        if (!p || Math.hypot(p.x - q[i].x, p.y - q[i].y) > r * 1.5) return quad;
        out.push(p);
      }
      if (!isConvex(out)) return quad;
      return out.map(p => ({ x: p.x / s, y: p.y / s }));
    } catch (e) { console.warn('refine', e); return quad; }
  }

  function fitLine(pts) { // retta ai minimi quadrati totali (PCA)
    const n = pts.length;
    const mx = pts.reduce((a, p) => a + p.x, 0) / n, my = pts.reduce((a, p) => a + p.y, 0) / n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy); // direzione della retta
    const nx = -Math.sin(th), ny = Math.cos(th);
    return { nx, ny, rho: nx * mx + ny * my };
  }

  // rilevamento completo per una foto: ricerca veloce + rifinitura degli angoli
  function detectPhoto(source, sw, sh) {
    const q = detectFrom(source, sw, sh, 480);
    return q ? refine(source, sw, sh, q) : null;
  }

  /* ---------- proporzioni reali del foglio ----------
     Stima del rapporto larghezza/altezza di un rettangolo visto in prospettiva
     (Zhang & He, "Whiteboard scanning and image enhancement"), assumendo il centro
     ottico al centro della foto. Se la stima non è affidabile usa le lunghezze dei lati. */
  function outputSize(q, cx, cy) {
    const [tl, tr, br, bl] = q;
    const wNaive = Math.max(dist(tl, tr), dist(bl, br));
    const hNaive = Math.max(dist(tl, bl), dist(tr, br));
    let ratio = wNaive / hNaive;
    try {
      const P = p => [p.x - cx, p.y - cy, 1];
      const m1 = P(tl), m2 = P(tr), m3 = P(bl), m4 = P(br);
      const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      const c14 = cross(m1, m4);
      const k2 = dot(c14, m3) / dot(cross(m2, m4), m3);
      const k3 = dot(c14, m2) / dot(cross(m3, m4), m2);
      const n2 = m2.map((v, i) => k2 * v - m1[i]);
      const n3 = m3.map((v, i) => k3 * v - m1[i]);
      const zz = n2[2] * n3[2];
      let r = null;
      if (Math.abs(zz) > 1e-9) {
        const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / zz;
        const diag = Math.hypot(cx, cy) * 2;
        // focale plausibile per uno smartphone (circa 0.5–3 volte la diagonale)
        if (f2 > 0 && Math.sqrt(f2) > diag * 0.3 && Math.sqrt(f2) < diag * 5) {
          r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2 + n2[2] ** 2 * f2) / (n3[0] ** 2 + n3[1] ** 2 + n3[2] ** 2 * f2));
        }
      } else {
        r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / (n3[0] ** 2 + n3[1] ** 2));
      }
      if (r && isFinite(r) && r > ratio / 2.5 && r < ratio * 2.5) ratio = r;
    } catch (e) {}
    // conserva la risoluzione: il lato più lungo misurato resta invariato
    let ow, oh;
    if (wNaive / ratio >= hNaive) { ow = wNaive; oh = wNaive / ratio; }
    else { oh = hNaive; ow = hNaive * ratio; }
    return [Math.max(2, Math.round(ow)), Math.max(2, Math.round(oh))];
  }

  /* ---------- elaborazione ---------- */
  function applyFilter(cv, rgb, filter) {
    // rgb: Mat CV_8UC3. Ritorna nuova Mat.
    if (filter === 'original') return rgb.clone();
    // normalizzazione illuminazione: stima dello sfondo su versione ridotta
    const W = rgb.cols, H = rgb.rows;
    const s = 400 / Math.max(W, H);
    const small = new cv.Mat(), bg = new cv.Mat(), out = new cv.Mat();
    cv.resize(rgb, small, new cv.Size(Math.max(1, Math.round(W * s)), Math.max(1, Math.round(H * s))), 0, 0, cv.INTER_AREA);
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
    cv.dilate(small, small, k);
    cv.medianBlur(small, small, 15);
    cv.resize(small, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
    cv.divide(rgb, bg, out, 255);
    small.delete(); bg.delete(); k.delete();
    // contrasto: il bianco resta bianco, i toni scuri si scuriscono
    const a = 1.25;
    out.convertTo(out, -1, a, 255 * (1 - a));
    if (filter === 'magic') return out;

    const gray = new cv.Mat();
    cv.cvtColor(out, gray, cv.COLOR_RGB2GRAY);
    out.delete();
    if (filter === 'gray') return gray;

    // bianco e nero
    const bw = new cv.Mat();
    let block = Math.round(Math.min(W, H) / 30) | 1;
    block = Math.max(15, block);
    cv.adaptiveThreshold(gray, bw, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, 12);
    gray.delete();
    return bw;
  }

  /**
   * source: canvas/ImageBitmap; quad in coordinate sorgente (non ruotata); rotation: quarti di giro orari
   * opts: { filter, bright (-100..100), contrast (-100..100), maxSide }
   * Ritorna un canvas con il risultato.
   */
  function process(source, sw, sh, quad, rotation, opts = {}) {
    const cv = window.cv;
    const filter = opts.filter || 'original';
    // portiamo la sorgente in una Mat (eventualmente ridotta)
    const scale = opts.maxSide ? Math.min(1, opts.maxSide / Math.max(sw, sh)) : 1;
    const w = Math.round(sw * scale), h = Math.round(sh * scale);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    let id = ctx.getImageData(0, 0, w, h);
    c.width = c.height = 1; // libera memoria canvas

    const src = cv.matFromImageData(id);
    id = null;
    const rgb = new cv.Mat();
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    src.delete();

    const q = quad.map(p => ({ x: p.x * scale, y: p.y * scale }));
    const [tl, tr, br, bl] = q;
    const [ow, oh] = outputSize(q, w / 2, h / 2);
    const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, ow, 0, ow, oh, 0, oh]);
    const Mx = cv.getPerspectiveTransform(srcPts, dstPts);
    let warped = new cv.Mat();
    cv.warpPerspective(rgb, warped, Mx, new cv.Size(ow, oh), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    rgb.delete(); srcPts.delete(); dstPts.delete(); Mx.delete();

    const r = ((rotation % 4) + 4) % 4;
    if (r) {
      const rot = new cv.Mat();
      cv.rotate(warped, rot, [0, cv.ROTATE_90_CLOCKWISE, cv.ROTATE_180, cv.ROTATE_90_COUNTERCLOCKWISE][r]);
      warped.delete(); warped = rot;
    }

    let out = applyFilter(cv, warped, filter);
    warped.delete();

    const b = opts.bright || 0, ct = opts.contrast || 0;
    if (b || ct) {
      const a = 1 + ct / 100;
      out.convertTo(out, -1, a, 128 * (1 - a) + b);
    }

    const oc = document.createElement('canvas');
    cv.imshow(oc, out);
    out.delete();
    return oc;
  }

  return { T, load, isReady: () => ready, detect, detectFrom, detectPhoto, refine, process, orderPts, rotPt, rotDims, fullQuad, quadArea, dist };
})();
