/* Gestione fotocamera: stream, scatto alla massima risoluzione, flash/torcia, zoom, messa a fuoco. */
const Camera = (() => {
  let stream = null, track = null, imageCapture = null;
  let caps = {}, photoCaps = null;
  let flashModes = ['off'];   // disponibili tra: off, auto, flash, torch
  let flash = 'off';
  let video = null;
  let starting = null;

  // Promise con tempo massimo: alcune API della fotocamera su certi Android non rispondono mai
  const TIMEOUT = Symbol('timeout');
  function within(p, ms) {
    let t;
    return Promise.race([Promise.resolve(p), new Promise(r => { t = setTimeout(() => r(TIMEOUT), ms); })]).finally(() => clearTimeout(t));
  }
  let onStep = () => {};

  async function permissionState() {
    try { return (await within(navigator.permissions.query({ name: 'camera' }), 1500)).state; } catch (e) { return 'unknown'; }
  }

  async function start(videoEl, stepCb) {
    video = videoEl;
    if (stepCb) onStep = stepCb;
    if (stream) return;
    if (starting) return starting;
    starting = (async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Il browser non supporta la fotocamera (serve HTTPS).');
      // risoluzioni "standard" prima: alcune richieste molto alte bloccano certi Android.
      // La foto a piena risoluzione arriva comunque da takePhoto, indipendente dall'anteprima.
      const tries = [
        { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        { facingMode: 'environment' },
        true,
      ];
      const PERM_TXT = { granted: 'consentito', prompt: 'da confermare', denied: 'negato', unknown: '?' };
      let err;
      for (let i = 0; i < tries.length; i++) {
        const perm = await permissionState();
        onStep(`accesso fotocamera ${i + 1}/${tries.length} · permesso: ${PERM_TXT[perm] || perm}`, perm);
        if (perm === 'denied') { const e = new Error('Permesso negato'); e.name = 'NotAllowedError'; throw e; }
        const pending = navigator.mediaDevices.getUserMedia({ video: tries[i], audio: false });
        try {
          // con permesso già dato 8 s bastano; altrimenti lasciamo tempo per rispondere alla richiesta
          const res = await within(pending, perm === 'granted' ? 8000 : 25000);
          if (res === TIMEOUT) {
            pending.then(s => s.getTracks().forEach(t => t.stop())).catch(() => {});
            err = new Error(perm === 'granted' ? 'La fotocamera non risponde' : 'Nessuna risposta alla richiesta di permesso');
            err.name = perm === 'granted' ? 'Timeout' : 'PermissionTimeout';
            if (perm !== 'granted') break;
            continue;
          }
          stream = res; break;
        } catch (e) { err = e; if (e.name === 'NotAllowedError' || e.name === 'SecurityError') break; }
      }
      if (!stream) throw err || new Error('Fotocamera non disponibile');
      track = stream.getVideoTracks()[0];
      video.srcObject = stream;
      onStep('avvio anteprima');
      await within(video.play().catch(() => {}), 3000);
      await within(new Promise(r => {
        if (video.videoWidth) return r();
        video.addEventListener('loadedmetadata', r, { once: true });
        video.addEventListener('resize', r, { once: true });
      }), 5000);

      onStep('lettura funzioni');
      try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { caps = {}; }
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
      flashModes = ['off'];
      const fl = (photoCaps && photoCaps.fillLightMode) || [];
      if (fl.includes('auto')) flashModes.push('auto');
      if (fl.includes('flash')) flashModes.push('flash');
      if (caps.torch) flashModes.push('torch');
      if (!flashModes.includes(flash)) flash = 'off';
      if (flash === 'torch') await within(setTorch(true), 2000);
      // messa a fuoco continua se possibile (senza attendere)
      try {
        if (caps.focusMode && caps.focusMode.includes('continuous')) within(track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {}), 2000);
      } catch (e) {}
    })();
    try { await starting; } finally { starting = null; }
  }

  function stop() {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; track = null; imageCapture = null;
    if (video) video.srcObject = null;
  }

  async function setTorch(on) {
    if (!track || !caps.torch) return;
    try { await within(track.applyConstraints({ advanced: [{ torch: on }] }), 2000); } catch (e) {}
  }

  async function cycleFlash() {
    const i = flashModes.indexOf(flash);
    const next = flashModes[(i + 1) % flashModes.length];
    if (flash === 'torch' && next !== 'torch') await setTorch(false);
    flash = next;
    if (flash === 'torch') await setTorch(true);
    return flash;
  }

  function zoomInfo() { return caps.zoom ? { min: caps.zoom.min, max: Math.min(caps.zoom.max, 10), step: caps.zoom.step || 0.1 } : null; }
  async function setZoom(z) { try { await track.applyConstraints({ advanced: [{ zoom: z }] }); } catch (e) {} }

  async function focusAt(x, y) { // x,y normalizzati 0..1
    if (!track) return false;
    const adv = {};
    if (caps.pointsOfInterest || 'pointsOfInterest' in (track.getSettings ? track.getSettings() : {})) adv.pointsOfInterest = [{ x, y }];
    if (caps.focusMode) {
      if (caps.focusMode.includes('single-shot')) adv.focusMode = 'single-shot';
      else if (caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
    }
    if (!Object.keys(adv).length) return false;
    try { await track.applyConstraints({ advanced: [adv] }); return true; } catch (e) { return false; }
  }

  function grabFrame() {
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.96));
  }

  // Ritorna un Blob immagine
  async function capture(method = 'photo') {
    if (!track) throw new Error('Fotocamera non attiva');
    if (method === 'photo' && imageCapture) {
      const settings = {};
      if (photoCaps && photoCaps.imageWidth && photoCaps.imageWidth.max) {
        settings.imageWidth = photoCaps.imageWidth.max;
        settings.imageHeight = photoCaps.imageHeight.max;
      }
      if (flash === 'auto' || flash === 'flash') settings.fillLightMode = flash;
      else if (photoCaps && photoCaps.fillLightMode && photoCaps.fillLightMode.includes('off')) settings.fillLightMode = 'off';
      let blob = null;
      try { blob = await within(imageCapture.takePhoto(settings), 7000); }
      catch (e) {
        try { blob = await within(imageCapture.takePhoto(), 7000); } catch (e2) { blob = null; }
      }
      if (blob === TIMEOUT) { blob = null; imageCapture = null; }
      // alcuni dispositivi spengono la torcia dopo lo scatto
      if (flash === 'torch') setTorch(true);
      if (blob && blob.size > 0) return blob;
    }
    if (flash === 'flash') { await setTorch(true); await new Promise(r => setTimeout(r, 350)); }
    const b = await grabFrame();
    if (flash === 'flash') setTorch(false);
    return b;
  }

  function info() {
    const s = track && track.getSettings ? track.getSettings() : {};
    let txt = `Anteprima: ${s.width || video?.videoWidth || '?'}×${s.height || video?.videoHeight || '?'}`;
    if (photoCaps && photoCaps.imageWidth) txt += ` · Foto: ${photoCaps.imageWidth.max}×${photoCaps.imageHeight.max}`;
    else txt += ' · Foto: come anteprima (usa "Sistema" per la massima qualità)';
    return txt;
  }

  return {
    start, stop, capture, cycleFlash, setZoom, zoomInfo, focusAt, info,
    isActive: () => !!stream,
    flashMode: () => flash,
    flashModes: () => flashModes.slice(),
    hasPhotoCapture: () => !!imageCapture,
  };
})();
