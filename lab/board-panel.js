/* Plumb lab: a power board's panel. The board is drawn to scale from a board picture (plumb.board/1, millimeters,
   origin at the top-left corner, y down); above each load's output connector sit its live voltage and current and
   an On/Off button. Without a connection everything is simulated: commands echo after a short delay, as a CAN round
   trip would. With the board file's `can` section, Connect reads and switches the real board over a gs_usb adapter
   (WebUSB, Plumb's assets/gsusb.js and canlink.js).

   plumb.board/1:
     { format, name, size: { w, h }, corner, holes: [{ x, y, d, pad }],
       parts: [{ ref, label, kind: 'connector'|'ic', x, y, w, h }],
       loads: [{ n, label, cx, connector: { x, y, w, h } }], loadPitch,
       buses: [{ id, label, near }],    near names the label of the part a bus reading sits beside.
       can?: CAN }                      how to reach the real board (below); without it the panel only simulates.

   CAN (everything in Plumb's CAN language, docs/can-targets.md; {i} is the load's index from 0, {i+K} that plus K):
     { interface: 'usb gsusb /0 1000000/2000000 stale=2.5s send=on',
       load: { v, i, on, fault, warn? },          queries per load: volts, amps, on (1), tripped (1), a warning (1)
       loadCmd: { on, off, clear },               command wires per load ("can 0x… pb 1=#seq …")
       bus: { <bus id>: query },
       status: [{ label, q }],                    shown in the header while connected
       stop: wire,                                All off: a stop command, sent even unarmed
       prepare?: { label, steps: [{ label, onlyIf?: { q, is: [values] }, send, waitFor?: { q, is: [values], ms } }] } }
   Sending is Plumb's fence: send=on on the interface, Connect, then Arm switching (off again at every Disconnect).

   The demo board is made up (an Acme Climate power board). A real board's picture is made from its PCB file by a
   private script and opened from disk: never stored in this repo. */
(function () {
  'use strict';

  var M = 4;              // margin around the board in the drawing, mm
  var TICK = 100;         // ms between simulated readings
  var HIST = 150;         // readings kept per load for its sparkline (15 s)
  var STORE = 'plumb.lab.boardPanel.board';

  // ── The made-up demo board ──
  function demoBoard() {
    var w = 140, h = 100, pitch = 15.5, x0 = 15.75, loads = [];
    for (var i = 0; i < 8; i++) {
      var cx = x0 + i * pitch;
      loads.push({ n: i + 1, label: String(i + 1), cx: cx, connector: { x: cx - 5.5, y: 81, w: 11, h: 16 } });
    }
    return {
      format: 'plumb.board/1', name: 'Demo power board (Acme Climate)', size: { w: w, h: h }, corner: 1.5,
      holes: [{ x: 3.5, y: 3.5, d: 3.2, pad: 6 }, { x: w - 3.5, y: 3.5, d: 3.2, pad: 6 }, { x: 3.5, y: h - 3.5, d: 3.2, pad: 6 },
        { x: w - 3.5, y: h - 3.5, d: 3.2, pad: 6 }],
      parts: [
        { ref: 'J1', label: '48V IN', kind: 'connector', x: 121, y: 8, w: 15, h: 14 },
        { ref: 'J2', label: '24V IN', kind: 'connector', x: 121, y: 28, w: 15, h: 12 },
        { ref: 'J3', label: '24V AUX', kind: 'connector', x: 121, y: 46, w: 15, h: 9 },
        { ref: 'J4', label: 'CAN', kind: 'connector', x: 3, y: 14, w: 11, h: 16 },
        { ref: 'J5', label: 'USB', kind: 'connector', x: 3, y: 40, w: 6, h: 16 },
        { ref: 'U1', label: 'MCU', kind: 'ic', x: 62, y: 6, w: 9, h: 9 }
      ],
      loads: loads, loadPitch: pitch,
      buses: [{ id: 'bus48', label: '48V', near: '48V IN' }, { id: 'bus24', label: '24V', near: '24V IN' },
        { id: 'aux', label: '24V AUX', near: '24V AUX' }]
    };
  }

  function validBoard(b) {
    if (!b || b.format !== 'plumb.board/1') return 'Not a board picture (format plumb.board/1).';
    if (!b.size || !(b.size.w > 0) || !(b.size.h > 0)) return 'The board has no size.';
    if (!Array.isArray(b.loads) || !b.loads.length) return 'The board lists no loads.';
    for (var i = 0; i < b.loads.length; i++) {
      var l = b.loads[i];
      if (!l.connector || typeof l.cx !== 'number') return 'Load ' + (l.n || i + 1) + ' has no connector.';
    }
    return '';
  }

  // ── State ──
  var S = { board: null, custom: false, loads: [], buses: {}, timer: 0, link: null, busy: '' };
  var $ = function (s) { return document.querySelector(s); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function loadState(l, i) {
    return { n: l.n, label: l.label || String(l.n), on: false, pending: false, fault: false, warn: false, v: 0, i: 0,
      draw: 0.4 + ((i * 7919) % 23) / 10,   // each load's made-up draw when on, A
      hist: [] };
  }

  function useBoard(b, custom) {
    if (S.link && S.link.state !== 'off') S.link.disconnect();
    S.board = b; S.custom = custom;
    S.loads = b.loads.slice().sort(function (a, z) { return a.n - z.n; }).map(loadState);
    S.buses = {};
    (b.buses || []).forEach(function (bus) { S.buses[bus.id] = { label: bus.label, v: 0, near: bus.near }; });
    $('#pp-title').textContent = b.name || 'Board panel';
    document.title = 'Plumb lab · ' + (b.name || 'Board panel');
    $('#pp-demo-btn').hidden = !custom;
    $('#pp-note').textContent = custom ? 'Board picture opened from your disk; it stays in this browser only.' : 'The demo board is made up. Open a board picture to see your own.';
    drawBoard(); drawOverlay(); drawStatus(); drawCanButtons();
  }

  // ── The drawing ──
  function drawBoard() {
    var b = S.board, W = b.size.w, H = b.size.h, svg = $('#pp-board');
    svg.setAttribute('viewBox', [-M, -M, W + 2 * M, H + 2 * M].join(' '));
    var h = '<rect class="pp-edge" x="0" y="0" width="' + W + '" height="' + H + '" rx="' + (b.corner || 0) + '"/>';
    (b.holes || []).forEach(function (o) {
      h += '<circle class="pp-holepad" cx="' + o.x + '" cy="' + o.y + '" r="' + ((o.pad || o.d) / 2) + '"/>' +
        '<circle class="pp-hole" cx="' + o.x + '" cy="' + o.y + '" r="' + (o.d / 2) + '"/>';
    });
    var busNear = (b.buses || []).map(function (x) { return x.near; });
    (b.parts || []).forEach(function (p) {
      var hasBus = busNear.indexOf(p.label) >= 0 && (b.parts || []).filter(function (q) { return q.label === p.label; })[0] === p && !collides(p);
      h += '<g class="pp-part ' + (p.kind === 'ic' ? 'ic' : '') + (hasBus ? ' bused' : '') + '"><rect x="' + p.x + '" y="' + p.y + '" width="' + p.w + '" height="' + p.h + '" rx="0.6"/>' +
        '<text x="' + (p.x + p.w / 2) + '" y="' + (p.y + p.h / 2 + 0.9) + '" text-anchor="middle">' + esc(p.label) + '</text></g>';
    });
    S.loads.forEach(function (st) {
      var c = loadOf(st.n).connector;
      h += '<rect class="pp-conn" data-conn="' + st.n + '" x="' + c.x + '" y="' + c.y + '" width="' + c.w + '" height="' + c.h + '" rx="0.8"/>' +
        '<text class="pp-silk" x="' + (c.x + c.w / 2) + '" y="' + (c.y + c.h - 2.6) + '">' + esc(st.label) + '</text>';
    });
    svg.innerHTML = h;
  }

  function loadOf(n) { return S.board.loads.filter(function (l) { return l.n === n; })[0]; }
  // Board millimeters to percent of the drawing, which the overlay shares.
  function px(x) { return ((x + M) / (S.board.size.w + 2 * M) * 100) + '%'; }
  function py(y) { return ((y + M) / (S.board.size.h + 2 * M) * 100) + '%'; }

  function drawOverlay() {
    var b = S.board, pitch = b.loadPitch || 15, h = '';
    var tw = (pitch * 0.9) / (b.size.w + 2 * M) * 100;
    S.loads.forEach(function (st) {
      var l = loadOf(st.n);
      h += '<div class="pp-load" data-load="' + st.n + '" style="left:' + px(l.cx) + ';top:' + py(l.connector.y - 1.2) + ';width:' + tw + '%">' +
        '<div class="pp-tele"><div class="pp-v" data-v></div><div class="pp-i" data-i></div>' +
        '<svg class="pp-spark" viewBox="0 0 ' + HIST + ' 14" preserveAspectRatio="none"><path data-spark d=""/></svg></div>' +
        '<button class="pp-btn" data-act="toggle" data-n="' + st.n + '"></button></div>';
    });
    Object.keys(S.buses).forEach(function (id) {
      var bus = S.buses[id], p = (b.parts || []).filter(function (q) { return q.label === bus.near; })[0];
      bus.inBar = !p || collides(p);
      if (bus.inBar) return;
      // On the connector itself, so it never covers a load's readings.
      h += '<div class="pp-bus" data-bus="' + id + '" style="left:' + px(p.x + p.w / 2) + ';top:' + py(p.y + p.h / 2) + '"><small>' + esc(bus.label) + '</small><span data-bv></span></div>';
    });
    $('#pp-overlay').innerHTML = h;
    S.loads.forEach(paintLoad);
    paintBuses();
  }

  // A bus reading on its connector would cover a load's readings when that connector sits over a load column.
  function collides(p) {
    var pitch = S.board.loadPitch || 15;
    return S.board.loads.some(function (l) {
      var top = l.connector.y - pitch * 1.1;
      return p.x < l.cx + pitch * 0.5 && p.x + p.w > l.cx - pitch * 0.5 && p.y < l.connector.y && p.y + p.h > top;
    });
  }

  function fmt(v, d) { return (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d); }

  function paintLoad(st) {
    var el = document.querySelector('.pp-load[data-load="' + st.n + '"]');
    if (!el) return;
    el.classList.toggle('on', st.on && !st.fault);
    el.classList.toggle('off', !st.on && !st.fault);
    el.classList.toggle('fault', st.fault);
    el.classList.toggle('pending', st.pending);
    var num = function (v, u) { return v == null ? '—<span class="pp-unit">' + u + '</span>' : fmt(v, 2) + '<span class="pp-unit">' + u + '</span>'; };
    el.querySelector('[data-v]').innerHTML = st.fault ? '<span class="pp-flag" title="Tripped: latched off">✕ Trip</span>' : num(st.v, 'V') + (st.warn ? ' <span class="pp-warn" title="Fault input seen">▲</span>' : '');
    el.querySelector('[data-i]').innerHTML = num(st.i, 'A');
    var btn = el.querySelector('.pp-btn');
    btn.textContent = st.pending ? 'Wait…' : st.fault ? 'Clear' : st.on ? 'On' : 'Off';
    btn.setAttribute('aria-pressed', st.on ? 'true' : 'false');
    btn.title = st.fault ? 'Load ' + st.label + ' tripped. Clear the fault (it stays off)' : 'Load ' + st.label + ': turn ' + (st.on ? 'off' : 'on');
    var max = Math.max(1, st.draw * 1.3), pts = st.hist, d = '';
    for (var k = 0; k < pts.length; k++) d += (k ? 'L' : 'M') + (HIST - pts.length + k) + ' ' + (13 - Math.min(1, pts[k] / max) * 12).toFixed(2);
    el.querySelector('[data-spark]').setAttribute('d', d);
    var conn = document.querySelector('[data-conn="' + st.n + '"]');
    if (conn) {
      conn.classList.toggle('on', st.on && !st.fault);
      conn.classList.toggle('fault', st.fault);
    }
  }

  function paintBuses() {
    Object.keys(S.buses).forEach(function (id) {
      var e = document.querySelector('.pp-bus[data-bus="' + id + '"] [data-bv]');
      if (e) e.textContent = S.buses[id].v == null ? '— V' : fmt(S.buses[id].v, 2) + ' V';
    });
  }

  function drawStatus() {
    var on = S.loads.filter(function (l) { return l.on && !l.fault; }).length;
    var tripped = S.loads.filter(function (l) { return l.fault; }).length;
    var watts = S.loads.reduce(function (s, l) { return s + (l.v || 0) * (l.i || 0); }, 0);
    $('#pp-status').innerHTML = (live() ? liveStatus() :
      '<span class="pp-pill"><span class="pp-dot"></span><b>Simulated</b></span>' +
      '<span class="pp-pill">Mode <b>Maintenance</b> · switching allowed</span>') +
      '<span class="pp-pill"><b>' + on + '</b> of ' + S.loads.length + ' on' + (tripped ? ' · <b>✕ ' + tripped + '</b> tripped' : '') + '</span>' +
      '<span class="pp-pill"><b>' + fmt(watts, 1) + '</b> W out</span>' +
      Object.keys(S.buses).filter(function (id) { return S.buses[id].inBar; }).map(function (id) {
        return '<span class="pp-pill">' + esc(S.buses[id].label) + ' bus <b>' + (S.buses[id].v == null ? '—' : fmt(S.buses[id].v, 2)) + ' V</b></span>';
      }).join('');
  }

  // ── The simulator ──
  function busFor(st) { var b = S.buses.bus24 || S.buses[Object.keys(S.buses)[0]]; return b ? b.v : 24; }

  function tick() {
    if (live()) { liveTick(); return; }
    if (S.buses.bus48) S.buses.bus48.v = 48.2 + (Math.random() - 0.5) * 0.08;
    var load24 = S.loads.reduce(function (s, l) { return s + l.i; }, 0);
    if (S.buses.bus24) S.buses.bus24.v = 24.05 - load24 * 0.012 + (Math.random() - 0.5) * 0.04;
    Object.keys(S.buses).forEach(function (id) { if (id !== 'bus48' && id !== 'bus24') S.buses[id].v = 24.1 + (Math.random() - 0.5) * 0.04; });
    S.loads.forEach(function (st) {
      var live = st.on && !st.fault;
      var vTarget = live ? busFor(st) - st.i * 0.02 : 0, iTarget = live ? st.draw * (1 + (Math.random() - 0.5) * 0.06) : 0;
      st.v += (vTarget - st.v) * (live ? 0.6 : 0.25);      // the output caps discharge slowly when off
      st.i += (iTarget - st.i) * 0.5;
      if (st.v < 0.01) st.v = 0;
      if (st.i < 0.002) st.i = 0;
      st.hist.push(st.i);
      if (st.hist.length > HIST) st.hist.shift();
      paintLoad(st);
    });
    paintBuses(); drawStatus();
  }

  // A command, echoed after a CAN-like round trip.
  function command(st, what) {
    if (st.pending) return;
    st.pending = true; paintLoad(st);
    setTimeout(function () {
      st.pending = false;
      if (what === 'on') st.on = true;
      else if (what === 'off') st.on = false;
      else if (what === 'clear') { st.fault = false; st.on = false; }
      paintLoad(st); drawStatus();
    }, 120 + Math.random() * 140);
  }

  function toggle(n) {
    var st = S.loads.filter(function (l) { return l.n === n; })[0];
    if (!st) return;
    if (live()) { liveToggle(st); return; }
    command(st, st.fault ? 'clear' : st.on ? 'off' : 'on');
  }

  function allOff() { if (live()) { liveStop(); return; } S.loads.forEach(function (st) { if (st.on && !st.fault) command(st, 'off'); }); }

  function trip() {
    var live = S.loads.filter(function (l) { return l.on && !l.fault && !l.pending; });
    if (!live.length) { $('#pp-note').textContent = 'Turn a load on first: only a load that is on can trip.'; return; }
    var st = live[Math.floor(Math.random() * live.length)];
    st.fault = true; st.on = false; paintLoad(st); drawStatus();
  }


  // ── The real board, over CAN ──
  var C = window.PlumbCan;
  function live() { return !!(S.link && S.link.state !== 'off' && S.board.can); }
  // A query or command from the board file, with the load's index put in.
  function fill(text, i) {
    return String(text).replace(/\{i(?:\+(\d+))?\}/g, function (m, k) { return String(i + (k ? +k : 0)); });
  }
  function rd(text, i) {
    if (!text) return null;
    try { var v = S.link.read(C.query(fill(text, i))); return typeof v === 'number' && isFinite(v) ? v : v; }
    catch (e) { return null; }
  }
  function note(t, bad) { var e = $('#pp-note'); e.textContent = (bad ? '✕ ' : '') + t; e.classList.toggle('pp-bad', !!bad); }

  function liveTick() {
    var c = S.board.can, L = c.load || {};
    S.loads.forEach(function (st) {
      var i = st.n - 1;
      st.v = rd(L.v, i); st.i = rd(L.i, i);
      st.on = rd(L.on, i) === 1; st.fault = rd(L.fault, i) === 1; st.warn = !st.fault && rd(L.warn, i) === 1;
      st.hist.push(st.i || 0);
      if (st.hist.length > HIST) st.hist.shift();
      if (st.draw < (st.i || 0)) st.draw = st.i;
      paintLoad(st);
    });
    Object.keys(S.buses).forEach(function (id) { S.buses[id].v = c.bus && c.bus[id] ? rd(c.bus[id], 0) : null; });
    paintBuses(); drawStatus();
  }

  function liveStatus() {
    var L = S.link, st = L.stats(), h;
    if (L.state === 'connecting') h = '<span class="pp-pill"><b>Connecting…</b></span>';
    else if (L.state === 'lost') h = '<span class="pp-pill pp-bad">✕ <b>' + esc(L.err || 'Lost the adapter') + '</b></span>';
    else h = '<span class="pp-pill"><span class="pp-dot"></span><b>Live</b> · ' + st.rate.toFixed(0) + ' frames/s' + (st.bus ? ' · ▲ ' + esc(st.bus) : '') + '</span>';
    (S.board.can.status || []).forEach(function (x) {
      var v = rd(x.q, 0);
      h += '<span class="pp-pill">' + esc(x.label) + ' <b>' + (v == null ? '—' : esc(v)) + '</b></span>';
    });
    h += '<span class="pp-pill' + (L.armed ? ' pp-armed' : '') + '">Switching <b>' + (L.armed ? 'armed' : 'not armed') + '</b></span>';
    return h;
  }

  function drawCanButtons() {
    var has = !!(S.board && S.board.can), on = live(), L = S.link;
    $('.pp-sub').textContent = on ? 'Plumb lab · live from the board' : 'Plumb lab · simulated values';
    $('#pp-connect').hidden = !has;
    $('#pp-connect').textContent = on ? 'Disconnect' : 'Connect';
    $('#pp-arm').hidden = !(on && L.live);
    $('#pp-arm').textContent = L && L.armed ? 'Disarm' : 'Arm switching';
    var prep = has && S.board.can.prepare;
    $('#pp-prepare').hidden = !(on && L.live && prep);
    if (prep) $('#pp-prepare').textContent = S.busy === 'prepare' ? 'Working…' : prep.label;
    $('#pp-trip-btn').hidden = on;
  }

  async function connect() {
    if (live()) { await S.link.disconnect(); drawCanButtons(); drawStatus(); note('Disconnected: back to simulated values.'); return; }
    var words = String(S.board.can.interface || '').trim().split(/\s+/), cfg;
    try { cfg = C.parseIface({ type: words[0], parts: words.slice(1) }); } catch (e) { note(e.message, true); return; }
    if (!cfg) { note('The board file\'s can.interface isn\'t a gs_usb line.', true); return; }
    S.link = C.link('board');
    var texts = [];
    S.loads.forEach(function (st) { ['v', 'i'].forEach(function (k) { if (S.board.can.load[k]) texts.push(fill(S.board.can.load[k], st.n - 1)); }); });
    Object.keys(S.board.can.bus || {}).forEach(function (id) { texts.push(S.board.can.bus[id]); });
    S.link.prime(texts);
    note('Connecting…');
    await S.link.connect(cfg, S.device || undefined);
    S.loads.forEach(function (st) { st.hist = []; st.draw = 1; });
    if (S.link.live) note('Connected. Readings are the board\'s own. Arm switching to turn loads on and off.');
    else if (S.link.err) note(S.link.err, true);
    else note('No adapter picked.');
    drawCanButtons(); drawStatus();
  }

  function arm() {
    try { S.link.arm(!S.link.armed); } catch (e) { note(e.message, true); }
    drawCanButtons(); drawStatus();
  }

  function explain(e, what) {
    var m = e && e.message || String(e);
    if (/no frame .* echoed seq/i.test(m)) m = what + ': the board didn\'t take it. Is it ready for switching (' + ((S.board.can.prepare || {}).label || 'its mode') + ')?';
    return m;
  }

  async function liveToggle(st) {
    if (st.pending) return;
    var c = S.board.can.loadCmd || {}, what = st.fault ? 'clear' : st.on ? 'off' : 'on';
    if (!c[what]) { note('The board file has no can.loadCmd.' + what + '.', true); return; }
    st.pending = true; paintLoad(st);
    var label = { on: 'Turn load ' + st.label + ' on', off: 'Turn load ' + st.label + ' off', clear: 'Clear load ' + st.label + '\'s fault' }[what];
    try { var r = await S.link.send(fill(c[what], st.n - 1), label); note(label + ': ' + r + '.'); }
    catch (e) { note(explain(e, label), true); }
    st.pending = false; paintLoad(st); drawStatus();
  }

  async function liveStop() {
    if (!S.board.can.stop) { note('The board file has no can.stop.', true); return; }
    try { var r = await S.link.send(S.board.can.stop, 'All off'); note('All off: ' + r + '.'); }
    catch (e) { note(explain(e, 'All off'), true); }
  }

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function isIn(cond) { if (!cond) return true; var v = rd(cond.q, 0); return cond.is.some(function (x) { return String(x) === String(v); }); }

  async function prepare() {
    var p = S.board.can.prepare;
    if (!p || S.busy) return;
    S.busy = 'prepare'; drawCanButtons();
    try {
      for (var k = 0; k < p.steps.length; k++) {
        var step = p.steps[k];
        if (step.onlyIf && !isIn(step.onlyIf)) continue;
        if (step.waitFor && isIn(step.waitFor)) continue;
        note(step.label + '…');
        await S.link.send(step.send, step.label);
        if (step.waitFor) {
          var t0 = Date.now();
          while (!isIn(step.waitFor)) {
            if (Date.now() - t0 > (step.waitFor.ms || 2000)) throw new Error(step.label + ': sent and obeyed, but the board didn\'t reach ' + step.waitFor.is.join(' or ') + ' in ' + ((step.waitFor.ms || 2000) / 1000) + ' s');
            await wait(50);
          }
        }
      }
      note(p.label + ': done.');
    } catch (e) { note(explain(e, p.label), true); }
    S.busy = ''; drawCanButtons(); drawStatus();
  }

  if (C) C.onChange(function () { drawCanButtons(); drawStatus(); });

  // ── Board files ──
  function openFile(file) {
    var r = new FileReader();
    r.onload = function () {
      var b = null;
      try { b = JSON.parse(r.result); } catch (e) { $('#pp-note').textContent = 'That file isn\'t JSON.'; return; }
      var why = validBoard(b);
      if (why) { $('#pp-note').textContent = why; return; }
      try { localStorage.setItem(STORE, JSON.stringify(b)); } catch (e) { /* storage off: it just isn't remembered */ }
      useBoard(b, true);
    };
    r.readAsText(file);
  }

  // ── Theme ──
  function setTheme(t, keep) {
    document.documentElement.setAttribute('data-theme', t);
    if (keep) { try { var s = JSON.parse(localStorage.getItem('signoff.v1.settings') || '{}') || {}; s.theme = t; localStorage.setItem('signoff.v1.settings', JSON.stringify(s)); } catch (e) { /* storage off */ } }
  }

  // ── Wiring ──
  document.addEventListener('click', function (ev) {
    var a = ev.target.closest('[data-act]');
    if (!a) return;
    var act = a.getAttribute('data-act');
    if (act === 'toggle') toggle(+a.getAttribute('data-n'));
    else if (act === 'all-off') allOff();
    else if (act === 'trip') trip();
    else if (act === 'connect') connect();
    else if (act === 'arm') arm();
    else if (act === 'prepare') prepare();
    else if (act === 'open') $('#pp-file').click();
    else if (act === 'demo-board') { try { localStorage.removeItem(STORE); } catch (e) { /* storage off */ } useBoard(demoBoard(), false); }
    else if (act === 'theme') setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
  });
  $('#pp-file').addEventListener('change', function (ev) { if (ev.target.files[0]) openFile(ev.target.files[0]); ev.target.value = ''; });
  var stage = $('#pp-stage');
  stage.addEventListener('dragover', function (ev) { ev.preventDefault(); });
  stage.addEventListener('drop', function (ev) { ev.preventDefault(); var f = ev.dataTransfer.files[0]; if (f) openFile(f); });

  var theme = null;
  try { theme = (JSON.parse(localStorage.getItem('signoff.v1.settings') || '{}') || {}).theme; } catch (e) { /* storage off */ }
  setTheme(theme === 'dark' || theme === 'light' ? theme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));

  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { saved = null; }
  if (saved && !validBoard(saved)) useBoard(saved, true); else useBoard(demoBoard(), false);
  S.timer = setInterval(tick, TICK);
  tick();

  // S.device: a USBDevice to use instead of the browser's chooser (a simulated adapter, in a test).
  window.BoardPanel = { S: S, useBoard: useBoard, demoBoard: demoBoard, validBoard: validBoard, toggle: toggle, trip: trip, connect: connect, prepare: prepare, fill: fill };
})();
