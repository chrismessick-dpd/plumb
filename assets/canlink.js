/* CAN targets read in the page: `interface usb gsusb …` over WebUSB (assets/gsusb.js).

   A CAN board streams; nothing is asked. So a telemetry point names a frame and a field in it, and the link
   keeps the latest frame of every id. Reads cost nothing and never wait.

     interface usb gsusb [SERIAL][/CHANNEL] [NOMINAL/DATA] [stale=2.5s] [send=on]
         `interface usb gsusb /0 1000000/2000000`: the only gs_usb adapter attached, channel 0, CAN FD.
         Without send=on the target only listens.
     telemetry NAME UNIT "can ID QUERY" [limits]
         ID is the arbitration id (0x7FF and below: standard, above: extended). QUERY is one of:
           age                      seconds since the latest frame with that id (never stale)
           count                    frames seen with that id since Connect
           byte N [MODS]            byte N of the payload
           pb F[.G…][[i]] [AS] [MODS]  field F of the payload read as protobuf (nested by .G; [i] is entry i of
                                    a repeated field, packed or not), where AS is nothing (unsigned), sint
                                    (zigzag), bit N, enum A|B|C (the name at the value), text, or hex (bytes,
                                    or a number as 0x%08x)
         MODS, in any order: ÷D and ×D scale a number; `when F[.G]=V` takes the value only from frames whose
         field F[.G] is V (absent reads 0) and holds it between them (a frame that pages its contents); `invalid N`
         reads the raw value N as no reading.
     command NAME params "can ID pb F=V … [echo ID seq F result F enum A|B ok B [cause F enum …]] [confirm] [stop]"
         Fields to encode: F=V unsigned, Fs=V zigzag sint32, F=#seq the next sequence number. With an echo the
         board answers on frame ID: #seq is one more than the seq it last published there (the board's count always
         wins, so a restart or a dropped command never leaves us ahead of it), and the command waits up to 1 s for the frame whose seq field is the one sent, then
         returns the result's name when it's the ok one and fails with the result and cause otherwise.
           confirm   the operator says yes before every send (onConfirm)
           stop      sent even when sending isn't armed, and never asks: the way to make the board safe
         Several frames: join them with "then" ("can … then can …"). They go in order, each waiting for its
         echo, and the first refusal stops the rest. One confirm covers them all; stop only if every part is.

   Sending takes three things: send=on on the interface line, a live link, and arming it in the page (a
   stop command needs only the first two). Arming lasts until Disconnect.

   Payloads may be zero-padded to the next CAN FD length: a protobuf payload decodes as sent, else trimmed of
   the padding, else grown back a byte at a time (so a message whose last real byte is 0x00 still decodes).
   Proto3 leaves out fields at their default, so an absent field reads 0 (or "" as text). */
(function (root) {
  'use strict';
  const G = root.GsUsb;
  const now = () => performance.now();

  /* ---------- Interface line ---------- */

  function parseIface(iface) {
    if (!iface || iface.type !== 'usb' || iface.parts[0] !== 'gsusb') return null;
    const o = { serial: null, channel: 0, nominal: 1000000, data: 2000000, stale: 2.5, send: false };
    for (const p of iface.parts.slice(1)) {
      let m;
      if ((m = /^stale=([\d.]+)(ms|s)?$/.exec(p))) o.stale = +m[1] / (m[2] === 'ms' ? 1000 : 1);
      else if ((m = /^send=(on|off)$/.exec(p))) o.send = m[1] === 'on';
      else if ((m = /^(\d+)\/(\d+)$/.exec(p))) { o.nominal = +m[1]; o.data = +m[2]; }
      else if ((m = /^([^/]*)(?:\/(\d))?$/.exec(p))) { if (m[1]) o.serial = m[1]; if (m[2] != null) o.channel = +m[2]; }
      else throw new Error('Can\'t read ' + p + ' on the interface line');
    }
    return o;
  }
  const isCanIface = (iface) => !!(iface && iface.type === 'usb' && iface.parts[0] === 'gsusb');

  /* ---------- Queries ---------- */

  function parseId(s) {
    const m = /^0x([0-9a-f]+)$/i.exec(s);
    if (!m) throw new Error('A CAN id is hex, such as 0x123: ' + s);
    const id = parseInt(m[1], 16);
    if (id > 0x1FFFFFFF) throw new Error('CAN id out of range: ' + s);
    return { id, ext: id > 0x7FF };
  }
  const idText = (q) => '0x' + q.id.toString(16).toUpperCase();

  function compileQuery(text) {
    const w = String(text).trim().split(/\s+/);
    if (w[0] !== 'can' || w.length < 3) throw new Error('A CAN point reads "can ID QUERY", such as "can 0x123 pb 1"');
    const q = parseId(w[1]);
    q.text = String(text).trim();
    let i = 2;
    // After the field: ÷D, ×D, when F[.G]=V, and invalid N, in any order.
    const mods = () => {
      q.div = 1; q.mul = 1; q.when = null; q.invalid = null;
      for (;;) {
        let m;
        if ((m = /^[÷/]([\d.]+)$/.exec(w[i] || ''))) { q.div = +m[1]; i++; }
        else if ((m = /^[×*x]([\d.]+)$/.exec(w[i] || ''))) { q.mul = +m[1]; i++; }
        else if (w[i] === 'when') {
          const c = /^(\d+(?:\.\d+)*)=(\d+)$/.exec(w[i + 1] || '');
          if (!c) throw new Error('when takes a field and a value, such as when 9.2=1');
          q.when = { path: c[1].split('.').map(Number), v: +c[2] }; i += 2;
        } else if (w[i] === 'invalid') {
          if (!/^\d+$/.test(w[i + 1] || '')) throw new Error('invalid takes the raw value that means no reading, such as invalid 4095');
          q.invalid = +w[i + 1]; i += 2;
        } else break;
      }
    };
    if (w[i] === 'age' || w[i] === 'count') { q.kind = w[i++]; }
    else if (w[i] === 'byte') { q.kind = 'byte'; q.byte = +w[i + 1]; i += 2; if (!(q.byte >= 0 && q.byte < 64)) throw new Error('byte is 0 to 63'); mods(); if (q.when) throw new Error('when goes with pb points'); }
    else if (w[i] === 'pb') {
      q.kind = 'pb';
      const pm = /^(\d+(?:\.\d+)*)(?:\[(\d+)\])?$/.exec(w[i + 1] || '');
      const path = pm ? pm[1].split('.').map(Number) : [];
      if (!path.length || path.some((f) => !(f >= 1 && f < 536870912 && Number.isInteger(f)))) throw new Error('pb takes a field number, such as pb 3, pb 9.1, or pb 9.3[2] (an entry of a repeated field)');
      q.path = path; q.index = pm && pm[2] != null ? +pm[2] : null; i += 2;
      q.as = 'uint';
      if (w[i] === 'sint' || w[i] === 'text' || w[i] === 'hex') q.as = w[i++];
      else if (w[i] === 'bit') { q.as = 'bit'; q.bit = +w[i + 1]; i += 2; if (!(q.bit >= 0 && q.bit < 64)) throw new Error('bit is 0 to 63'); }
      else if (w[i] === 'enum') { q.as = 'enum'; q.names = (w[i + 1] || '').split('|'); i += 2; if (q.names.length < 2) throw new Error('enum lists names: enum OFF|ON'); }
      mods();
      if (q.index != null && (q.as === 'text' || q.as === 'hex')) throw new Error('An entry of a repeated field reads as a number');
    } else throw new Error('After the id: age, count, byte N, or pb F');
    if (i < w.length) throw new Error('Can\'t read "' + w.slice(i).join(' ') + '"');
    return q;
  }

  /* ---------- Protobuf, without a schema ---------- */

  class DecodeError extends Error {}

  function readVarint(b, pos) {
    let lo = 0, hi = 0, shift = 0, i = pos.i;
    for (let n = 0; n < 10; n++) {
      if (i >= b.length) throw new DecodeError('truncated varint');
      const byte = b[i++];
      if (shift < 28) lo |= (byte & 0x7F) << shift;
      else if (shift === 28) { lo |= (byte & 0x0F) << 28; hi |= (byte & 0x7F) >> 4; }
      else hi |= (byte & 0x7F) << (shift - 32);
      shift += 7;
      if (!(byte & 0x80)) { pos.i = i; return { lo: lo >>> 0, hi: hi >>> 0 }; }
    }
    throw new DecodeError('varint too long');
  }

  // field -> its last value: { wt: 0, lo, hi } | { wt: 2, bytes } | { wt: 1|5, bytes }. Tag 0, an unknown
  // wire type, or anything truncated is an error, which is what lets the padding be found.
  function pbFields(b) {
    const out = new Map(), pos = { i: 0 };
    out.all = new Map(); // field -> every occurrence in order (a repeated field)
    const set = out.set.bind(out);
    out.set = (f, v) => { set(f, v); if (!out.all.has(f)) out.all.set(f, []); out.all.get(f).push(v); return out; };
    while (pos.i < b.length) {
      const key = readVarint(b, pos).lo, f = key >>> 3, wt = key & 7;
      if (f === 0) throw new DecodeError('invalid tag 0');
      if (wt === 0) { const v = readVarint(b, pos); out.set(f, { wt, lo: v.lo, hi: v.hi }); }
      else if (wt === 2) {
        const len = readVarint(b, pos).lo;
        if (pos.i + len > b.length) throw new DecodeError('truncated field');
        out.set(f, { wt, bytes: b.subarray(pos.i, pos.i + len) }); pos.i += len;
      } else if (wt === 1 || wt === 5) {
        const n = wt === 1 ? 8 : 4;
        if (pos.i + n > b.length) throw new DecodeError('truncated field');
        out.set(f, { wt, bytes: b.subarray(pos.i, pos.i + n) }); pos.i += n;
      } else throw new DecodeError('invalid wire type ' + wt);
    }
    return out;
  }

  function pbPadded(b) {
    try { return pbFields(b); } catch (raw) {
      if (!(raw instanceof DecodeError)) throw raw;
      let end = b.length; while (end > 0 && b[end - 1] === 0) end--;
      let last = raw;
      for (let len = end; len < b.length; len++) {
        try { return pbFields(b.subarray(0, len)); } catch (e) { if (!(e instanceof DecodeError)) throw e; last = e; }
      }
      throw new Error('Not protobuf: ' + last.message);
    }
  }

  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

  // A repeated varint field's entries: packed (one length-delimited run) or one occurrence each, or both.
  function packed(occ) {
    const out = [];
    (occ || []).forEach((x) => {
      if (x.wt === 0) out.push(x.lo + x.hi * 4294967296);
      else if (x.wt === 2) { const pos = { i: 0 }; while (pos.i < x.bytes.length) { const v = readVarint(x.bytes, pos); out.push(v.lo + v.hi * 4294967296); } }
      else throw new Error('Only varint repeated fields have entries here');
    });
    return out;
  }
  // The value at a path (absent: null) and the fields holding its last hop.
  function pbPath(fields, path) {
    let v = fields;
    for (let k = 0; k < path.length; k++) {
      const f = v.get(path[k]);
      if (!f) return { got: null, holder: v };
      if (k === path.length - 1) return { got: f, holder: v };
      if (f.wt !== 2) throw new Error('Field ' + path.slice(0, k + 1).join('.') + ' isn\'t a message');
      v = pbFields(f.bytes);
    }
    return { got: null, holder: v };
  }
  // Whether a frame's field at when's path is its value (an absent field reads 0, as proto3 leaves it out).
  function pbMatches(fields, when) {
    const { got } = pbPath(fields, when.path);
    return (got && got.wt === 0 && !got.hi ? got.lo : 0) === when.v;
  }
  function number(n, q, path) {
    if (q.invalid != null && n === q.invalid) throw new Error('Field ' + path + ' reads ' + n + ', which means no valid reading');
    if (q.as === 'bit') return q.bit < 32 ? Math.floor(n / Math.pow(2, q.bit)) % 2 : 0;
    if (q.as === 'enum') return q.names[n] !== undefined ? q.names[n] : String(n);
    if (q.as === 'sint') { const lo = n >>> 0; n = (lo >>> 1) ^ -(lo & 1); }
    return (q.mul || 1) === 1 && (q.div || 1) === 1 ? n : n * (q.mul || 1) / (q.div || 1);
  }

  function pbValue(fields, q) {
    if (q.index != null) {
      const { got, holder } = pbPath(fields, q.path), path = q.path.join('.');
      const entries = got ? packed(holder.all.get(q.path[q.path.length - 1])) : [];
      if (q.index >= entries.length) throw new Error('Field ' + path + ' has ' + entries.length + ' entries; no [' + q.index + ']');
      return number(entries[q.index], q, path);
    }
    let v = fields;
    for (let k = 0; k < q.path.length; k++) {
      const f = v.get(q.path[k]);
      const lastHop = k === q.path.length - 1;
      if (!f) { v = null; break; }
      if (lastHop) { v = f; break; }
      if (f.wt !== 2) throw new Error('Field ' + q.path.slice(0, k + 1).join('.') + ' isn\'t a message');
      v = pbFields(f.bytes);
    }
    if (q.as === 'hex' && v && v.wt === 0) return '0x' + (v.hi ? v.hi.toString(16) + v.lo.toString(16).padStart(8, '0') : v.lo.toString(16).padStart(8, '0'));
    if (q.as === 'text' || q.as === 'hex') {
      if (!v) return '';
      if (!v.bytes) throw new Error('Field ' + q.path.join('.') + ' isn\'t bytes');
      return q.as === 'hex' ? hex(v.bytes) : new TextDecoder().decode(v.bytes);
    }
    if (v && v.wt !== 0) throw new Error('Field ' + q.path.join('.') + ' isn\'t a number');
    const lo = v ? v.lo : 0, hi = v ? v.hi : 0;
    if (q.as === 'bit') { if (q.invalid != null && lo + hi * 4294967296 === q.invalid) return number(q.invalid, q, q.path.join('.')); return q.bit < 32 ? (lo >>> q.bit) & 1 : (hi >>> (q.bit - 32)) & 1; }
    if (q.as === 'enum' && hi) return String(lo);
    if (q.as === 'sint') return number(lo, q, q.path.join('.'));
    return number(lo + hi * 4294967296, q, q.path.join('.'));
  }

  /* ---------- Commands ---------- */

  function pushVarint(out, v) { v = v >>> 0; while (v > 0x7F) { out.push((v & 0x7F) | 0x80); v >>>= 7; } out.push(v); }

  // wire: "can 0x321 pb 1=#seq 3=4 4s=-2 echo 0x123 seq 1 result 8 enum NONE|DONE|NO ok DONE confirm", after
  // Plumb put the parameters in. Values stay text until encoded, so a command can be checked without its params.
  function compileCommand(wire) {
    const w = String(wire).trim().split(/\s+/);
    if (w[0] !== 'can' || w[2] !== 'pb') throw new Error('A CAN command reads "can ID pb F=V …"');
    const c = Object.assign(parseId(w[1]), { fields: [], echo: null, confirm: false, stop: false });
    let i = 3;
    for (; i < w.length && /^\d/.test(w[i]); i++) {
      const m = /^(\d+)(s?)=(#seq|[-+]?\d+|\{\w+\})$/.exec(w[i]);
      if (!m) throw new Error('Can\'t read field ' + w[i] + ' (F=V, or Fs=V for a signed value)');
      if (!(+m[1] >= 1 && +m[1] < 536870912)) throw new Error('Field number out of range: ' + w[i]);
      c.fields.push({ f: +m[1], signed: !!m[2], v: m[3] });
    }
    if (!c.fields.length) throw new Error('A CAN command encodes at least one field, such as 1=#seq');
    while (i < w.length) {
      const k = w[i++];
      if (k === 'confirm') c.confirm = true;
      else if (k === 'stop') c.stop = true;
      else if (k === 'echo') {
        if (c.echo) throw new Error('One echo per command');
        const e = c.echo = Object.assign(parseId(w[i++] || ''), { seq: 0, result: 0, names: null, ok: null, cause: 0, causes: null });
        let last = null;
        const num = (what) => { const n = +w[i++]; if (!(n >= 1 && Number.isInteger(n))) throw new Error(what + ' takes a field number'); return n; };
        while (i < w.length && ['seq', 'result', 'cause', 'enum', 'ok'].includes(w[i])) {
          const kk = w[i++];
          if (kk === 'seq') e.seq = num('seq');
          else if (kk === 'result') { e.result = num('result'); last = 'names'; }
          else if (kk === 'cause') { e.cause = num('cause'); last = 'causes'; }
          else if (kk === 'enum') { if (!last) throw new Error('enum follows result F or cause F'); e[last] = (w[i++] || '').split('|'); }
          else e.ok = w[i++];
        }
        if (!e.seq || !e.result) throw new Error('An echo names its seq and result fields: echo ID seq F result F …');
        if (!e.names || e.ok == null) throw new Error('The echo\'s result needs enum NAMES and ok NAME');
        if (!e.names.includes(e.ok)) throw new Error('ok ' + e.ok + ' isn\'t one of the result names');
        if (!c.fields.some((x) => x.v === '#seq')) throw new Error('An echo matches on the seq sent: encode one field as F=#seq');
      } else throw new Error('Can\'t read "' + k + '" (after the fields: echo …, confirm, stop)');
    }
    return c;
  }

  // A command's frame text: one or more frames joined by "then".
  function compileCommands(wire) {
    const parts = String(wire).trim().split(/\s+then\s+/);
    return parts.map((p, k) => { try { return compileCommand(p); } catch (e) { throw parts.length > 1 ? new Error('Frame ' + (k + 1) + ': ' + e.message) : e; } });
  }

  function encodeFields(c, seq) {
    const out = [];
    c.fields.forEach((x) => {
      const v = x.v === '#seq' ? seq : parseInt(x.v, 10);
      if (!Number.isFinite(v)) throw new Error('Field ' + x.f + ' has no value (' + x.v + ')');
      if (x.signed ? (v < -2147483648 || v > 2147483647) : (v < 0 || v > 4294967295)) throw new Error('Field ' + x.f + ' is out of range: ' + v);
      if (v === 0) return; // proto3: a default isn't sent
      pushVarint(out, x.f << 3);
      pushVarint(out, x.signed ? ((v << 1) ^ (v >> 31)) >>> 0 : v);
    });
    return new Uint8Array(out);
  }

  function encodeCommand(wire, seq) {
    const c = compileCommand(wire);
    return { id: c.id, ext: c.ext, payload: encodeFields(c, seq), cmd: c };
  }

  const frameText = (f) => (f.ext ? 'ext ' : '') + '0x' + f.id.toString(16).toUpperCase() + ' [' + hex(f.payload) + ']';
  const nameAt = (names, v) => (names && names[v] && names[v] !== '-' ? names[v] : String(v));
  const SEQ_MAX = 0xFFFF; // the boards keep a 16-bit seq

  /* ---------- Links: a target's view of an adapter channel ----------
     Several targets may share one adapter channel: boards on one CAN network, reached through any one adapter on
     it. The channel is a port, opened by the first target that connects to it and closed when the last one leaves;
     every frame goes to every target on it. Each target keeps its own fences (Connect, Arm sending, a stop) and its
     own seq counts. A target joins an open port only when it picks that very adapter: the serial on its interface
     line, the only adapter attached, or the one chosen at Connect. */

  const links = {};
  const ports = []; // { device, channel, nominal, data, ch, timing, links: Set }
  let onChange = () => {}; // (link, why): why is 'send' or 'arm' when only the card's CAN row changed
  // Asked before every confirm command; resolves true to send. With no hook set, nothing is confirmed.
  let confirmHook = async () => false;
  const ECHO_MS = 1000;

  // One adapter, however it was found: the same object, or the same USB ids and serial (a chooser may hand back a
  // fresh object for a device already open).
  const sameDevice = (a, b) => a === b || !!(a && b && a.serialNumber && a.serialNumber === b.serialNumber && a.vendorId === b.vendorId && a.productId === b.productId);
  const portOf = (device, channel) => ports.find((p) => sameDevice(p.device, device) && p.channel === channel);
  function closePort(p) { const i = ports.indexOf(p); if (i >= 0) ports.splice(i, 1); }
  async function openPort(device, cfg) {
    const p = { device, channel: cfg.channel, nominal: cfg.nominal, data: cfg.data, ch: null, timing: null, links: new Set() };
    p.ch = new G.Channel(device, cfg.channel, {
      frame: (f) => p.links.forEach((l) => l._frame(f)),
      overflow: () => p.links.forEach((l) => { l.overflows++; }),
      error: (cls, data, text) => p.links.forEach((l) => { l.bus = text; l.busAt = now(); onChange(l); }),
      closed: (why) => { closePort(p); p.links.forEach((l) => l._lost(why || 'The adapter left USB')); p.links.clear(); }
    });
    ports.push(p);
    // A second target connecting while this one opens waits on the same opening.
    p.ready = p.ch.open(cfg.nominal, cfg.data).then((t) => { p.timing = t; return p; }, async (e) => {
      closePort(p); try { await p.ch.close(); } catch (x) { /* already gone */ } throw e;
    });
    return p.ready;
  }
  async function joinPort(device, cfg) {
    const p = portOf(device, cfg.channel);
    if (!p) {
      // A Channel claims the whole device and reads its one bulk-in endpoint, so two channels of one adapter can't be
      // open at once yet: targets share a channel, not an adapter.
      const busy = ports.find((x) => sameDevice(x.device, device));
      if (busy) throw new Error('That adapter’s channel ' + busy.channel + ' is open for ' + (Array.from(busy.links).map((l) => l.name).join(', ') || 'another target') + '; two channels of one adapter at once aren’t supported yet');
      return openPort(device, cfg);
    }
    if (p.nominal !== cfg.nominal || p.data !== cfg.data) {
      const other = Array.from(p.links).map((l) => l.name).join(', ') || 'another target';
      throw new Error('That adapter channel is open at ' + p.nominal + '/' + p.data + ' bit/s for ' + other + '; this interface line asks for ' + cfg.nominal + '/' + cfg.data);
    }
    return p.ready;
  }

  class Link {
    constructor(name) {
      this.name = name;
      this.state = 'off';      // off | connecting | live | lost
      this.frames = new Map(); // id -> { data, t, n, fields, err }
      this.err = null;         // the last connect or receive error
      this.bus = null;         // the latest controller error frame, as text
      this.busAt = 0;
      this.overflows = 0;
      this.total = 0;
      this.rate = 0;
      this.seq = 0;          // the last seq sent, on any frame
      this.seqs = new Map(); // the last seq sent, by the frame that echoes it: a board answering on two frames
                             // (say a controller's and a subsystem's) counts each on its own
      this.armed = false;    // sending allowed (a stop command doesn't ask)
      this.sent = 0;
      this.lastSend = null;  // { text, at, ok, result }
      this.waiters = [];     // commands waiting for their echo
      this.whens = new Map(); // query text -> query, for points that take one page's frames
      this.held = new Map();  // query text -> { v | err, t }: their values between pages
      this.ch = null;
      this.cfg = null;
      this.device = null;
      this.port = null;  // the adapter channel this target is on (see ports)
      this._win = []; // frame times for the rate
    }
    get live() { return this.state === 'live'; }

    async connect(cfg, device) {
      this.cfg = cfg;
      this.err = null;
      this.state = 'connecting'; onChange(this);
      try {
        if (this.port) await this._leave();
        if (!device) device = await pickDevice(cfg);
        this.device = device;
        const p = await joinPort(device, cfg);
        this.frames.clear(); this.held.clear(); this.total = 0; this.overflows = 0; this.bus = null; this._win = [];
        this.armed = false; this.sent = 0; this.lastSend = null; this.seq = 0; this.seqs.clear();
        this.port = p; this.ch = p.ch; this.timing = p.timing;
        p.links.add(this);
        this.state = 'live';
      } catch (e) {
        this.state = 'off';
        this.err = e.name === 'NotFoundError' ? null : e.message; // NotFoundError: the chooser was cancelled
        this.port = null; this.ch = null;
      }
      onChange(this);
    }

    async disconnect() {
      this.state = 'off'; this._drop('Disconnected'); onChange(this);
      await this._leave();
    }

    // Off the port; the adapter channel closes when its last target leaves.
    async _leave() {
      const p = this.port; this.port = null; this.ch = null;
      if (!p) return;
      p.links.delete(this);
      if (!p.links.size) { closePort(p); try { await p.ch.close(); } catch (x) { /* already gone */ } }
    }

    _lost(why) { this.state = 'lost'; this.err = why; this.port = null; this.ch = null; this._drop(why); onChange(this); }

    // Other targets on this link's adapter channel (several boards on one CAN network).
    get sharing() { return this.port ? Array.from(this.port.links).filter((l) => l !== this).map((l) => l.name) : []; }

    _frame(f) {
      const id = f.id;
      let e = this.frames.get(id);
      if (!e) { e = { n: 0 }; this.frames.set(id, e); }
      e.data = f.data; e.t = now(); e.n++; e.fields = undefined; e.err = null;
      this.total++;
      this.whens.forEach((q, text) => {
        if (q.id !== id) return;
        const fields = this._decoded(e);
        if (!fields) return;
        try { if (pbMatches(fields, q.when)) this.held.set(text, { v: pbValue(fields, q), t: e.t }); }
        catch (x) { this.held.set(text, { err: x.message, t: e.t }); }
      });
      this._win.push(e.t);
      if (this.waiters.length) this._echo(id, e);
    }

    _decoded(e) {
      if (e.fields === undefined) { try { e.fields = pbPadded(e.data); } catch (x) { e.fields = null; e.err = x.message; } }
      return e.fields;
    }

    _echo(id, e) {
      this.waiters.slice().forEach((w) => {
        if (w.echo.id !== id) return;
        const fields = this._decoded(e);
        if (!fields) return;
        const got = fields.get(w.echo.seq);
        if (got && got.wt === 0 && got.lo === w.seq) { this._unwait(w); w.resolve(fields); }
      });
    }

    _unwait(w) { clearTimeout(w.timer); this.waiters = this.waiters.filter((x) => x !== w); }
    _drop(why) { this.armed = false; this.waiters.slice().forEach((w) => { this._unwait(w); w.reject(new Error(why)); }); }

    arm(on) {
      if (on && !this.live) throw new Error('Not connected');
      if (on && !this.canSend) throw new Error('This target only listens: add send=on to its interface line');
      this.armed = !!on; onChange(this, 'arm');
    }
    get canSend() { return !!(this.cfg && this.cfg.send); }

    // The seq a command carries: one past the board's, from its echo frame. The board's own count always wins: a
    // board that restarted, or one that dropped a command without an echo (a supervisor refuses a seq that isn't
    // one past its mechanism's), counts from what it publishes, never from what we sent. Only with no fresh echo
    // frame (a stop, which may go unanswered) does the last seq we sent on that frame stand in.
    nextSeq(echo) {
      let pub = null;
      const e = echo && this.frames.get(echo.id);
      if (e && (now() - e.t) / 1000 <= this.cfg.stale) {
        const f = this._decoded(e), v = f && f.get(echo.seq);
        if (f) pub = v && v.wt === 0 ? v.lo : 0;
      }
      const base = pub !== null ? pub : (this.seqs.get(echo ? echo.id : -1) || 0);
      return { seq: (base % SEQ_MAX) + 1, known: pub !== null };
    }

    stats() {
      const t = now();
      while (this._win.length && this._win[0] < t - 2000) this._win.shift();
      return { rate: this._win.length / 2, total: this.total, ids: this.frames.size, overflows: this.overflows,
        bus: this.bus && t - this.busAt < 5000 ? this.bus : null };
    }

    // Points that take one page's frames must be known before the frames come: register them on connect.
    prime(texts) { (texts || []).forEach((t) => { try { const q = query(t); if (q.when) this.whens.set(q.text, q); } catch (e) { /* listed by lintDefs */ } }); }

    read(q) {
      if (q.when && !this.whens.has(q.text)) this.whens.set(q.text, q);
      if (!this.live) throw new Error(this.state === 'lost' ? 'The adapter left USB' : 'Not connected: Connect on the target’s card');
      const e = this.frames.get(q.id);
      if (q.kind === 'count') return e ? e.n : 0;
      if (!e) throw new Error('No frames with id ' + idText(q) + ' yet');
      const age = (now() - e.t) / 1000;
      if (q.kind === 'age') return age;
      if (age > this.cfg.stale) throw new Error('No frames with id ' + idText(q) + ' for ' + age.toFixed(1) + ' s');
      if (q.kind === 'byte') { if (q.byte >= e.data.length) throw new Error('The frame has ' + e.data.length + ' bytes'); return number(e.data[q.byte], Object.assign({ as: 'uint' }, q), 'byte ' + q.byte); }
      if (q.when) {
        const h = this.held.get(q.text), cond = q.when.path.join('.') + ' = ' + q.when.v;
        if (!h) throw new Error('No frame with id ' + idText(q) + ' where ' + cond + ' yet');
        const hage = (now() - h.t) / 1000;
        if (hage > this.cfg.stale) throw new Error('No frame with id ' + idText(q) + ' where ' + cond + ' for ' + hage.toFixed(1) + ' s');
        if (h.err) throw new Error(h.err);
        return h.v;
      }
      if (!this._decoded(e)) throw new Error(e.err);
      return pbValue(e.fields, q);
    }

    /* Send a command. Resolves with the result (its name and seq when the command has an echo, else 'SENT')
       and rejects with why it wasn't sent, or with the result and cause the board answered. */
    async send(wire, label) {
      const parts = compileCommands(wire);
      const stop = parts.every((c) => c.stop), confirm = parts.some((c) => c.confirm);
      const ready = () => {
        if (!this.live) throw new Error(this.state === 'lost' ? 'The adapter left USB' : 'Not connected: Connect on the target’s card');
        if (!this.canSend) throw new Error('This target only listens: add send=on to its interface line');
        if (!stop && !this.armed) throw new Error('Sending isn’t armed: Arm it on the target’s card');
      };
      ready();
      if (confirm && !stop) {
        let seq = this.nextSeq(parts[0].echo).seq;
        const frames = parts.map((c) => frameText({ id: c.id, ext: c.ext, payload: encodeFields(c, seq++) })).join(' then ');
        let yes = false;
        try { yes = await confirmHook({ target: this.name, label: label || wire, wire, frame: frames }); } catch (e) { yes = false; }
        if (yes !== true) throw new Error('Not sent: the operator said no');
        ready(); // things may have changed while the question was open
      }
      const out = [];
      for (let k = 0; k < parts.length; k++) {
        try { out.push(await this._sendOne(parts[k], stop)); }
        catch (e) { throw parts.length > 1 ? new Error('Frame ' + (k + 1) + ' of ' + parts.length + ': ' + e.message + (out.length ? ' (after ' + out.join(', ') + ')' : '')) : e; }
      }
      return out.join(', then ');
    }

    async _sendOne(c, stop) {
      const ns = this.nextSeq(c.echo);
      if (c.echo && !ns.known && !stop) throw new Error('No frame with id 0x' + c.echo.id.toString(16).toUpperCase() + ' to take the board’s seq from yet');
      const payload = encodeFields(c, ns.seq);
      if (c.fields.some((x) => x.v === '#seq')) { this.seq = ns.seq; this.seqs.set(c.echo ? c.echo.id : -1, ns.seq); }
      const text = frameText({ id: c.id, ext: c.ext, payload });
      let waiter = null, echoed = null;
      if (c.echo) {
        echoed = new Promise((resolve, reject) => {
          waiter = { echo: c.echo, seq: ns.seq, resolve, reject };
          waiter.timer = setTimeout(() => { this._unwait(waiter); reject(new Error('Sent ' + text + ', but no frame 0x' + c.echo.id.toString(16).toUpperCase() + ' echoed seq ' + ns.seq + ' within 1 s')); }, ECHO_MS);
          this.waiters.push(waiter);
        });
        echoed.catch(() => {}); // read below; a failed transmit leaves it unread
      }
      const done = (ok, result) => { this.lastSend = { text, at: Date.now(), ok, result }; onChange(this, 'send'); };
      if (!this.live) throw new Error('Not connected');
      try { await this.ch.send(c.id, c.ext, payload); }
      catch (e) { if (waiter) this._unwait(waiter); done(false, e.message); throw e; }
      this.sent++;
      if (!c.echo) { done(true, 'SENT'); return 'SENT'; }
      let fields;
      try { fields = await echoed; } catch (e) { done(false, e.message); throw e; }
      const rv = fields.get(c.echo.result), r = rv && rv.wt === 0 ? rv.lo : 0;
      const name = nameAt(c.echo.names, r);
      if (name === c.echo.ok) { done(true, name + ' · seq ' + ns.seq); return name + ' · seq ' + ns.seq; }
      const cv = c.echo.cause ? fields.get(c.echo.cause) : null, cause = cv && cv.wt === 0 ? cv.lo : 0;
      const why = name + (cause ? ' (cause: ' + nameAt(c.echo.causes, cause) + ')' : '') + ' · seq ' + ns.seq;
      done(false, why);
      throw new Error(why);
    }
  }

  // An adapter this site may already use, matched by serial; else the browser's chooser (needs a click).
  async function pickDevice(cfg) {
    if (!navigator.usb) throw new Error('This browser has no WebUSB: use Chrome or Edge, over https or localhost');
    const mine = (d) => G.isGsUsb(d) && (!cfg.serial || d.serialNumber === cfg.serial);
    const known = (await navigator.usb.getDevices()).filter(mine);
    if (known.length === 1) return known[0];
    const d = await navigator.usb.requestDevice({ filters: G.filters });
    if (!mine(d)) throw new Error('That adapter’s serial is ' + d.serialNumber + '; the interface line names ' + cfg.serial);
    return d;
  }

  if (typeof navigator !== 'undefined' && navigator.usb) {
    navigator.usb.addEventListener('disconnect', (e) => {
      ports.filter((p) => sameDevice(p.device, e.device)).forEach(closePort);
      Object.values(links).forEach((l) => { if (sameDevice(l.device, e.device) && l.state !== 'off') l._lost('The adapter left USB'); });
    });
  }

  const link = (name) => links[name] || (links[name] = new Link(name));

  /* Check every CAN target's interface, points and commands. [{ target, msg }] */
  function lintDefs(targets) {
    const out = [];
    Object.values(targets).forEach((t) => {
      if (!isCanIface(t.iface)) return;
      try { parseIface(t.iface); } catch (e) { out.push({ target: t.name, msg: e.message }); }
      t.order.forEach((k) => { try { compileQuery(t.telemetry[k].query); } catch (e) { out.push({ target: t.name, msg: k + ': ' + e.message }); } });
      Object.values(t.commands || {}).forEach((c) => { try { compileCommands(c.wire); } catch (e) { out.push({ target: t.name, msg: c.name + ': ' + e.message }); } });
    });
    return out;
  }

  const qcache = new Map();
  function query(text) { let q = qcache.get(text); if (!q) { q = compileQuery(text); qcache.set(text, q); } return q; }

  root.PlumbCan = {
    parseIface, isCanIface, compileQuery, query, compileCommand, compileCommands, encodeCommand, pbFields, pbPadded, pbValue, pbMatches, lintDefs, link, links, ports, hex,
    onChange(fn) { onChange = fn; }, onConfirm(fn) { confirmHook = fn; }, Link, DecodeError
  };
})(typeof window !== 'undefined' ? window : globalThis);
