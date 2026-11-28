/* ScanDoc — logica principale */
const $ = id => document.getElementById(id);

/* ---------- impostazioni (solo preferenze, nessun documento salvato) ---------- */
const DEFAULTS = { after: 'review', filter: 'magic', method: 'photo', auto: false, grid: false, pdfSize: 'a4', pdfQuality: 'max' };
const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('scandoc.settings') || '{}'));
const saveSettings = () => localStorage.setItem('scandoc.settings', JSON.stringify(settings));

/* ---------- stato ---------- */
const pages = [];      // solo in memoria: chiudendo l'app spariscono
let exported = true;
let selIdx = -1;

/* ---------- UI helper ---------- */
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function busy(msg) {
  if (msg === false) { $('globalBusy').classList.add('hidden'); return; }
  $('globalBusyMsg').textContent = msg || 'Attendere…';
  $('globalBusy').classList.remove('hidden');
}
const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const toBlob = (c, type = 'image/jpeg', q = 0.95) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Encoding fallito')), type, q));
const uid = () => Math.random().toString(36).slice(2, 10);

/* ---------- navigazione (gestisce il tasto Indietro di Android) ---------- */
const navStack = [];
const popWaiters = [];
function showScreen(name) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === 'scr-' + name));
  if (name === 'camera') startCamera(); else stopCamera();
  if (name === 'pages') renderPages();
}
function baseScreen() {
  for (let i = navStack.length - 1; i >= 0; i--) if (!navStack[i].startsWith('sheet:')) return navStack[i];
  return 'camera';
}
function push(name) {
  navStack.push(name);
  history.pushState({ d: navStack.length }, '');
  if (name.startsWith('sheet:')) showSheet(name.slice(6)); else showScreen(name);
}
function applyClose(top) {
  if (top.startsWith('sheet:')) hideSheet(top.slice(6));
  else { if (top === 'editor') Editor.cancel(); showScreen(baseScreen()); }
}
function closeTop() {
  return new Promise(res => {
    const top = navStack.pop();
    if (!top) return res();
    applyClose(top);
    popWaiters.push(res);
    history.back();
    setTimeout(() => { const i = popWaiters.indexOf(res); if (i >= 0) { popWaiters.splice(i, 1); res(); } }, 600);
  });
}
window.addEventListener('popstate', () => {
  if (popWaiters.length) { popWaiters.shift()(); return; }
  const top = navStack.pop();
  if (top) applyClose(top);
});

/* ---------- sheet ---------- */
function showSheet(id) { $('sheetBg').classList.remove('hidden'); $(id).classList.remove('hidden'); }
function hideSheet(id) { $(id).classList.add('hidden'); if (!document.querySelector('.sheet:not(.hidden)')) $('sheetBg').classList.add('hidden'); }
$('sheetBg').onclick = () => closeTop();
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => closeTop());

function bindSeg(id, get, set) {
  const el = $(id);
  const mark = () => el.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === get()));
  el.querySelectorAll('button').forEach(b => b.onclick = () => { set(b.dataset.v); mark(); });
  mark();
  return mark;
}

/* ======================================================================
   FOTOCAMERA
   ====================================================================== */
const video = $('video'), overlay = $('overlay'), octx = overlay.getContext('2d');
let camOn = false, detTimer = 0, rafId = 0, capturing = false, wakeLock = null;
const det = { target: null, disp: null, last: null, stableSince: 0, lost: 0, armed: true, capQuad: null, progress: 0 };

/* browser interno di altre app (WhatsApp, Facebook, Instagram…): spesso la fotocamera non risponde mai */
const UA = navigator.userAgent;
const IN_APP = /; wv\)|FBAN|FBAV|Instagram|WhatsApp|Line\/|MicroMessenger|GSA\//.test(UA);
const CHROME_INTENT = `intent://${location.host}${location.pathname}#Intent;scheme=https;package=com.android.chrome;end`;

async function diagText() {
  const parts = [];
  const m = UA.match(/(Chrome|SamsungBrowser|Firefox|EdgA|OPR)\/([\d]+)/);
  parts.push('Browser: ' + (m ? m[1] + ' ' + m[2] : 'sconosciuto') + (IN_APP ? ' (interno di un\'app)' : ''));
  parts.push('App installata: ' + (matchMedia('(display-mode: standalone)').matches ? 'sì' : 'no'));
  try { parts.push('Permesso: ' + (await Promise.race([navigator.permissions.query({ name: 'camera' }), new Promise((_, r) => setTimeout(r, 1500))])).state); } catch (e) { parts.push('Permesso: ?'); }
  try {
    const d = await Promise.race([navigator.mediaDevices.enumerateDevices(), new Promise((_, r) => setTimeout(r, 1500))]);
    parts.push('Fotocamere: ' + d.filter(x => x.kind === 'videoinput').length);
  } catch (e) { parts.push('Fotocamere: ?'); }
  const am = UA.match(/Android [\d.]+; ([^;)]+)/);
  if (am) parts.push('Dispositivo: ' + am[1]);
  return parts.join(' · ');
}

function showInAppWarning() {
  $('camErrorMsg').innerHTML = 'Stai usando il <b>browser interno di un\'altra app</b> (es. WhatsApp o Facebook): qui la fotocamera spesso non funziona.<br><br>Apri ScanDoc direttamente in <b>Chrome</b>.';
  if (!$('btnOpenChrome')) {
    const a = document.createElement('a');
    a.id = 'btnOpenChrome'; a.className = 'btn btn-primary btn-block blueprint'; a.href = CHROME_INTENT;
    a.innerHTML = '<i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>Apri in Chrome';
    $('btnRetryCam').className = 'btn btn-secondary btn-block'; // un solo pulsante principale per schermata
    a.style.textDecoration = 'none';
    $('camErrorMsg').after(a);
  }
  $('camError').classList.remove('hidden');
  $('camHint').textContent = '';
}

async function startCamera() {
  if (camOn) return;
  camOn = true;
  $('camError').classList.add('hidden');
  if (IN_APP && !startCamera.warned) { startCamera.warned = true; camOn = false; showInAppWarning(); return; }
  $('camHint').textContent = 'Avvio fotocamera…';
  try {
    let tipTimer = 0;
    await Camera.start(video, (step, perm) => {
      if (!camOn) return;
      $('camHint').textContent = `Avvio fotocamera… (${step})`;
      clearTimeout(tipTimer);
      if (perm && perm !== 'granted') tipTimer = setTimeout(() => {
        if (camOn && !Camera.isActive()) toast('Non vedi la richiesta di permesso? Tocca l\'icona a sinistra dell\'indirizzo → Autorizzazioni → Fotocamera → Consenti, poi ricarica.', 9000);
      }, 4000);
    }).finally(() => clearTimeout(tipTimer));
    if (!camOn) { Camera.stop(); return; }
    updateFlashUI();
    const z = Camera.zoomInfo();
    if (z && z.max > z.min) {
      const r = $('zoom'); r.min = z.min; r.max = z.max; r.step = z.step;
      r.value = Math.max(z.min, Math.min(z.max, +r.value || z.min));
      $('zoomWrap').classList.remove('hidden');
    } else $('zoomWrap').classList.add('hidden');
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (e) {}
    detLoop();
    drawLoop();
  } catch (e) {
    camOn = false;
    console.error(e);
    const HOWTO = ' In Chrome: tocca l\'icona a sinistra dell\'indirizzo → Autorizzazioni → Fotocamera → Consenti. Controlla anche Impostazioni Android → App → Chrome → Autorizzazioni → Fotocamera.';
    $('camErrorMsg').textContent =
      e.name === 'NotAllowedError' ? 'Il permesso per la fotocamera è negato.' + HOWTO :
      e.name === 'PermissionTimeout' ? 'Chrome non ha mostrato la richiesta di permesso, oppure non è stata confermata.' + HOWTO :
      e.name === 'NotReadableError' ? 'La fotocamera è usata da un\'altra app. Chiudila e tocca Riprova.' :
      'La fotocamera non risponde (' + (e.message || e.name) + '). Tocca Riprova oppure usa la fotocamera di sistema: il ritaglio e il PDF funzionano lo stesso.';
    if (IN_APP) showInAppWarning();
    $('camError').classList.remove('hidden');
    $('camHint').textContent = '';
    $('camDiag').textContent = 'Dettagli: ' + (e.name || '') + ' · ' + await diagText();
  }
}
function stopCamera() {
  camOn = false;
  clearTimeout(detTimer); cancelAnimationFrame(rafId);
  Camera.stop();
  try { wakeLock && wakeLock.release(); } catch (e) {} wakeLock = null;
  det.target = det.disp = det.last = null;
}
$('btnRetryCam').onclick = () => startCamera();

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (camOn) { stopCamera(); camOn = false; } }
  else if ($('scr-camera').classList.contains('active')) startCamera();
});

function videoRect() {
  const W = overlay.clientWidth, H = overlay.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(W / vw, H / vh);
  return { s, x: (W - vw * s) / 2, y: (H - vh * s) / 2, w: vw * s, h: vh * s };
}

function detLoop() {
  if (!camOn) return;
  const t0 = performance.now();
  if (Vision.isReady() && video.videoWidth && !capturing) {
    const q = Vision.detectFrom(video, video.videoWidth, video.videoHeight, 360);
    onDetect(q);
  } else if (!Vision.isReady()) {
    $('camHint').textContent = 'Caricamento motore di rilevamento…';
  }
  const dt = performance.now() - t0;
  detTimer = setTimeout(detLoop, Math.max(60, 140 - dt));
}

function maxMove(a, b) { return Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y))); }

function onDetect(q) {
  const now = performance.now(), vw = video.videoWidth;
  const hint = $('camHint');
  if (q) {
    det.lost = 0;
    if (det.last && maxMove(q, det.last) < vw * 0.02) { if (!det.stableSince) det.stableSince = now; }
    else det.stableSince = now;
    det.last = q; det.target = q;
    if (!det.armed && det.capQuad && maxMove(q, det.capQuad) > vw * 0.15) det.armed = true;
  } else {
    det.lost++;
    if (det.lost > 5) { det.target = null; det.last = null; det.stableSince = 0; det.armed = true; }
  }
  if (settings.auto && det.target && det.armed) {
    det.progress = Math.min(1, (now - det.stableSince) / 1300);
    hint.textContent = det.progress > 0.15 ? 'Tieni fermo…' : 'Documento rilevato';
    if (det.progress >= 1) { det.armed = false; det.capQuad = det.target; det.progress = 0; doCapture(); }
  } else {
    det.progress = 0;
    hint.textContent = det.target ? (settings.auto && !det.armed ? 'Scattato — cambia pagina' : 'Documento rilevato') : 'Inquadra il documento';
  }
  hint.classList.toggle('ok', !!det.target);
  $('autoRing').style.strokeDashoffset = String(100 * (1 - det.progress));
}

function drawLoop() {
  if (!camOn) return;
  const dpr = window.devicePixelRatio || 1;
  const W = overlay.clientWidth, H = overlay.clientHeight;
  if (overlay.width !== Math.round(W * dpr) || overlay.height !== Math.round(H * dpr)) { overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  if (video.videoWidth) {
    const r = videoRect();
    if (settings.grid) {
      octx.strokeStyle = 'rgba(181,217,253,0.35)'; octx.lineWidth = 1;
      octx.beginPath();
      for (let k = 1; k < 3; k++) {
        octx.moveTo(r.x + r.w * k / 3, r.y); octx.lineTo(r.x + r.w * k / 3, r.y + r.h);
        octx.moveTo(r.x, r.y + r.h * k / 3); octx.lineTo(r.x + r.w, r.y + r.h * k / 3);
      }
      octx.stroke();
    }
    if (det.target) {
      if (!det.disp) det.disp = det.target.map(p => ({ ...p }));
      det.disp = det.disp.map((p, i) => ({ x: p.x + (det.target[i].x - p.x) * 0.35, y: p.y + (det.target[i].y - p.y) * 0.35 }));
      const q = det.disp.map(p => ({ x: r.x + p.x * r.s, y: r.y + p.y * r.s }));
      octx.beginPath(); q.forEach((p, i) => i ? octx.lineTo(p.x, p.y) : octx.moveTo(p.x, p.y)); octx.closePath();
      octx.fillStyle = 'rgba(89,128,166,0.22)'; octx.fill();
      octx.lineWidth = 2; octx.strokeStyle = '#b5d9fd'; octx.stroke();
      // crocini "+" agli angoli, come nel design system
      octx.lineWidth = 2; octx.strokeStyle = '#eef6ff';
      q.forEach(p => { octx.beginPath(); octx.moveTo(p.x - 9, p.y); octx.lineTo(p.x + 9, p.y); octx.moveTo(p.x, p.y - 9); octx.lineTo(p.x, p.y + 9); octx.stroke(); });
    } else det.disp = null;
  }
  rafId = requestAnimationFrame(drawLoop);
}

/* tocca per mettere a fuoco */
$('camStage').addEventListener('click', async e => {
  if (!camOn || !video.videoWidth || e.target.closest('button')) return;
  const r = videoRect(), b = overlay.getBoundingClientRect();
  const x = (e.clientX - b.left - r.x) / r.w, y = (e.clientY - b.top - r.y) / r.h;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  const ring = $('focusRing');
  ring.style.left = (e.clientX - b.left) + 'px'; ring.style.top = (e.clientY - b.top) + 'px';
  ring.classList.add('show'); setTimeout(() => ring.classList.remove('show'), 700);
  await Camera.focusAt(x, y);
});

/* flash */
const FLASH_UI = {
  off: ['zapOff', 'Off', 'Flash spento'],
  auto: ['zap', 'Auto', 'Flash automatico: si accende allo scatto se c\'è poca luce'],
  on: ['zap', 'On', 'Flash acceso allo scatto'],
  torch: ['torch', 'Torcia', 'Torcia sempre accesa'],
};
function updateFlashUI() {
  const m = Camera.flashMode();
  $('flashIco').innerHTML = ico(FLASH_UI[m][0]); $('flashLbl').textContent = FLASH_UI[m][1];
  $('btnFlash').classList.toggle('on', m !== 'off');
}
$('btnFlash').onclick = async () => {
  if (Camera.flashModes().length < 2) {
    toast('Chrome non riesce a comandare il flash su questo telefono. In Opzioni puoi ripetere la ricerca dell\'obiettivo, oppure usa "Sistema".', 6000);
    return;
  }
  await Camera.cycleFlash(); updateFlashUI();
  toast(FLASH_UI[Camera.flashMode()][2], 1800);
};
/* auto scatto */
function updateAutoUI() { $('btnAuto').classList.toggle('on', settings.auto); $('autoLbl').textContent = settings.auto ? 'Auto on' : 'Auto'; }
$('btnAuto').onclick = () => { settings.auto = !settings.auto; saveSettings(); updateAutoUI(); det.armed = true; toast(settings.auto ? 'Scatto automatico attivo: tieni fermo il documento' : 'Scatto automatico disattivato', 1800); };
/* griglia */
function updateGridUI() { $('btnGrid').classList.toggle('on', settings.grid); }
$('btnGrid').onclick = () => { settings.grid = !settings.grid; saveSettings(); updateGridUI(); };
/* zoom */
$('zoom').oninput = e => { const z = +e.target.value; $('zoomVal').textContent = z.toFixed(1) + '×'; Camera.setZoom(z); };

/* scatto */
$('btnShutter').onclick = () => doCapture();
async function doCapture() {
  if (capturing || !camOn) return;
  capturing = true;
  $('btnShutter').classList.add('busy');
  const f = $('shotFlash'); f.classList.add('go'); requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('go')));
  navigator.vibrate && navigator.vibrate(30);
  try {
    const blob = await Camera.capture(settings.method);
    await addImage(blob, settings.after === 'review');
  } catch (e) {
    console.error(e); toast('Errore scatto: ' + e.message);
  } finally {
    capturing = false;
    $('btnShutter').classList.remove('busy');
  }
}

/* importazione / fotocamera di sistema */
document.querySelectorAll('[data-act=import]').forEach(b => b.onclick = () => $('fileImport').click());
document.querySelectorAll('[data-act=native]').forEach(b => b.onclick = () => $('fileNative').click());
async function handleFiles(files) {
  files = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic)$/i.test(f.name));
  if (!files.length) return;
  const review = files.length === 1 && settings.after === 'review';
  for (let i = 0; i < files.length; i++) {
    if (!review) busy(`Importazione ${i + 1} di ${files.length}…`);
    try { await addImage(files[i], review); } catch (e) { console.error(e); toast('Immagine non leggibile: ' + files[i].name); }
  }
  busy(false);
  if (!review) toast(`${files.length} pagin${files.length > 1 ? 'e aggiunte' : 'a aggiunta'}`);
}
$('fileImport').onchange = e => { handleFiles(e.target.files); e.target.value = ''; };
$('fileNative').onchange = e => { handleFiles(e.target.files); e.target.value = ''; };

/* ======================================================================
   PAGINE
   ====================================================================== */
async function ensureVision() {
  if (Vision.isReady()) return;
  busy('Caricamento motore di scansione…');
  try { await Vision.load(); } finally { busy(false); }
}

async function addImage(blob, review) {
  await ensureVision();
  const bmp = await createImageBitmap(blob);
  const page = {
    id: uid(), srcBlob: blob, srcW: bmp.width, srcH: bmp.height,
    rotation: 0, filter: settings.filter, bright: 0, contrast: 0,
    outBlob: null, thumbUrl: '', processing: false,
  };
  page.quad = Vision.detectPhoto(bmp, bmp.width, bmp.height) || Vision.fullQuad(bmp.width, bmp.height);
  bmp.close && bmp.close();

  if (review) {
    const res = await editPage(page, true);
    if (res.action !== 'save') return false;
    Object.assign(page, res.params);
  }
  pages.push(page);
  exported = false;
  updateCounter();
  await queueProcess(page);
  return true;
}

async function editPage(page, isNew) {
  push('editor');
  await nextFrame();
  const res = await Editor.open(page, { isNew });
  if (navStack[navStack.length - 1] === 'editor') await closeTop();
  return res;
}

let procChain = Promise.resolve();
function queueProcess(page) {
  page.processing = true;
  renderPagesIfVisible();
  const job = procChain.then(() => processPage(page)).catch(e => { console.error(e); toast('Errore elaborazione: ' + e.message); });
  procChain = job;
  return job;
}

async function processPage(page) {
  await nextFrame();
  const bmp = await createImageBitmap(page.srcBlob);
  let canvas;
  const opts = { filter: page.filter, bright: page.bright, contrast: page.contrast };
  try { canvas = Vision.process(bmp, bmp.width, bmp.height, page.quad, page.rotation, opts); }
  catch (e) {
    console.warn('Elaborazione a piena risoluzione fallita, riprovo ridotta', e);
    canvas = Vision.process(bmp, bmp.width, bmp.height, page.quad, page.rotation, { ...opts, maxSide: 3000 });
  }
  bmp.close && bmp.close();
  page.outBlob = await toBlob(canvas, 'image/jpeg', 0.95);
  page.outW = canvas.width; page.outH = canvas.height;
  // miniatura
  const ts = 360 / Math.max(canvas.width, canvas.height);
  const tc = document.createElement('canvas');
  tc.width = Math.round(canvas.width * ts); tc.height = Math.round(canvas.height * ts);
  tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
  canvas.width = canvas.height = 1;
  if (page.thumbUrl) URL.revokeObjectURL(page.thumbUrl);
  page.thumbUrl = URL.createObjectURL(await toBlob(tc, 'image/jpeg', 0.8));
  page.processing = false;
  updateCounter();
  renderPagesIfVisible();
}

function updateCounter() {
  $('pageCount').textContent = pages.length;
  const last = [...pages].reverse().find(p => p.thumbUrl);
  $('lastThumb').src = last ? last.thumbUrl : '';
  $('pgCount').textContent = pages.length;
}

function renderPagesIfVisible() { if ($('scr-pages').classList.contains('active')) renderPages(); }
function renderPages() {
  const g = $('pagesGrid');
  g.innerHTML = '';
  pages.forEach((p, i) => {
    const t = document.createElement('div');
    t.className = 'page-tile blueprint' + (p.processing ? ' processing' : '');
    t.innerHTML = `<i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i><img alt=""><span class="num">Pagina ${i + 1}</span><span class="meta">${p.outW ? p.outW + '×' + p.outH + ' px' : ''}</span>`;
    if (p.thumbUrl) t.querySelector('img').src = p.thumbUrl;
    t.onclick = () => { selIdx = i; $('spTitle').textContent = `Pagina ${i + 1}`; push('sheet:sheetPage'); };
    g.appendChild(t);
  });
  $('pagesEmpty').classList.toggle('hidden', pages.length > 0);
  $('pgPdf').disabled = !pages.length;
  updateCounter();
}

$('btnPages').onclick = () => { if (!pages.length) { toast('Nessuna pagina ancora: scatta una foto'); return; } push('pages'); };
$('pgBack').onclick = () => closeTop();
$('pgAdd').onclick = () => closeTop();
$('pgClear').onclick = () => {
  if (!pages.length) return;
  if (!confirm('Eliminare tutte le pagine di questa sessione?')) return;
  pages.splice(0).forEach(p => p.thumbUrl && URL.revokeObjectURL(p.thumbUrl));
  exported = true;
  renderPages();
};

document.querySelectorAll('#sheetPage [data-pa]').forEach(b => b.onclick = async () => {
  const act = b.dataset.pa, i = selIdx, p = pages[i];
  if (!p) return;
  await closeTop();
  if (act === 'edit') {
    const res = await editPage(p, false);
    if (res.action === 'save') { Object.assign(p, res.params); exported = false; await queueProcess(p); }
  } else if (act === 'rotate') {
    p.rotation = (p.rotation + 1) % 4; exported = false; queueProcess(p);
  } else if (act === 'left' && i > 0) {
    [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]]; renderPages();
  } else if (act === 'right' && i < pages.length - 1) {
    [pages[i + 1], pages[i]] = [pages[i], pages[i + 1]]; renderPages();
  } else if (act === 'delete') {
    if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    pages.splice(i, 1); renderPages();
    if (!pages.length) closeTop();
  } else if (act === 'share') {
    await procChain;
    const f = new File([p.outBlob], `${$('pdfName').value || defaultName()}_p${i + 1}.jpg`, { type: 'image/jpeg' });
    await shareOrDownload(f);
  }
});

/* ======================================================================
   PDF
   ====================================================================== */
function defaultName() {
  const d = new Date(), p = v => String(v).padStart(2, '0');
  return `Scansione_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}
const QUALITY = { max: null, high: { side: 3508, q: 0.85 }, small: { side: 2000, q: 0.7 } };

function updatePdfNote() {
  const bytes = pages.reduce((s, p) => s + (p.outBlob ? p.outBlob.size : 0), 0);
  const mb = bytes / 1048576;
  const est = settings.pdfQuality === 'max' ? mb : settings.pdfQuality === 'high' ? mb * 0.45 : mb * 0.15;
  const res = pages[0] && pages[0].outW ? ` · es. pag. 1: ${pages[0].outW}×${pages[0].outH}px` : '';
  $('pdfNote').textContent = `${pages.length} pagine · circa ${est < 1 ? (est * 1024).toFixed(0) + ' KB' : est.toFixed(1) + ' MB'}${res}`;
}

$('pgPdf').onclick = () => {
  if (!pages.length) return;
  if (!$('pdfName').value) $('pdfName').value = defaultName();
  updatePdfNote();
  push('sheet:sheetPdf');
};
bindSeg('pdfSize', () => settings.pdfSize, v => { settings.pdfSize = v; saveSettings(); });
bindSeg('pdfQuality', () => settings.pdfQuality, v => { settings.pdfQuality = v; saveSettings(); updatePdfNote(); });

async function makePdf() {
  busy('Creazione PDF…');
  try {
    await procChain;
    const q = QUALITY[settings.pdfQuality];
    const jpgs = [];
    for (let i = 0; i < pages.length; i++) {
      $('globalBusyMsg').textContent = `Creazione PDF… pagina ${i + 1} di ${pages.length}`;
      let blob = pages[i].outBlob;
      if (q) {
        const bmp = await createImageBitmap(blob);
        const s = Math.min(1, q.side / Math.max(bmp.width, bmp.height));
        const c = document.createElement('canvas');
        c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        const cx = c.getContext('2d'); cx.imageSmoothingQuality = 'high';
        cx.drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close && bmp.close();
        blob = await toBlob(c, 'image/jpeg', q.q);
        c.width = c.height = 1;
      }
      jpgs.push(new Uint8Array(await blob.arrayBuffer()));
      await nextFrame();
    }
    const name = ($('pdfName').value.trim() || defaultName()).replace(/[\\/:*?"<>|]+/g, '_').replace(/\.pdf$/i, '');
    const pdf = PDF.build(jpgs, settings.pdfSize, name);
    return new File([pdf], name + '.pdf', { type: 'application/pdf' });
  } finally { busy(false); }
}

async function shareOrDownload(file, forceDownload = false) {
  if (!forceDownload && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); exported = true; return; }
    catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  exported = true;
  toast('Download avviato: ' + file.name);
}

$('pdfShare').onclick = async () => { try { const f = await makePdf(); await shareOrDownload(f); } catch (e) { console.error(e); toast('Errore PDF: ' + e.message); } };
$('pdfDownload').onclick = async () => { try { const f = await makePdf(); await shareOrDownload(f, true); } catch (e) { console.error(e); toast('Errore PDF: ' + e.message); } };

/* ======================================================================
   OPZIONI
   ====================================================================== */
$('btnResetLens').onclick = async () => {
  Camera.resetLens();
  await closeTop();
  stopCamera();
  toast('Ricerca dell\'obiettivo con flash…', 2500);
  await startCamera();
  toast(Camera.flashModes().length > 1 ? 'Flash trovato ✓' : 'Nessun obiettivo con flash comandabile da Chrome', 3500);
};
$('btnSettings').onclick = () => { $('camInfo').textContent = Camera.isActive() ? Camera.info() : ''; push('sheet:sheetSettings'); };
bindSeg('setAfter', () => settings.after, v => { settings.after = v; saveSettings(); });
bindSeg('setFilter', () => settings.filter, v => { settings.filter = v; saveSettings(); });
bindSeg('setMethod', () => settings.method, v => { settings.method = v; saveSettings(); });

let installEvt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); installEvt = e;
  if (!$('btnInstall')) {
    const b = document.createElement('button');
    b.id = 'btnInstall'; b.className = 'btn btn-primary btn-block blueprint'; b.innerHTML = '<i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>' + ico('download', 18) + 'Installa ScanDoc sul telefono';
    b.onclick = async () => { installEvt.prompt(); await installEvt.userChoice; b.remove(); };
    $('sheetSettings').insertBefore(b, $('sheetSettings').querySelector('[data-close]'));
  }
});

window.addEventListener('beforeunload', e => { if (pages.length && !exported) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- avvio ---------- */
updateAutoUI(); updateGridUI(); updateCounter();
showScreen('camera');
Vision.load().catch(e => { console.error(e); toast('Motore di rilevamento non caricato: il ritaglio sarà manuale'); });
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
// chiede a Chrome di non cancellare mai la copia offline dell'app (concesso di solito alle app installate)
if (navigator.storage && navigator.storage.persist) navigator.storage.persisted().then(p => p || navigator.storage.persist()).catch(() => {});
