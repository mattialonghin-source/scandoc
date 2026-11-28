/* Gestione fotocamera: stream, scatto alla massima risoluzione, flash/torcia, zoom, messa a fuoco. */
const Camera = (() => {
  let stream = null, track = null, imageCapture = null;
  let caps = {}, photoCaps = null;
  let flash = 'off';           // off | auto | on | torch
  let video = null;
  let starting = null;
  const CAM_KEY = 'scandoc.camId'; // obiettivo posteriore con flash trovato su questo telefono ('none' = nessuno)

  // Promise con tempo massimo: alcune API della fotocamera su certi Android non rispondono mai
  const TIMEOUT = Symbol('timeout');
  function within(p, ms) {
    let t;
    return Promise.race([Promise.resolve(p), new Promise(r => { t = setTimeout(() => r(TIMEOUT), ms); })]).finally(() => clearTimeout(t));
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let onStep = () => {};

  async function permissionState() {
    try { return (await within(navigator.permissions.query({ name: 'camera' }), 1500)).state; } catch (e) { return 'unknown'; }
  }

  // apre uno stream con tempo massimo; se arriva in ritardo lo chiude
  async function open(videoConstraints, ms) {
    const pending = navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    const res = await within(pending, ms);
    if (res === TIMEOUT) {
      pending.then(s => s.getTracks().forEach(t => t.stop())).catch(() => {});
      const e = new Error('La fotocamera non risponde'); e.name = 'Timeout'; throw e;
    }
    return res;
  }

  function release() {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; track = null; imageCapture = null; caps = {}; photoCaps = null;
    if (video) video.srcObject = null;
  }

  async function attach(s) {
    stream = s;
    track = s.getVideoTracks()[0];
    video.srcObject = s;
    await within(video.play().catch(() => {}), 3000);
    await within(new Promise(r => {
      if (video.videoWidth) return r();
      video.addEventListener('loadedmetadata', r, { once: true });
      video.addEventListener('resize', r, { once: true });
    }), 5000);
    try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { caps = {}; }
    if (!caps.torch) { // su alcuni telefoni le funzioni compaiono solo dopo qualche istante
      await sleep(400);
      try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) {}
    }
  }

  const sizeC = { width: { ideal: 1920 }, height: { ideal: 1080 } };

  // Molti telefoni hanno più fotocamere posteriori e solo una "comanda" il flash: la cerchiamo una volta.
  async function findTorchCamera() {
    const devs = await within(navigator.mediaDevices.enumerateDevices(), 2000);
    if (devs === TIMEOUT) return false;
    const cur = track.getSettings ? track.getSettings().deviceId : '';
    const cands = devs
      .filter(d => d.kind === 'videoinput' && d.deviceId && d.deviceId !== cur && !/\bfront|frontal|selfie|anterior/i.test(d.label))
      .sort((a, b) => (/camera2 0\b/.test(b.label) - /camera2 0\b/.test(a.label)) || (/back|rear|poster/i.test(b.label) - /back|rear|poster/i.test(a.label)))
      .slice(0, 5);
    if (!cands.length) return false;
    for (let i = 0; i < cands.length; i++) {
      onStep(`ricerca obiettivo con flash ${i + 1}/${cands.length}`);
      release();
      let s;
      try { s = await open({ deviceId: { exact: cands[i].deviceId }, ...sizeC }, 5000); } catch (e) { continue; }
      const t = s.getVideoTracks()[0];
      let c = {};
      try { c = t.getCapabilities ? t.getCapabilities() : {}; } catch (e) {}
      const facing = t.getSettings ? t.getSettings().facingMode : '';
      if (!c.torch) { await sleep(300); try { c = t.getCapabilities(); } catch (e) {} }
      if (c.torch && facing !== 'user') {
        await attach(s);
        localStorage.setItem(CAM_KEY, cands[i].deviceId);
        return true;
      }
      s.getTracks().forEach(x => x.stop());
    }
    // nessuno: riapriamo la fotocamera iniziale
    release();
    onStep('riapertura fotocamera');
    await attach(await open(cur ? { deviceId: { exact: cur }, ...sizeC } : { facingMode: 'environment', ...sizeC }, 8000));
    return false;
  }

  async function start(videoEl, stepCb) {
    video = videoEl;
    if (stepCb) onStep = stepCb;
    if (stream) return;
    if (starting) return starting;
    starting = (async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Il browser non supporta la fotocamera (serve HTTPS).');
      const saved = localStorage.getItem(CAM_KEY);
      // risoluzioni "standard": alcune richieste molto alte bloccano certi Android.
      // La foto a piena risoluzione arriva comunque da takePhoto, indipendente dall'anteprima.
      const tries = [
        { facingMode: { ideal: 'environment' }, ...sizeC },
        { facingMode: 'environment' },
        true,
      ];
      if (saved && saved !== 'none') tries.unshift({ deviceId: { exact: saved }, ...sizeC });
      const PERM_TXT = { granted: 'consentito', prompt: 'da confermare', denied: 'negato', unknown: '?' };
      let err, s = null;
      for (let i = 0; i < tries.length; i++) {
        const perm = await permissionState();
        onStep(`accesso fotocamera ${i + 1}/${tries.length} · permesso: ${PERM_TXT[perm] || perm}`, perm);
        if (perm === 'denied') { const e = new Error('Permesso negato'); e.name = 'NotAllowedError'; throw e; }
        try {
          // con permesso già dato 8 s bastano; altrimenti lasciamo tempo per rispondere alla richiesta
          s = await open(tries[i], perm === 'granted' ? 8000 : 25000);
          break;
        } catch (e) {
          err = e;
          if (e.name === 'Timeout' && perm !== 'granted') { err = new Error('Nessuna risposta alla richiesta di permesso'); err.name = 'PermissionTimeout'; break; }
          if (e.name === 'NotAllowedError' || e.name === 'SecurityError') break;
          if (i === 0 && saved && saved !== 'none') localStorage.removeItem(CAM_KEY); // obiettivo salvato non più valido
        }
      }
      if (!s) throw err || new Error('Fotocamera non disponibile');
      onStep('avvio anteprima');
      await attach(s);

      if (!caps.torch && !localStorage.getItem(CAM_KEY)) {
        const ok = await findTorchCamera().catch(() => false);
        if (!stream) throw new Error('Fotocamera non disponibile');
        if (!ok) localStorage.setItem(CAM_KEY, 'none');
      }

      onStep('lettura funzioni');
      imageCapture = null; photoCaps = null;
      if ('ImageCapture' in window) {
        try {
          imageCapture = new ImageCapture(track);
          const pc = await within(imageCapture.getPhotoCapabilities(), 2500);
          // se non risponde, lo scatto "foto" su questo telefono si bloccherebbe: usiamo il frame video
          if (pc === TIMEOUT) { photoCaps = null; imageCapture = null; } else photoCaps = pc;
        } catch (e) { photoCaps = null; }
      }
      onStep('quasi pronto');
      if (!caps.torch) flash = 'off';
      if (flash === 'torch') await setTorch(true);
      // messa a fuoco continua se possibile (senza attendere)
      try {
        if (caps.focusMode && caps.focusMode.includes('continuous')) within(track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}), 2000);
      } catch (e) {}
    })();
    try { await starting; } finally { starting = null; }
  }

  function stop() { release(); }

  async function setTorch(on) {
    if (!track || !caps.torch) return false;
    try { const r = await within(track.applyConstraints({ advanced: [{ torch: on }] }), 2000); return r !== TIMEOUT; } catch (e) { return false; }
  }

  function flashModes() { return caps.torch ? ['off', 'auto', 'on', 'torch'] : ['off']; }

  async function cycleFlash() {
    const m = flashModes();
    const next = m[(m.indexOf(flash) + 1) % m.length];
    if (flash === 'torch' && next !== 'torch') await setTorch(false);
    flash = next;
    if (flash === 'torch') await setTorch(true);
    return flash;
  }

  function zoomInfo() { return caps.zoom ? { min: caps.zoom.min, max: Math.min(caps.zoom.max, 10), step: caps.zoom.step || 0.1 } : null; }
  async function setZoom(z) { try { await within(track.applyConstraints({ advanced: [{ zoom: z }] }), 2000); } catch (e) {} }

  async function focusAt(x, y) { // x,y normalizzati 0..1
    if (!track) return false;
    const adv = {};
    if (caps.pointsOfInterest || 'pointsOfInterest' in (track.getSettings ? track.getSettings() : {})) adv.pointsOfInterest = [{ x, y }];
    if (caps.focusMode) {
      if (caps.focusMode.includes('single-shot')) adv.focusMode = 'single-shot';
      else if (caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
    }
    if (!Object.keys(adv).length) return false;
    try { await within(track.applyConstraints({ advanced: [adv] }), 2000); return true; } catch (e) { return false; }
  }

  function grabFrame() {
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.96));
  }

  // luminosità media (0-255) di un'immagine/video, su una versione minuscola
  const _lc = document.createElement('canvas');
  function luma(src) {
    _lc.width = 48; _lc.height = 36;
    const x = _lc.getContext('2d', { willReadFrequently: true });
    x.drawImage(src, 0, 0, 48, 36);
    const d = x.getImageData(0, 0, 48, 36).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    return s / (d.length / 4);
  }
  async function blobLuma(b) { const bmp = await createImageBitmap(b); const l = luma(bmp); bmp.close && bmp.close(); return l; }

  // Ritorna un Blob immagine
  async function capture(method = 'photo') {
    if (!track) throw new Error('Fotocamera non attiva');
    // flash = torcia accesa per l'istante dello scatto (affidabile su tutti i telefoni che hanno la torcia)
    const light = caps.torch && (flash === 'on' || flash === 'torch' || (flash === 'auto' && luma(video) < 95));
    if (light && flash !== 'torch') { await setTorch(true); await sleep(900); } // tempo per adattare l'esposizione
    // copia di sicurezza dall'anteprima, già illuminata
    const frame = light ? await grabFrame() : null;
    let blob = null;
    try {
      if (method === 'photo' && imageCapture) {
        const settings = {};
        if (photoCaps && photoCaps.imageWidth && photoCaps.imageWidth.max) {
          settings.imageWidth = photoCaps.imageWidth.max;
          settings.imageHeight = photoCaps.imageHeight.max;
        }
        try { blob = await within(imageCapture.takePhoto(settings), 7000); }
        catch (e) { try { blob = await within(imageCapture.takePhoto(), 7000); } catch (e2) { blob = null; } }
        if (blob === TIMEOUT) { blob = null; imageCapture = null; }
        if (blob && !blob.size) blob = null;
        // alcuni telefoni spengono la torcia durante lo scatto in alta risoluzione: se la foto
        // è venuta molto più scura dell'anteprima illuminata, teniamo l'anteprima
        if (blob && frame) {
          const [lp, lf] = await Promise.all([blobLuma(blob), blobLuma(frame)]);
          if (lp < lf * 0.6) blob = frame;
        }
      }
      if (!blob) blob = frame || await grabFrame();
    } finally {
      if (light && flash !== 'torch') setTorch(false);
      else if (flash === 'torch') setTorch(true); // alcuni telefoni la spengono dopo lo scatto
    }
    return blob;
  }

  function info() {
    const s = track && track.getSettings ? track.getSettings() : {};
    let txt = `Anteprima: ${s.width || video?.videoWidth || '?'}×${s.height || video?.videoHeight || '?'}`;
    if (photoCaps && photoCaps.imageWidth) txt += ` · Foto: ${photoCaps.imageWidth.max}×${photoCaps.imageHeight.max}`;
    else txt += ' · Foto: come anteprima (usa "Sistema" per la massima qualità)';
    txt += ` · Flash: ${caps.torch ? 'sì' : 'non disponibile'}`;
    if (track && track.label) txt += ` · Obiettivo: ${track.label}`;
    return txt;
  }

  function resetLens() { localStorage.removeItem(CAM_KEY); }

  return {
    start, stop, capture, cycleFlash, setZoom, zoomInfo, focusAt, info, resetLens,
    isActive: () => !!stream,
    flashMode: () => flash,
    flashModes,
    hasPhotoCapture: () => !!imageCapture,
  };
})();
