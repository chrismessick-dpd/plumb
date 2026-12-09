/* gs_usb (candleLight) CAN FD adapters over WebUSB, for `interface usb gsusb` targets (assets/canlink.js).
   Follows the protocol as candleLight_fw include/gs_usb.h and Linux drivers/net/can/usb/gs_usb.c define it:
   every multi-byte field little endian, vendor requests to the vendor-class interface, bulk IN 1 / OUT 2.

   The channel runs in normal mode, so it ACKs what the board sends. send() puts one CAN FD frame (with BRS) on
   the bulk OUT endpoint and resolves when the adapter echoes it back, which it does once the frame is on the
   bus (acknowledged). Whether to send at all is canlink.js's decision, not this file's. */
(function (root) {
  'use strict';

  var KNOWN_IDS = [
    [0x1D50, 0x606F], // OpenMoko: candleLight / CANable
    [0x1209, 0x2323], // pid.codes: candleLight
    [0x1CD2, 0x606F], // CES CANext FD
    [0x16D0, 0x10B8]  // ABE CANdebugger FD
  ];
  var VENDOR_CLASS = 0xFF;
  var EP_IN = 1;   // 0x81 without its direction bit, as WebUSB numbers endpoints
  var EP_OUT = 2;
  var SEND_TIMEOUT_MS = 1000;
  var BREQ = { HOST_FORMAT: 0, BITTIMING: 1, MODE: 2, BT_CONST: 4, DEVICE_CONFIG: 5, DATA_BITTIMING: 10, BT_CONST_EXT: 11 };
  var HOST_FORMAT_LE = 0x0000BEEF;
  var MODE_RESET = 0, MODE_START = 1;
  var FEATURE_FD = 1 << 8, FEATURE_BT_CONST_EXT = 1 << 10, MODE_FLAG_FD = FEATURE_FD;
  var FLAG_OVERFLOW = 1, FLAG_FD = 2, FLAG_BRS = 4, FLAG_ESI = 8;
  var CAN_EFF_FLAG = 0x80000000, CAN_RTR_FLAG = 0x40000000, CAN_ERR_FLAG = 0x20000000;
  var CAN_ERR_BUSOFF = 0x40;
  var ECHO_ID_RX = 0xFFFFFFFF;
  var HEADER_LEN = 12;
  var BT_CONST_LEN = 40, BT_CONST_EXT_LEN = 72;
  var RX_REQUESTS = 8, RX_BUF_LEN = 512;
  // Defaults: 1 Mbit/s arbitration, 2 Mbit/s data, 80 % sample point.
  var DEFAULT_NOMINAL = 1000000, DEFAULT_DATA = 2000000, SAMPLE_POINT_PERMILLE = 800;
  var DLC_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];
  var QUIET_MS = 50;
  function nowMs() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

  function u32(dv, off) { return dv.getUint32(off, true); }

  function parseLimits(dv, off) {
    var f = function (i) { return u32(dv, off + 4 * i); };
    return { tseg1_min: f(0), tseg1_max: f(1), tseg2_min: f(2), tseg2_max: f(3), sjw_max: f(4), brp_min: f(5), brp_max: f(6), brp_inc: f(7) };
  }

  /* BT_CONST (40 bytes) or BT_CONST_EXT (72, adds the data-phase limits). null when short. */
  function parseBtConst(dv) {
    if (dv.byteLength < BT_CONST_LEN) return null;
    return {
      feature: u32(dv, 0), fclk_can: u32(dv, 4), nominal: parseLimits(dv, 8),
      data: dv.byteLength >= BT_CONST_EXT_LEN ? parseLimits(dv, 40) : null
    };
  }

  /* An exact bit timing from the adapter's own clock: the smallest prescaler that divides it exactly, the
     sample point as near sample_permille as the limits allow, SJW = phase_seg2. A 40 MHz clock gives 40 tq
     (SJW 8) at 1 Mbit/s and 20 tq (SJW 4) at 2 Mbit/s: an 80 % sample point and SJW at 20 % of the bit. */
  function solveBitTiming(fclk, bitrate, lim, samplePermille) {
    if (!bitrate || fclk % bitrate !== 0) return null;
    var ticks = fclk / bitrate;
    var inc = Math.max(lim.brp_inc, 1);
    for (var brp = Math.max(lim.brp_min, 1); brp <= lim.brp_max; brp += inc) {
      if (ticks % brp !== 0) continue;
      var tq = ticks / brp;
      var tseg2 = Math.floor((tq * (1000 - samplePermille) + 500) / 1000);
      tseg2 = Math.min(Math.max(tseg2, Math.max(lim.tseg2_min, 1)), lim.tseg2_max);
      var tseg1 = tq - 1 - tseg2;
      if (tseg1 >= Math.max(lim.tseg1_min, 2) && tseg1 <= lim.tseg1_max) {
        return { prop_seg: 1, phase_seg1: tseg1 - 1, phase_seg2: tseg2, sjw: Math.max(Math.min(tseg2, lim.sjw_max), 1), brp: brp };
      }
    }
    return null;
  }

  function words(arr) {
    var b = new Uint8Array(arr.length * 4), dv = new DataView(b.buffer);
    arr.forEach(function (v, i) { dv.setUint32(i * 4, v >>> 0, true); });
    return b;
  }
  function timingBytes(t) { return words([t.prop_seg, t.phase_seg1, t.phase_seg2, t.sjw, t.brp]); }
  function modeBytes(mode, flags) { return words([mode, flags]); }

  /* One IN transfer. Returns { kind: 'frame'|'overflow'|'echo'|'error'|'other', ... } or null. */
  function decodeFrame(dv, channel) {
    if (dv.byteLength < 11) return null;
    var echoId = u32(dv, 0), canId = u32(dv, 4), dlc = dv.getUint8(8), ch = dv.getUint8(9), flags = dv.getUint8(10);
    if (ch !== channel) return { kind: 'other', channel: ch };
    if (echoId !== ECHO_ID_RX) return { kind: 'echo', echoId: echoId };
    var payload = new Uint8Array(dv.buffer, dv.byteOffset + Math.min(HEADER_LEN, dv.byteLength), Math.max(dv.byteLength - HEADER_LEN, 0));
    if (canId & CAN_ERR_FLAG) {
      var data = new Uint8Array(8);
      data.set(payload.subarray(0, 8));
      return { kind: 'error', cls: (canId & 0x1FFFFFFF) >>> 0, data: data };
    }
    var fd = (flags & FLAG_FD) !== 0;
    var len = fd ? DLC_LEN[dlc & 15] : Math.min(dlc, 8);
    if (payload.length < len) return null; // truncated transfer
    var ext = (canId & CAN_EFF_FLAG) !== 0;
    var frame = {
      id: ext ? (canId & 0x1FFFFFFF) >>> 0 : canId & 0x7FF, ext: ext,
      data: payload.slice(0, len), fd: fd,
      brs: fd && (flags & FLAG_BRS) !== 0, esi: fd && (flags & FLAG_ESI) !== 0,
      rtr: !fd && (canId & CAN_RTR_FLAG) !== 0
    };
    return { kind: (flags & FLAG_OVERFLOW) ? 'overflow' : 'frame', frame: frame };
  }

  function describeError(cls) {
    var names = [[1, 'tx-timeout'], [2, 'lost-arbitration'], [4, 'controller'], [8, 'protocol'], [0x10, 'transceiver'],
      [0x20, 'no-ack'], [CAN_ERR_BUSOFF, 'bus-off'], [0x80, 'bus-error'], [0x100, 'restarted']];
    var parts = names.filter(function (n) { return cls & n[0]; }).map(function (n) { return n[1]; });
    return parts.length ? parts.join('+') : 'error frame 0x' + (cls >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }

  function isGsUsb(dev) {
    return KNOWN_IDS.some(function (p) { return p[0] === dev.vendorId && p[1] === dev.productId; });
  }

  /* One channel of an opened adapter. handlers: { frame(f), error(cls, data, text), overflow(), closed(reason) } */
  function GsUsbChannel(device, channel, handlers) {
    this.device = device;
    this.channel = channel || 0;
    this.h = handlers || {};
    this.ifnum = 0;
    this.running = false;
    this.timing = null;
    this.nextEcho = 0;
    this.echoWait = {}; // echo id -> { resolve, reject, timer }
  }

  /* One host frame for the OUT endpoint: an FD frame always takes the full 76-byte layout (candleLight drops
     shorter FD transfers); the payload is zero-padded to the next CAN FD length. */
  function encodeFrame(id, ext, payload, echoId, channel) {
    if (payload.length > 64) throw new Error('A CAN FD payload is at most 64 bytes');
    var len = DLC_LEN.filter(function (l) { return l >= payload.length; })[0];
    var buf = new Uint8Array(HEADER_LEN + 64), dv = new DataView(buf.buffer);
    dv.setUint32(0, echoId >>> 0, true);
    dv.setUint32(4, (ext ? (id | CAN_EFF_FLAG) : (id & 0x7FF)) >>> 0, true);
    buf[8] = DLC_LEN.indexOf(len); buf[9] = channel; buf[10] = FLAG_FD | FLAG_BRS; buf[11] = 0;
    buf.set(payload, HEADER_LEN);
    return buf;
  }

  /* Send one frame; resolves when the adapter echoes it (it reached the bus), rejects after a second without. */
  GsUsbChannel.prototype.send = function (id, ext, payload) {
    var self = this;
    if (!this.running) return Promise.reject(new Error('The channel isn\'t running'));
    var echoId = this.nextEcho; this.nextEcho = (this.nextEcho + 1) % 64;
    var buf = encodeFrame(id, ext, payload, echoId, this.channel);
    return new Promise(function (resolve, reject) {
      var w = self.echoWait[echoId] = { resolve: resolve, reject: reject };
      w.timer = setTimeout(function () {
        if (self.echoWait[echoId] !== w) return;
        delete self.echoWait[echoId];
        reject(new Error('The adapter didn\'t put the frame on the bus within 1 s (no ACK, bus off, or the board unpowered?)'));
      }, SEND_TIMEOUT_MS);
      self.device.transferOut(EP_OUT, buf).then(function (r) {
        if (r.status !== 'ok') throw new Error('USB send: ' + r.status);
      }).catch(function (e) {
        if (self.echoWait[echoId] !== w) return;
        clearTimeout(w.timer); delete self.echoWait[echoId];
        reject(e instanceof Error ? e : new Error(String(e)));
      });
    });
  };

  GsUsbChannel.prototype._setup = function (request, value) {
    return { requestType: 'vendor', recipient: 'interface', request: request, value: value, index: this.ifnum };
  };
  GsUsbChannel.prototype._out = function (request, value, data) {
    return this.device.controlTransferOut(this._setup(request, value), data).then(function (r) {
      if (r.status !== 'ok') throw new Error('gs_usb request ' + request + ': ' + r.status);
    });
  };
  GsUsbChannel.prototype._in = function (request, value, len) {
    return this.device.controlTransferIn(this._setup(request, value), len).then(function (r) {
      if (r.status !== 'ok') throw new Error('gs_usb request ' + request + ': ' + r.status);
      return r.data;
    });
  };

  /* Claim the vendor interface, read the clock and limits, solve the timing, reset, program both phases,
     start in FD mode, and keep RX_REQUESTS bulk-IN reads queued. */
  GsUsbChannel.prototype.open = function (nominal, data) {
    var self = this, d = this.device, ch = this.channel;
    nominal = nominal || DEFAULT_NOMINAL;
    data = data || DEFAULT_DATA;
    return d.open().then(function () {
      if (!d.configuration) return d.selectConfiguration(1);
    }).then(function () {
      var intf = d.configuration.interfaces.filter(function (i) {
        return i.alternates.some(function (a) { return a.interfaceClass === VENDOR_CLASS; });
      })[0];
      self.ifnum = intf ? intf.interfaceNumber : 0;
      return d.claimInterface(self.ifnum).catch(function (e) {
        throw new Error('Could not claim the bridge\'s USB interface ' + self.ifnum +
          ' (in use by another program?): ' + e.message);
      });
    }).then(function () {
      return self._out(BREQ.HOST_FORMAT, 1, words([HOST_FORMAT_LE]));
    }).then(function () {
      return self._in(BREQ.DEVICE_CONFIG, 1, 12);
    }).then(function (cfg) {
      if (cfg.byteLength < 4) throw new Error('short DEVICE_CONFIG reply');
      self.channels = cfg.getUint8(3) + 1;
      if (ch >= self.channels) throw new Error('adapter has ' + self.channels + ' channel(s); channel ' + ch + ' does not exist');
      return self._in(BREQ.BT_CONST, ch, BT_CONST_LEN);
    }).then(function (dv) {
      var basic = parseBtConst(dv);
      if (!basic) throw new Error('short BT_CONST reply');
      if (!(basic.feature & FEATURE_FD) || !(basic.feature & FEATURE_BT_CONST_EXT)) {
        throw new Error('adapter is not CAN FD capable (no FD / BT_CONST_EXT feature)');
      }
      return self._in(BREQ.BT_CONST_EXT, ch, BT_CONST_EXT_LEN);
    }).then(function (dv) {
      var ext = parseBtConst(dv);
      if (!ext || !ext.data) throw new Error('BT_CONST_EXT has no data-phase limits');
      var nbt = solveBitTiming(ext.fclk_can, nominal, ext.nominal, SAMPLE_POINT_PERMILLE);
      if (!nbt) throw new Error('no exact ' + nominal + ' bit/s timing from a ' + ext.fclk_can + ' Hz clock');
      var dbt = solveBitTiming(ext.fclk_can, data, ext.data, SAMPLE_POINT_PERMILLE);
      if (!dbt) throw new Error('no exact ' + data + ' bit/s data timing from a ' + ext.fclk_can + ' Hz clock');
      self.timing = { fclk: ext.fclk_can, nominal: nbt, data: dbt, nominalBps: nominal, dataBps: data };
      return self._out(BREQ.MODE, ch, modeBytes(MODE_RESET, 0))
        .then(function () { return self._out(BREQ.BITTIMING, ch, timingBytes(nbt)); })
        .then(function () { return self._out(BREQ.DATA_BITTIMING, ch, timingBytes(dbt)); })
        .then(function () { return self._out(BREQ.MODE, ch, modeBytes(MODE_START, MODE_FLAG_FD)); });
    }).then(function () {
      self.running = true;
      // A candleLight adapter releases frames heard after its previous close in a burst right after the next start
      // (seen on a bench board, 2026-12-09: a heartbeat counter from the last session came first, so count and age
      // lied for a moment). Frames in the first QUIET_MS after the start are dropped; a real one comes round again.
      self.quietUntil = nowMs() + root.GsUsb.quietMs; // adjustable, for tests
      self.dropped = 0;
      for (var i = 0; i < RX_REQUESTS; i++) self._read();
      return self.timing;
    });
  };

  GsUsbChannel.prototype._read = function () {
    var self = this;
    if (!this.running) return;
    this.device.transferIn(EP_IN, RX_BUF_LEN).then(function (r) {
      if (!self.running) return;
      if (r.status === 'ok' && r.data) self._handle(r.data);
      self._read(); // keep the queue full
    }, function (e) {
      if (!self.running) return;
      self.running = false;
      if (self.h.closed) self.h.closed(e && e.message ? e.message : String(e));
    });
  };

  GsUsbChannel.prototype._handle = function (dv) {
    var r = decodeFrame(dv, this.channel);
    if (!r) return;
    if ((r.kind === 'frame' || r.kind === 'overflow') && this.quietUntil && nowMs() < this.quietUntil) { this.dropped++; return; }
    if (r.kind === 'frame') { if (this.h.frame) this.h.frame(r.frame); }
    else if (r.kind === 'overflow') { if (this.h.overflow) this.h.overflow(); if (this.h.frame) this.h.frame(r.frame); }
    else if (r.kind === 'error') { if (this.h.error) this.h.error(r.cls, r.data, describeError(r.cls)); }
    else if (r.kind === 'echo') {
      var w = this.echoWait[r.echoId];
      if (w) { clearTimeout(w.timer); delete this.echoWait[r.echoId]; w.resolve(); }
    }
  };

  /* Leave the channel off the bus, then let the device go. Best effort. */
  GsUsbChannel.prototype.close = function () {
    var self = this, d = this.device;
    var wasRunning = this.running;
    this.running = false;
    Object.keys(this.echoWait).forEach(function (k) { var w = self.echoWait[k]; clearTimeout(w.timer); w.reject(new Error('Disconnected')); });
    this.echoWait = {};
    var p = wasRunning ? this._out(BREQ.MODE, this.channel, modeBytes(MODE_RESET, 0)).catch(function () {}) : Promise.resolve();
    return p.then(function () { return d.releaseInterface(self.ifnum).catch(function () {}); })
      .then(function () { return d.close().catch(function () {}); });
  };

  root.GsUsb = {
    KNOWN_IDS: KNOWN_IDS, BREQ: BREQ, FLAG_FD: FLAG_FD, FLAG_BRS: FLAG_BRS, FLAG_OVERFLOW: FLAG_OVERFLOW,
    CAN_ERR_FLAG: CAN_ERR_FLAG, CAN_ERR_BUSOFF: CAN_ERR_BUSOFF, ECHO_ID_RX: ECHO_ID_RX, DLC_LEN: DLC_LEN,
    MODE_RESET: MODE_RESET, MODE_START: MODE_START, FEATURE_FD: FEATURE_FD, FEATURE_BT_CONST_EXT: FEATURE_BT_CONST_EXT,
    parseBtConst: parseBtConst, solveBitTiming: solveBitTiming, timingBytes: timingBytes, decodeFrame: decodeFrame,
    describeError: describeError, isGsUsb: isGsUsb, Channel: GsUsbChannel, encodeFrame: encodeFrame, quietMs: QUIET_MS,
    filters: KNOWN_IDS.map(function (p) { return { vendorId: p[0], productId: p[1] }; })
  };
})(typeof window !== 'undefined' ? window : globalThis);
