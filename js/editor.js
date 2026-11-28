/* Editor pagina: ritaglio con 4 angoli + lati trascinabili, lente d'ingrandimento, rotazione, filtri. */
const Editor = (() => {
  const $ = id => document.getElementById(id);
  const canvas = $('edCanvas'), stage = $('edStage'), loupe = $('loupe');
  const ctx = canvas.getContext('2d');
  const lctx = loupe.getContext('2d');

  let st = null;        // stato della sessione di editing
  let resolver = null;
  let dpr = 1, sc = 1, ox = 0, oy = 0; // trasformazione vista -> schermo (CSS px)
  let drag = null;
  let previewTimer = 0;

  const VIEW_MAX = 1600;
  const PAD = 28;

  /* ---------- apertura ---------- */
  async function open(page, { isNew = false } = {}) {
    const bmp = await createImageBitmap(page.srcBlob);
    const s = Math.min(1, VIEW_MAX / Math.max(bmp.width, bmp.height));
    const vs = document.createElement('canvas');
    vs.width = Math.round(bmp.width * s); vs.height = Math.round(bmp.height * s);
    vs.getContext('2d').drawImage(bmp, 0, 0, vs.width, vs.height);
    bmp.close && bmp.close();

    st = {
      page, isNew, vs, vsScale: vs.width / page.srcW,
      quad: page.quad.map(p => ({ ...p })),
      rotation: page.rotation || 0,
      filter: page.filter || 'magic',
      bright: page.bright || 0, contrast: page.contrast || 0,
      mode: 'crop', view: null, vq: null, preview: null,
    };
    $('adjBright').value = st.bright;
    $('adjContrast').value = st.contrast;
    $('edCancel').title = isNew ? 'Scarta' : 'Annulla';
    $('edSub').dataset.page = isNew ? 'Nuova pagina' : 'Modifica pagina';
    setMode('crop');
    return new Promise(r => { resolver = r; });
  }

  function finish(result) {
    const r = resolver; resolver = null;
    const out = st ? { quad: st.quad, rotation: st.rotation, filter: st.filter, bright: st.bright, contrast: st.contrast } : null;
    st = null;
    if (r) r(result === 'save' ? { action: 'save', params: out } : { action: 'cancel' });
  }

  /* ---------- modalità ---------- */
  function setMode(mode) {
    st.mode = mode;
    const crop = mode === 'crop';
    $('edTitle').textContent = crop ? 'Ritaglio' : 'Anteprima';
    $('edNextLbl').textContent = crop ? 'Avanti' : 'Salva';
    $('edNextIco').innerHTML = ico(crop ? 'chevR' : 'check', 18);
    $('edSub').textContent = (crop ? 'Trascina angoli e lati' : 'Filtro e rotazione') + ' · ' + ($('edSub').dataset.page || '');
    document.querySelectorAll('#edToolbar .crop-only').forEach(b => b.classList.toggle('hidden', !crop));
    document.querySelectorAll('#edToolbar .prev-only').forEach(b => b.classList.toggle('hidden', crop));
    $('filters').classList.toggle('hidden', crop);
    if (crop) $('adjust').classList.add('hidden');
    $('edAdj').classList.toggle('on', !$('adjust').classList.contains('hidden'));
    markFilter();
    if (crop) { buildView(); resize(); }
    else { renderPreview(true); }
  }

  function markFilter() {
    document.querySelectorAll('#filters button').forEach(b => b.classList.toggle('on', b.dataset.f === st.filter));
  }

  /* ---------- vista ritaglio ---------- */
  function buildView() {
    const { vs, rotation: r } = st;
    const [w, h] = Vision.rotDims(vs.width, vs.height, r);
    const v = document.createElement('canvas');
    v.width = w; v.height = h;
    const c = v.getContext('2d');
    c.translate(w / 2, h / 2);
    c.rotate(r * Math.PI / 2);
    c.drawImage(vs, -vs.width / 2, -vs.height / 2);
    st.view = v;
    st.vq = st.quad.map(p => Vision.rotPt({ x: p.x * st.vsScale, y: p.y * st.vsScale }, vs.width, vs.height, r));
  }

  // vista -> quad sorgente
  function commit() {
    const { vs, rotation: r, view } = st;
    const back = st.vq.map(p => Vision.rotPt(p, view.width, view.height, 4 - r));
    st.quad = Vision.orderPts(back.map(p => ({ x: p.x / st.vsScale, y: p.y / st.vsScale })));
    st.vq = st.quad.map(p => Vision.rotPt({ x: p.x * st.vsScale, y: p.y * st.vsScale }, vs.width, vs.height, r));
  }

  function resize() {
    if (!st) return;
    dpr = window.devicePixelRatio || 1;
    const W = stage.clientWidth, H = stage.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    draw();
  }

  function layout(img) {
    const W = stage.clientWidth, H = stage.clientHeight;
    const pad = st.mode === 'crop' ? PAD : 10;
    sc = Math.min((W - 2 * pad) / img.width, (H - 2 * pad) / img.height);
    ox = (W - img.width * sc) / 2; oy = (H - img.height * sc) / 2;
  }
  const toScr = p => ({ x: ox + p.x * sc, y: oy + p.y * sc });
  const toView = (x, y) => ({ x: (x - ox) / sc, y: (y - oy) / sc });

  function draw() {
    if (!st) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = stage.clientWidth, H = stage.clientHeight;
    ctx.clearRect(0, 0, W, H);
    if (st.mode === 'preview') {
      if (!st.preview) return;
      layout(st.preview);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(st.preview, ox, oy, st.preview.width * sc, st.preview.height * sc);
      return;
    }
    const v = st.view;
    layout(v);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(v, ox, oy, v.width * sc, v.height * sc);
    const q = st.vq.map(toScr);

    // maschera esterna
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.moveTo(q[0].x, q[0].y); for (let i = 3; i >= 0; i--) ctx.lineTo(q[i].x, q[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(14,22,31,0.62)';
    ctx.fill('evenodd');
    ctx.restore();

    ctx.lineWidth = 2;
    ctx.strokeStyle = '#b5d9fd';
    ctx.beginPath();
    q.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.closePath(); ctx.stroke();

    // maniglie lati
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      ctx.save(); ctx.translate(m.x, m.y); ctx.rotate(ang);
      ctx.fillStyle = '#eef6ff'; ctx.strokeStyle = '#416180'; ctx.lineWidth = 1.5;
      ctx.fillRect(-14, -4, 28, 8); ctx.strokeRect(-14, -4, 28, 8);
      ctx.restore();
    }
    // maniglie angoli: quadrato con crocino "+" (stile blueprint)
    q.forEach((p, i) => {
      const r = drag && drag.type === 'c' && drag.i === i ? 15 : 11;
      ctx.fillStyle = 'rgba(29,45,61,0.55)'; ctx.fillRect(p.x - r, p.y - r, 2 * r, 2 * r);
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#eef6ff'; ctx.strokeRect(p.x - r, p.y - r, 2 * r, 2 * r);
      ctx.strokeStyle = '#b5d9fd'; ctx.beginPath();
      ctx.moveTo(p.x - r + 4, p.y); ctx.lineTo(p.x + r - 4, p.y); ctx.moveTo(p.x, p.y - r + 4); ctx.lineTo(p.x, p.y + r - 4); ctx.stroke();
    });
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  function drawLoupe(pt) {
    const v = st.view, Z = 3; // ingrandimento rispetto alla vista a schermo
    const L = loupe.width; // px canvas
    const regionCss = 120 / Z; // css px di schermo mostrati
    const regionView = regionCss / sc; // px vista
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.fillStyle = '#000'; lctx.fillRect(0, 0, L, L);
    const k = L / regionView;
    lctx.setTransform(k, 0, 0, k, L / 2 - pt.x * k, L / 2 - pt.y * k);
    lctx.imageSmoothingQuality = 'high';
    lctx.drawImage(v, 0, 0);
    lctx.lineWidth = 2 / k; lctx.strokeStyle = '#b5d9fd';
    lctx.beginPath(); st.vq.forEach((p, i) => i ? lctx.lineTo(p.x, p.y) : lctx.moveTo(p.x, p.y)); lctx.closePath(); lctx.stroke();
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.strokeStyle = '#eef6ff'; lctx.lineWidth = 2;
    lctx.beginPath(); lctx.moveTo(L / 2 - 16, L / 2); lctx.lineTo(L / 2 + 16, L / 2); lctx.moveTo(L / 2, L / 2 - 16); lctx.lineTo(L / 2, L / 2 + 16); lctx.stroke();
    const scr = toScr(pt);
    loupe.classList.toggle('right', scr.x < stage.clientWidth / 2 && scr.y < 160);
    loupe.classList.remove('hidden');
  }

  /* ---------- trascinamento ---------- */
  function clampV(p) {
    return { x: Math.max(0, Math.min(st.view.width, p.x)), y: Math.max(0, Math.min(st.view.height, p.y)) };
  }

  canvas.addEventListener('pointerdown', e => {
    if (!st || st.mode !== 'crop') return;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const q = st.vq.map(toScr);
    let bestD = 40, hit = null;
    q.forEach((p, i) => { const d = Math.hypot(p.x - x, p.y - y); if (d < bestD) { bestD = d; hit = { type: 'c', i }; } });
    if (!hit) {
      let bd = 32;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4];
        const d = Math.hypot((a.x + b.x) / 2 - x, (a.y + b.y) / 2 - y);
        if (d < bd) { bd = d; hit = { type: 'e', i }; }
      }
    }
    if (!hit) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { ...hit, start: toView(x, y), orig: st.vq.map(p => ({ ...p })) };
    e.preventDefault();
    draw();
    drawLoupe(hit.type === 'c' ? st.vq[hit.i] : midV(hit.i));
  });

  const midV = i => { const a = st.vq[i], b = st.vq[(i + 1) % 4]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };

  canvas.addEventListener('pointermove', e => {
    if (!drag) return;
    const r = canvas.getBoundingClientRect();
    const p = toView(e.clientX - r.left, e.clientY - r.top);
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (drag.type === 'c') {
      st.vq[drag.i] = clampV({ x: drag.orig[drag.i].x + dx, y: drag.orig[drag.i].y + dy });
    } else {
      const i = drag.i, j = (i + 1) % 4;
      st.vq[i] = clampV({ x: drag.orig[i].x + dx, y: drag.orig[i].y + dy });
      st.vq[j] = clampV({ x: drag.orig[j].x + dx, y: drag.orig[j].y + dy });
    }
    draw();
    drawLoupe(drag.type === 'c' ? st.vq[drag.i] : midV(drag.i));
  });

  const endDrag = () => {
    if (!drag) return;
    const orig = drag.orig;
    drag = null;
    loupe.classList.add('hidden');
    if (Vision.quadArea(st.vq) < 100) st.vq = orig;
    commit();
    draw();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  /* ---------- anteprima ---------- */
  function renderPreview(immediate) {
    clearTimeout(previewTimer);
    const run = () => {
      if (!st || st.mode !== 'preview') return;
      $('edBusy').classList.remove('hidden');
      setTimeout(() => {
        try {
          const q = st.quad.map(p => ({ x: p.x * st.vsScale, y: p.y * st.vsScale }));
          st.preview = Vision.process(st.vs, st.vs.width, st.vs.height, q, st.rotation,
            { filter: st.filter, bright: st.bright, contrast: st.contrast });
        } catch (e) { console.error(e); toast('Errore elaborazione: ' + e.message); }
        $('edBusy').classList.add('hidden');
        resize();
      }, 20);
    };
    if (immediate) run(); else previewTimer = setTimeout(run, 180);
  }

  /* ---------- pulsanti ---------- */
  function rotate(d) {
    if (!st) return;
    if (st.mode === 'crop') { commit(); st.rotation = (st.rotation + d + 4) % 4; buildView(); resize(); }
    else { st.rotation = (st.rotation + d + 4) % 4; renderPreview(true); }
  }
  $('edRotL').onclick = () => rotate(-1);
  $('edRotR').onclick = () => rotate(1);
  $('edAutoCrop').onclick = () => {
    const q = Vision.detectPhoto(st.vs, st.vs.width, st.vs.height);
    if (!q) { toast('Bordi non trovati: regola gli angoli a mano'); return; }
    st.quad = q.map(p => ({ x: p.x / st.vsScale, y: p.y / st.vsScale }));
    buildView(); draw();
  };
  $('edFull').onclick = () => { st.quad = Vision.fullQuad(st.page.srcW, st.page.srcH); buildView(); draw(); };
  $('edBack').onclick = () => setMode('crop');
  $('edAdj').onclick = () => { $('adjust').classList.toggle('hidden'); $('edAdj').classList.toggle('on'); requestAnimationFrame(resize); };
  $('adjBright').oninput = e => { st.bright = +e.target.value; renderPreview(); };
  $('adjContrast').oninput = e => { st.contrast = +e.target.value; renderPreview(); };
  $('adjBright').ondblclick = e => { e.target.value = 0; st.bright = 0; renderPreview(); };
  $('adjContrast').ondblclick = e => { e.target.value = 0; st.contrast = 0; renderPreview(); };
  document.querySelectorAll('#filters button').forEach(b => b.onclick = () => { st.filter = b.dataset.f; markFilter(); renderPreview(true); });
  $('edNext').onclick = () => {
    if (!st) return;
    if (st.mode === 'crop') { commit(); setMode('preview'); }
    else finish('save');
  };
  $('edCancel').onclick = () => finish('cancel');

  window.addEventListener('resize', () => requestAnimationFrame(resize));

  return { open, cancel: () => resolver && finish('cancel'), isOpen: () => !!resolver };
})();
