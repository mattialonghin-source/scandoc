/* Gestione fotocamera: stream, scatto alla massima risoluzione, flash/torcia, zoom, messa a fuoco. */
const Camera = (() => {
  let stream = null, track = null, imageCapture = null;
  let caps = {}, photoCaps = null;
  let flashModes = ['off'];   // disponibili tra: off, auto, flash, torch
  let flash = 'off';
  let video = null;
  let starting = null;

  async function start(videoEl) {
    video = videoEl;
    if (stream) return;
    if (starting) return starting;
    starting = (async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Il browser non supporta la fotocamera (serve HTTPS).');
      const tries = [
        { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 }, aspectRatio: { ideal: 4 / 3 } },
        { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } },
        { facingMode: 'environment' },
        true,
      ];
      let err;
      for (const v of tries) {
        try { stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false }); break; }
        catch (e) { err = e; if (e.name === 'NotAllowedError' || e.name === 'SecurityError') break; }
      }
      if (!stream) throw err || new Error('Fotocamera non disponibile');
      track = stream.getVideoTracks()[0];
      video.srcObject = stream;
      await video.play().catch(() => {});
      await new Promise(r => { if (video.videoWidth) r(); else video.onloadedmetadata = () => r(); });

      caps = track.getCapabilities ? track.getCapabilities() : {};
      imageCapture = null; photoCaps = null;
      if ('ImageCapture' in window) {
        try {
          imageCapture = new ImageCapture(track);
          photoCaps = await imageCapture.getPhotoCapabilities();
        } catch (e) { photoCaps = null; }
      }
      flashModes = ['off'];
      const fl = (photoCaps && photoCaps.fillLightMode) || [];
      if (fl.includes('auto')) flashModes.push('auto');
      if (fl.includes('flash')) flashModes.push('flash');
      if (caps.torch) flashModes.push('torch');
      if (!flashModes.includes(flash)) flash = 'off';
      if (flash === 'torch') await setTorch(true);
      // messa a fuoco continua se possibile
      try {
        if (caps.focusMode && caps.focusMode.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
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
    try { await track.applyConstraints({ advanced: [{ torch: on }] }); } catch (e) {}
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
      try { blob = await imageCapture.takePhoto(settings); }
      catch (e) {
        try { blob = await imageCapture.takePhoto(); } catch (e2) { blob = null; }
      }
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
