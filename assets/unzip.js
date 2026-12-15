/* A small zip reader: the central directory, then stored or deflated entries inflated by the browser's own
   DecompressionStream('deflate-raw'). Enough for a fab package (Fabcheck's Send writes plain zips), with no library,
   so Plumb's CSP stays 'self'. No zip64, no encryption.

     const z = PlumbUnzip.open(bytes);      // Uint8Array
     z.names                                 // every file's path, folders left out
     await z.text(name), await z.bytes(name) */
(function () {
  'use strict';

  function open(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file');
    const count = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
    if (cdOff === 0xffffffff) throw new Error('Zip64 packages aren\'t read here');
    const entries = new Map(), dec = new TextDecoder();
    let p = cdOff;
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('The zip\'s directory is damaged');
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const flags = dv.getUint16(p + 8, true), local = dv.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
      if (!name.endsWith('/')) entries.set(name, { method, csize, usize, local, encrypted: !!(flags & 1) });
      p += 46 + nlen + xlen + clen;
    }
    async function read(name) {
      const e = entries.get(name);
      if (!e) throw new Error(name + ' isn\'t in the zip');
      if (e.encrypted) throw new Error(name + ' is encrypted');
      const at = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
      const raw = bytes.subarray(at, at + e.csize);
      if (e.method === 0) return raw;
      if (e.method !== 8) throw new Error(name + ' uses a zip method this reader doesn\'t know (' + e.method + ')');
      const out = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
      return new Uint8Array(out);
    }
    return {
      names: [...entries.keys()],
      bytes: read,
      text: async (name) => new TextDecoder().decode(await read(name)),
    };
  }

  window.PlumbUnzip = { open };
})();
