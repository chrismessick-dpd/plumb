/* A simulated gs_usb (candleLight) adapter: a stand-in for a WebUSB USBDevice, for tests/canlink.html. It
   answers the gs_usb control requests with an STM32G0-class M_CAN's limits (40 MHz clock), records every
   control transfer, and hands over whatever frames a test pushes. Frames sent to it are recorded in .sent and
   echoed (as put on the bus) unless .ack is false; .onSend(frame) lets a test answer as the board would. */
(function (root) {
  'use strict';
  const G = root.GsUsb;
  const NOMINAL = { tseg1_min: 1, tseg1_max: 256, tseg2_min: 1, tseg2_max: 128, sjw_max: 128, brp_min: 1, brp_max: 512, brp_inc: 1 };
  const DATA = { tseg1_min: 1, tseg1_max: 32, tseg2_min: 1, tseg2_max: 16, sjw_max: 16, brp_min: 1, brp_max: 32, brp_inc: 1 };
  const lw = (l) => [l.tseg1_min, l.tseg1_max, l.tseg2_min, l.tseg2_max, l.sjw_max, l.brp_min, l.brp_max, l.brp_inc];
  function dv(words) { const d = new DataView(new ArrayBuffer(words.length * 4)); words.forEach((w, i) => d.setUint32(i * 4, w >>> 0, true)); return d; }

  /* A host frame as the adapter sends it: echo id RX, FD + BRS, payload zero-padded to the next FD length. */
  function hostFrame(id, payload, channel) {
    const n = G.DLC_LEN.find((l) => l >= payload.length);
    const buf = new Uint8Array(12 + 64), d = new DataView(buf.buffer);
    d.setUint32(0, G.ECHO_ID_RX, true);
    d.setUint32(4, id > 0x7FF ? (id | 0x80000000) >>> 0 : id, true);
    buf[8] = G.DLC_LEN.indexOf(n); buf[9] = channel || 0; buf[10] = G.FLAG_FD | G.FLAG_BRS;
    buf.set(payload, 12);
    return new DataView(buf.buffer);
  }

  class FakeAdapter {
    constructor(opts) {
      opts = opts || {};
      this.vendorId = 0x1D50; this.productId = 0x606F;
      this.productName = 'Simulated gs_usb'; this.serialNumber = opts.serial || 'SIM0001';
      this.configuration = null; this.claimed = {}; this.controls = []; this.mode = {}; this.timing = {};
      this.queue = []; this.waiters = [];
      this.sent = []; this.ack = true; this.onSend = null;
    }
    open() { return Promise.resolve(); }
    selectConfiguration() {
      this.configuration = { interfaces: [
        { interfaceNumber: 0, alternates: [{ interfaceClass: 0xFF }] },
        { interfaceNumber: 1, alternates: [{ interfaceClass: 0xFE }] } // DFU runtime
      ] };
      return Promise.resolve();
    }
    claimInterface(n) { this.claimed[n] = true; return Promise.resolve(); }
    releaseInterface(n) { delete this.claimed[n]; return Promise.resolve(); }
    close() { const w = this.waiters; this.waiters = []; w.forEach((x) => x.reject(new Error('device closed'))); return Promise.resolve(); }
    controlTransferOut(setup, data) {
      const bytes = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
      this.controls.push({ dir: 'out', request: setup.request, value: setup.value, index: setup.index, data: Array.from(bytes) });
      const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (setup.request === G.BREQ.MODE) this.mode[setup.value] = d.getUint32(0, true) === G.MODE_START ? 'start' : 'reset';
      if (setup.request === G.BREQ.BITTIMING || setup.request === G.BREQ.DATA_BITTIMING) {
        const t = { prop_seg: d.getUint32(0, true), phase_seg1: d.getUint32(4, true), phase_seg2: d.getUint32(8, true), sjw: d.getUint32(12, true), brp: d.getUint32(16, true) };
        (this.timing[setup.value] = this.timing[setup.value] || {})[setup.request === G.BREQ.BITTIMING ? 'nominal' : 'data'] = t;
      }
      return Promise.resolve({ status: 'ok', bytesWritten: bytes.byteLength });
    }
    controlTransferIn(setup, length) {
      this.controls.push({ dir: 'in', request: setup.request, value: setup.value, index: setup.index });
      let d;
      if (setup.request === G.BREQ.DEVICE_CONFIG) { d = new DataView(new ArrayBuffer(12)); d.setUint8(3, 1); }
      else if (setup.request === G.BREQ.BT_CONST) d = dv([G.FEATURE_FD | G.FEATURE_BT_CONST_EXT, 40e6].concat(lw(NOMINAL)));
      else if (setup.request === G.BREQ.BT_CONST_EXT) d = dv([G.FEATURE_FD | G.FEATURE_BT_CONST_EXT, 40e6].concat(lw(NOMINAL), lw(DATA)));
      else return Promise.resolve({ status: 'stall' });
      return Promise.resolve({ status: 'ok', data: new DataView(d.buffer, 0, Math.min(length, d.byteLength)) });
    }
    transferIn() {
      if (this.queue.length) return Promise.resolve({ status: 'ok', data: this.queue.shift() });
      return new Promise((resolve, reject) => this.waiters.push({ resolve: (d) => resolve({ status: 'ok', data: d }), reject }));
    }
    transferOut(ep, data) {
      const b = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength), d = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const f = { ep, echoId: d.getUint32(0, true), id: d.getUint32(4, true) & 0x1FFFFFFF, ext: !!(d.getUint32(4, true) & 0x80000000),
        flags: b[10], channel: b[9], len: G.DLC_LEN[b[8]], data: b.slice(12, 12 + G.DLC_LEN[b[8]]), size: b.byteLength };
      this.sent.push(f);
      setTimeout(() => {
        if (!this.ack) return;
        const e = new Uint8Array(b); new DataView(e.buffer).setUint32(0, f.echoId, true);
        this.pushRaw(new DataView(e.buffer));
        if (this.onSend) this.onSend(f);
      }, 1);
      return Promise.resolve({ status: 'ok', bytesWritten: b.byteLength });
    }
    pushRaw(d) { if (this.waiters.length) this.waiters.shift().resolve(d); else this.queue.push(d); }
    push(id, payload, channel) { this.pushRaw(hostFrame(id, payload instanceof Uint8Array ? payload : new Uint8Array(payload), channel)); }
  }

  root.FakeGsUsb = { Adapter: FakeAdapter, hostFrame, NOMINAL, DATA };
})(typeof window !== 'undefined' ? window : globalThis);
