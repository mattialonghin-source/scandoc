/* Generatore PDF minimale: incorpora JPEG così come sono (DCTDecode), senza ricompressione. */
const PDF = (() => {
  const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };

  // Legge dimensioni e numero componenti dal marker SOF del JPEG
  function jpegInfo(b) {
    if (b[0] !== 0xFF || b[1] !== 0xD8) throw new Error('Non è un JPEG');
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xFF) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8], comps: b[i + 9] };
      }
      i += 2 + len;
    }
    throw new Error('JPEG senza SOF');
  }

  const fmt = n => (Math.round(n * 100) / 100).toString();

  /**
   * images: array di Uint8Array (JPEG)
   * pageMode: 'a4' | 'letter' | 'fit'
   */
  function build(images, pageMode = 'a4', title = 'Scansione') {
    const enc = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let pos = 0;
    const put = x => { const u = typeof x === 'string' ? enc.encode(x) : x; chunks.push(u); pos += u.length; };
    const startObj = n => { offsets[n] = pos; put(`${n} 0 obj\n`); };

    put('%PDF-1.4\n');
    put(new Uint8Array([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));

    const n = images.length;
    const pageObj = i => 4 + i * 3;
    const kids = images.map((_, i) => `${pageObj(i)} 0 R`).join(' ');

    startObj(1); put('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    startObj(2); put(`<< /Type /Pages /Count ${n} /Kids [${kids}] >>\nendobj\n`);
    const d = new Date(), p2 = v => String(v).padStart(2, '0');
    const date = `D:${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    const safeTitle = title.replace(/[()\\]/g, '').replace(/[^\x20-\x7E]/g, '_');
    startObj(3); put(`<< /Producer (ScanDoc) /Title (${safeTitle}) /CreationDate (${date}) >>\nendobj\n`);

    images.forEach((jpg, i) => {
      const info = jpegInfo(jpg);
      const cs = info.comps === 1 ? '/DeviceGray' : info.comps === 4 ? '/DeviceCMYK' : '/DeviceRGB';
      let pw, ph;
      const landscape = info.w > info.h;
      if (pageMode === 'fit') {
        // lato corto = 595pt (larghezza A4), proporzioni dell'immagine
        const s = 595.28 / Math.min(info.w, info.h);
        pw = info.w * s; ph = info.h * s;
      } else {
        const [a, b] = SIZES[pageMode] || SIZES.a4;
        [pw, ph] = landscape ? [b, a] : [a, b];
      }
      const s = Math.min(pw / info.w, ph / info.h);
      const dw = info.w * s, dh = info.h * s;
      const x = (pw - dw) / 2, y = (ph - dh) / 2;
      const content = `q ${fmt(dw)} 0 0 ${fmt(dh)} ${fmt(x)} ${fmt(y)} cm /Im0 Do Q\n`;
      const po = pageObj(i);

      startObj(po);
      put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(pw)} ${fmt(ph)}] /Resources << /XObject << /Im0 ${po + 2} 0 R >> >> /Contents ${po + 1} 0 R >>\nendobj\n`);
      startObj(po + 1);
      put(`<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`);
      startObj(po + 2);
      put(`<< /Type /XObject /Subtype /Image /Width ${info.w} /Height ${info.h} /ColorSpace ${cs} /BitsPerComponent 8 ${info.comps === 4 ? '/Decode [1 0 1 0 1 0 1 0] ' : ''}/Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
      put(jpg);
      put('\nendstream\nendobj\n');
    });

    const total = 4 + n * 3;
    const xref = pos;
    let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
    for (let k = 1; k < total; k++) x += String(offsets[k]).padStart(10, '0') + ' 00000 n \n';
    put(x);
    put(`trailer\n<< /Size ${total} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  return { build, jpegInfo };
})();
if (typeof module !== 'undefined') module.exports = PDF;
