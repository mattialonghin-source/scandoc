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

  /* ---------- rilevamento ---------- */
  // imageData: ImageData piccola (~300-800 px). Ritorna quad ordinato in coordinate di imageData, o null.
  function detect(imageData) {
    if (!ready) return null;
    const cv = window.cv;
    const W = imageData.width, H = imageData.height, frameA = W * H;
    const minA = frameA * 0.10;
    const mats = [];
    const M = m => (mats.push(m), m);
    let best = null;

    const consider = (pts) => {
      const q = orderPts(pts);
      if (!isConvex(q)) return;
      const a = quadArea(q);
      if (a < minA || a > frameA * 0.985) return;
      // scarta quadrilateri molto deformati (angoli troppo stretti)
      for (let i = 0; i < 4; i++) {
        const p = q[i], a1 = q[(i + 3) % 4], b1 = q[(i + 1) % 4];
        const v1 = { x: a1.x - p.x, y: a1.y - p.y }, v2 = { x: b1.x - p.x, y: b1.y - p.y };
        const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y));
        if (Math.abs(cos) > 0.6) return; // angolo < ~53° o > ~127°
      }
      if (!best || a > best.a) best = { a, q };
    };

    const scan = (bin) => {
      const contours = M(new cv.MatVector()), hier = M(new cv.Mat());
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const area = cv.contourArea(c);
        if (area < minA * 0.8) { c.delete(); continue; }
        const hull = new cv.Mat();
        cv.convexHull(c, hull, false, true);
        const peri = cv.arcLength(hull, true);
        for (const eps of [0.02, 0.035, 0.05, 0.08]) {
          const ap = new cv.Mat();
          cv.approxPolyDP(hull, ap, eps * peri, true);
          if (ap.rows === 4) {
            const d = ap.data32S;
            consider([{ x: d[0], y: d[1] }, { x: d[2], y: d[3] }, { x: d[4], y: d[5] }, { x: d[6], y: d[7] }]);
            ap.delete();
            break;
          }
          const tooFew = ap.rows < 4;
          ap.delete();
          if (tooFew) break;
        }
        hull.delete(); c.delete();
      }
    };

    try {
      const src = M(cv.matFromImageData(imageData));
      const gray = M(new cv.Mat());
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);

      // soglie Canny automatiche dalla mediana
      const hist = new Uint32Array(256), gd = gray.data;
      for (let i = 0; i < gd.length; i++) hist[gd[i]]++;
      let acc = 0, med = 127;
      for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= gd.length / 2) { med = i; break; } }
      const lo = Math.max(10, 0.5 * med), hi = Math.min(255, Math.max(lo + 30, 1.2 * med));

      const kernel = M(cv.Mat.ones(3, 3, cv.CV_8U));
      const edges = M(new cv.Mat());
      cv.Canny(gray, edges, lo, hi);
      cv.dilate(edges, edges, kernel, new cv.Point(-1, -1), 2);
      scan(edges);

      if (!best) {
        const edges2 = M(new cv.Mat());
        cv.Canny(gray, edges2, 20, 60);
        cv.morphologyEx(edges2, edges2, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 3);
        scan(edges2);
      }
      if (!best) {
        const th = M(new cv.Mat());
        cv.threshold(gray, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
        cv.morphologyEx(th, th, cv.MORPH_OPEN, kernel, new cv.Point(-1, -1), 2);
        scan(th);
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

  return { load, isReady: () => ready, detect, detectFrom, process, orderPts, rotPt, rotDims, fullQuad, quadArea, dist };
})();
