/* The Panel tab: a bench's board drawn to scale (assets/boardpic.js), with each load's live readings and an On/Off
   button above its connector, bus readings on their input connectors, and status in the head. The panel is a few lines
   of text kept with the bench (bench.panel), apart from the targets and tests, so the bridge never reads it. Readings
   and commands are ordinary points and command steps of the bench's targets, read and sent the way every other tab
   does (liveRead, sendCommand), so a CAN target keeps its fence: Connect, Arm sending, and a stop that sends unarmed.

   The panel text, one item per line (# starts a comment; {n} is the load's number, {n-1} and {n+7} work too):
     hide J5 P7                         leave connectors out of the drawing
     move P6 below J4 [gap 3 mm]        put a connector under another (centered on it)
     label J4 48V IN                    a connector's name in the drawing (else its ref)
     load 1..8 at J8.{n}                loads and their connectors; the lines indented under it:
       volts PSU.vload{n}                 points to show
       amps PSU.imon{n}
       is on MAIN.load{n}_on              1, on, true, or closed reads as on
       tripped MAIN.latched{n}            latched off: the button becomes Clear
       warning MAIN.nfault{n}             a ▲ by the voltage
       turn on MAIN.load_on {n-1}         command steps, as in a test
       turn off MAIN.load_off {n-1}
       clear MAIN.clear_fault {n-1}
       at boot MAIN.boot{n}               an At boot box: on when this reads on (a saved setting)
       boot on MAIN.set_boot {n} 1        what ticking it sends; boot off what unticking sends
       boot off MAIN.set_boot {n} 0
       cycle MAIN.cycle {n}               a Cycle button: the board switches the load off, waits, and on again
     bus 48V at J4 MAIN.bus48           a reading on an input connector
     status Mode MAIN.mode              a reading in the head
     all off MAIN.stop                  All off's step (else every load's turn off)
     prepare Enter Maintenance          a button running the steps under it, each as a command step with guards:
       MAIN.maintenance until MAIN.mode == MAINTENANCE within 2 s
       MAIN.clear if MAIN.state == ABORTED until MAIN.state == STOPPED within 3 s
     nodes NODE_A NODE_B NODE_C         several boards of one design (say on one CAN network): a picker in the head,
                                        and {t} in any line is the picked target (volts {t}.vload{n})
*/
(function () {
  'use strict';

  const M = 4;          // margin around the board in the drawing, mm
  const HIST = 150;     // readings kept per load for its sparkline
  const TICK = 200;     // ms between readings while the tab shows

  // ── The language ──
  const LOAD_KEYS = { volts: 'volts', amps: 'amps', 'is on': 'on', tripped: 'fault', warning: 'warn', 'at boot': 'boot' };
  const LOAD_CMDS = { 'turn on': 'turnOn', 'turn off': 'turnOff', clear: 'clear', 'boot on': 'bootOn', 'boot off': 'bootOff', cycle: 'cycle' };
  const POINT = /^[A-Z][A-Z0-9_]*\.[A-Za-z_][\w{}+-]*$/;

  function fill(text, n) {
    return String(text).replace(/\{n([+-]\d+)?\}/g, (m, d) => String(n + (d ? +d : 0)));
  }
  function parseCond(s) {
    const m = /^(\S+)\s*(?:==|is)\s*(.+)$/.exec(s.trim());
    if (!m || !POINT.test(m[1])) return null;
    return { point: m[1], is: m[2].split('|').map((x) => x.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean) };
  }
  function parseGuarded(s) {
    let rest = s.trim(), until = null, onlyIf = null, ms = 3000;
    const u = /\s+until\s+(.+?)(?:\s+within\s+([\d.]+)\s*(ms|s))?$/.exec(rest);
    if (u) { until = parseCond(u[1]); if (u[2]) ms = +u[2] * (u[3] === 's' ? 1000 : 1); rest = rest.slice(0, u.index); if (!until) return null; }
    const i = /\s+if\s+(.+)$/.exec(rest);
    if (i) { onlyIf = parseCond(i[1]); rest = rest.slice(0, i.index); if (!onlyIf) return null; }
    if (!/^[A-Z][A-Z0-9_]*\.\w/.test(rest)) return null;
    return { send: rest.trim(), onlyIf, until, ms };
  }

  // node: the picked target of a `nodes` line (else its first); {t} in every line becomes it before anything is read.
  function parse(text, node) {
    const out = { hide: [], moves: [], labels: {}, loads: [], buses: [], status: [], allOff: null, prepare: null, errors: [], nodes: [], node: null };
    const nl = /^\s*nodes\s+(.+?)\s*(?:#.*)?$/m.exec(String(text || ''));
    if (nl) {
      out.nodes = nl[1].split(/[\s,]+/).filter(Boolean);
      const bad = out.nodes.filter((x) => !/^[A-Z][A-Z0-9_]*$/.test(x));
      if (bad.length) out.errors.push({ line: 0, msg: 'nodes lists targets (NAME in capitals): ' + bad.join(', ') });
      out.node = out.nodes.indexOf(node) >= 0 ? node : out.nodes[0];
    }
    if (/\{t\}/.test(String(text || ''))) {
      if (out.node) text = String(text).replace(/\{t\}/g, out.node);
      else out.errors.push({ line: 0, msg: '{t} stands for the picked node: add a nodes line naming the targets' });
    }
    let block = null;            // { kind: 'load', from, to, at, keys } or { kind: 'prepare' }
    const err = (n, msg) => out.errors.push({ line: n, msg });
    const finish = () => {
      if (block && block.kind === 'load') {
        for (let n = block.from; n <= block.to; n++) {
          const l = { n, at: fill(block.at, n) };
          Object.keys(block.keys).forEach((k) => { l[k] = fill(block.keys[k], n); });
          out.loads.push(l);
        }
      }
      block = null;
    };
    String(text || '').split('\n').forEach((raw, i) => {
      const n = i + 1, line = raw.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
      if (!line.trim()) return;
      const indented = /^\s/.test(line), t = line.trim();
      let m;
      if (indented) {
        if (!block) { err(n, 'An indented line belongs under a load or prepare line'); return; }
        if (block.kind === 'load') {
          const key = Object.keys(LOAD_KEYS).concat(Object.keys(LOAD_CMDS)).sort((a, b) => b.length - a.length).find((k) => t === k || t.startsWith(k + ' '));
          if (!key) { err(n, 'Can\'t read this load line (volts, amps, is on, tripped, warning, turn on, turn off, clear, at boot, boot on, boot off, or cycle)'); return; }
          const v = t.slice(key.length).trim();
          if (!v) { err(n, key + ' needs a point or a command'); return; }
          if (LOAD_KEYS[key] && !POINT.test(v)) { err(n, key + ' takes a point, TARGET.name'); return; }
          block.keys[LOAD_KEYS[key] || LOAD_CMDS[key]] = v;
        } else {
          const st = parseGuarded(t);
          if (!st) { err(n, 'Can\'t read this step: TARGET.command [args] [if POINT == V] [until POINT == V within N s]'); return; }
          out.prepare.steps.push(st);
        }
        return;
      }
      finish();
      if ((m = /^hide\s+(.+)$/.exec(t))) out.hide.push(...m[1].split(/[\s,]+/).filter(Boolean));
      else if ((m = /^move\s+(\S+)\s+below\s+(\S+)(?:\s+gap\s+([\d.]+)\s*mm)?$/.exec(t))) out.moves.push({ ref: m[1], below: m[2], gap: m[3] ? +m[3] : 3 });
      else if ((m = /^label\s+(\S+)\s+(.+)$/.exec(t))) out.labels[m[1]] = m[2];
      else if ((m = /^load\s+(\d+)(?:\s*\.\.\s*(\d+))?\s+at\s+(\S+)$/.exec(t))) {
        const from = +m[1], to = m[2] ? +m[2] : from;
        if (to < from || to - from > 63) { err(n, 'Loads run from a lower number to a higher one'); return; }
        block = { kind: 'load', from, to, at: m[3], keys: {} };
      } else if ((m = /^bus\s+(.+?)\s+at\s+(\S+)\s+(\S+)$/.exec(t))) {
        if (!POINT.test(m[3])) { err(n, 'A bus reads a point, TARGET.name'); return; }
        out.buses.push({ label: m[1], at: m[2], point: m[3] });
      } else if ((m = /^status\s+(.+?)\s+(\S+)$/.exec(t)) && POINT.test(m[2])) out.status.push({ label: m[1], point: m[2] });
      else if ((m = /^all off\s+(.+)$/.exec(t))) out.allOff = m[1];
      else if ((m = /^prepare\s+(.+)$/.exec(t))) { out.prepare = { label: m[1], steps: [] }; block = { kind: 'prepare' }; }
      else if (/^nodes\s+/.test(t)) { /* read above */ }
      else err(n, 'Can\'t read this line');
    });
    finish();
    const seen = {};
    out.loads.forEach((l) => { if (seen[l.n]) out.errors.push({ line: 0, msg: 'Load ' + l.n + ' is listed twice' }); seen[l.n] = 1; });
    return out;
  }

  // What the bench can't answer: points and commands its targets don't have, connectors the board doesn't have.
  // cmdCheck(line) -> '' or why not.
  function lint(spec, defs, pic, cmdCheck) {
    const out = [], T = (defs && defs.targets) || {};
    const pt = (ref, what) => {
      const [t, k] = ref.split('.');
      if (!T[t]) out.push(what + ': no target ' + t);
      else if (!T[t].telemetry[k]) out.push(what + ': ' + t + ' has no point ' + k);
    };
    const step = (line, what) => { const why = cmdCheck ? cmdCheck(line) : ''; if (why) out.push(what + ': ' + why); };
    const refs = new Set(((pic && pic.parts) || []).map((p) => p.ref));
    const conn = (ref, what) => { if (pic && !refs.has(ref)) out.push(what + ': the board has no connector ' + ref); };
    spec.loads.forEach((l) => {
      const w = 'Load ' + l.n;
      conn(l.at, w);
      ['volts', 'amps', 'on', 'fault', 'warn', 'boot'].forEach((k) => { if (l[k]) pt(l[k], w); });
      ['turnOn', 'turnOff', 'clear', 'bootOn', 'bootOff', 'cycle'].forEach((k) => { if (l[k]) step(l[k], w); });
      if ((l.boot || l.bootOn || l.bootOff) && !(l.boot && l.bootOn && l.bootOff)) out.push(w + ': an At boot box needs at boot, boot on, and boot off');
      if (!l.turnOn || !l.turnOff) out.push(w + ': needs turn on and turn off');
      if (!l.on) out.push(w + ': needs is on, the point that says it\'s on');
    });
    spec.buses.forEach((b) => { conn(b.at, 'Bus ' + b.label); pt(b.point, 'Bus ' + b.label); });
    spec.status.forEach((s) => pt(s.point, 'Status ' + s.label));
    spec.hide.forEach((r) => conn(r, 'hide'));
    spec.moves.forEach((mv) => { conn(mv.ref, 'move'); conn(mv.below, 'move'); });
    if (spec.allOff) step(spec.allOff, 'All off');
    if (spec.prepare) spec.prepare.steps.forEach((s) => {
      step(s.send, spec.prepare.label);
      if (s.onlyIf) pt(s.onlyIf.point, spec.prepare.label);
      if (s.until) pt(s.until.point, spec.prepare.label);
    });
    return out;
  }

  // ── The layout ──
  function layout(pic, spec) {
    const parts = pic.parts.filter((p) => !spec.hide.includes(p.ref)).map((p) => Object.assign({}, p, { label: spec.labels[p.ref] || p.ref }));
    const by = (ref) => parts.find((p) => p.ref === ref);
    spec.moves.forEach((mv) => {
      const p = by(mv.ref), q = by(mv.below);
      if (!p || !q) return;
      p.x = q.x + q.w / 2 - p.w / 2; p.y = q.y + q.h + mv.gap;
    });
    const loads = spec.loads.map((l) => Object.assign({}, l, { conn: by(l.at) })).filter((l) => l.conn);
    // Each load's column: as wide as the gap to its nearest neighbor in the same row allows.
    loads.forEach((l) => {
      const cx = l.conn.x + l.conn.w / 2;
      const near = loads.filter((o) => o !== l && Math.abs((o.conn.y + o.conn.h / 2) - (l.conn.y + l.conn.h / 2)) < Math.max(l.conn.h, 6))
        .map((o) => Math.abs(o.conn.x + o.conn.w / 2 - cx));
      const pitch = near.length ? Math.min(...near) : Math.max(l.conn.w, 16) / 0.9;
      l.cx = cx; l.width = Math.min(26, pitch * 0.9); l.top = l.conn.y - 1.2; l.height = l.width * 1.25;
    });
    const loadRefs = new Set(loads.map((l) => l.conn.ref));
    const collides = (p) => loads.some((l) => p.x < l.cx + l.width / 2 && p.x + p.w > l.cx - l.width / 2 && p.y < l.top && p.y + p.h > l.top - l.height);
    const buses = spec.buses.map((b) => { const p = by(b.at); return Object.assign({}, b, { part: p, inBar: !p || collides(p) }); });
    return { parts, loads, loadRefs, buses };
  }

  // ── Values ──
  const truthy = (v) => (typeof v === 'number' ? v !== 0 : typeof v === 'boolean' ? v : /^(1|on|true|yes|closed|high|set)$/i.test(String(v == null ? '' : v).trim()));
  function matches(v, is) {
    return is.some((x) => (typeof v === 'number' && isFinite(+x) ? Math.abs(v - +x) < 1e-9 : String(v).toUpperCase() === String(x).toUpperCase()));
  }
  function fmt(v, d) { return (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  // ── The tab ──
  // ctx: { root, read(ref) (throws when there's no reading), send(line) -> Promise, toast(msg), connRows() -> html,
  //        connBind(el), save(text), demo }
  function mount(ctx) {
    const P = { ctx, text: '', node: null, spec: null, pic: null, board: null, lay: null, st: {}, timer: 0, editing: false, preparing: false, busy: '', note: '', err: '' };
    const root = ctx.root;
    root.innerHTML =
      '<div class="pn-head"><div class="seg pn-nodes" id="pn-nodes" role="group" aria-label="Node" hidden></div><div class="pn-status" id="pn-status"></div><div class="pn-actions">' +
        '<span class="pn-conns" id="pn-conn"></span>' +
        '<button class="btn" data-pn="prepare" id="pn-prepare" hidden></button>' +
        '<button class="btn" data-pn="all-off" id="pn-alloff" title="Turn every load off. A stop command sends even when sending isn\'t armed">All off</button>' +
        '<button class="btn btn-plain" data-pn="edit" id="pn-edit" title="The panel\'s text: which connectors are loads, and the points and commands behind each button">Edit panel</button>' +
      '</div></div>' +
      '<div class="pn-stage" id="pn-stage"><svg class="pn-board" id="pn-board" aria-label="Board outline"></svg><div class="pn-overlay" id="pn-overlay"></div></div>' +
      '<div class="pn-empty" id="pn-empty" hidden></div>' +
      '<div class="pn-editor" id="pn-editor" hidden><textarea id="pn-text" spellcheck="false" aria-label="Panel text"></textarea><ul class="pn-lint" id="pn-lint"></ul></div>' +
      '<div class="pn-foot"><span class="tb-dim" id="pn-note"></span><span class="pn-grow"></span>' +
        '<button class="btn btn-plain" data-pn="redraw" id="pn-redraw" title="Read the board\'s fab package from Signoff EE again and keep the new drawing with the bench">Redraw the board</button></div>';
    const $ = (s) => root.querySelector(s);

    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pn]'); if (!b) return;
      const a = b.dataset.pn;
      if (a === 'toggle') toggle(+b.dataset.n);
      else if (a === 'cycle') cycle(+b.dataset.n);
      else if (a === 'all-off') allOff();
      else if (a === 'prepare') prepare();
      else if (a === 'edit') { P.editing = !P.editing; drawEditor(); }
      else if (a === 'redraw') loadBoard(true);
      else if (a === 'start') { setText(starter()); P.editing = true; drawEditor(); }
      else if (a === 'node') pickNode(b.dataset.node);
    });
    root.addEventListener('change', (e) => {
      const b = e.target.closest('[data-pn-boot]'); if (b) setBoot(+b.dataset.pnBoot, b.checked);
    });
    let saveT = 0;
    $('#pn-text').addEventListener('input', (e) => {
      P.text = e.target.value; reparse(); drawAll();
      clearTimeout(saveT); saveT = setTimeout(() => ctx.save(P.text), 400);
    });
    ctx.connBind($('#pn-conn'));
    let lastW = 0;
    if (window.ResizeObserver) new ResizeObserver(() => { const w = $('#pn-stage').clientWidth; if (w && w !== lastW && P.pic && P.lay) { lastW = w; place(); } }).observe($('#pn-stage'));

    function setText(t) { P.text = t; $('#pn-text').value = t; reparse(); drawAll(); ctx.save(t); }
    // The node picker: the choice is kept per list of nodes, so each network bench remembers its own.
    const NODE_KEY = 'plumb.v1.ui.panelNode';
    function savedNode(nodes) { try { return (JSON.parse(localStorage.getItem(NODE_KEY) || '{}'))[nodes.join(' ')] || null; } catch (e) { return null; } }
    function pickNode(x) {
      if (!P.spec || P.spec.nodes.indexOf(x) < 0 || x === P.spec.node) return;
      const busy = P.preparing || Object.values(P.st).some((st) => st.pending || st.bootPending);
      if (busy) { ctx.toast('Wait for ' + P.spec.node + '’s command to finish before switching'); return; }
      P.node = x;
      try { const m = JSON.parse(localStorage.getItem(NODE_KEY) || '{}'); m[P.spec.nodes.join(' ')] = x; localStorage.setItem(NODE_KEY, JSON.stringify(m)); } catch (e) { /* private mode */ }
      P.st = {}; reparse(); drawAll();
    }
    function reparse() {
      const ns = parse(P.text).nodes;
      if (ns.length && ns.indexOf(P.node) < 0) P.node = savedNode(ns);
      P.spec = parse(P.text, P.node);
      P.node = P.spec.node;
      P.lay = P.pic ? layout(P.pic, P.spec) : null;
      const keep = P.st; P.st = {};
      P.spec.loads.forEach((l) => { P.st[l.n] = keep[l.n] || { on: false, fault: false, warn: false, boot: null, bootPending: false, cycling: false, v: null, i: null, pending: false, hist: [] }; });
    }
    function starter() {
      const conns = P.pic ? P.pic.parts.map((p) => p.ref) : [];
      return '# The Panel tab. Each load gets live readings and an On/Off button over its connector.\n' +
        '# Points and commands are the bench\'s own (TARGET.name); {n} is the load\'s number.\n' +
        '# The board\'s connectors: ' + (conns.join(', ') || 'none read yet') + '\n' +
        'load 1 at ' + (conns[0] || 'J1') + '\n  is on TARGET.point\n  turn on TARGET.command on\n  turn off TARGET.command off\n';
    }

    async function loadBoard(fresh) {
      const b = P.board;
      P.err = '';
      if (!b) { P.pic = null; reparse(); drawAll(); return; }
      if (!fresh) { const had = PlumbBoard.peek(b, ctx.demo); if (had) { P.pic = had; reparse(); drawAll(); } }
      try {
        P.busy = P.pic ? '' : 'Reading ' + b.name + '’s fab package…'; drawAll();
        const pic = await PlumbBoard.get(b, { demo: ctx.demo, fresh, progress: (m) => { if (!P.pic) { P.busy = m; drawAll(); } } });
        if (P.board !== b) return;
        P.pic = pic; P.busy = ''; reparse(); drawAll();
        if (ctx.savePic) ctx.savePic(pic);   // kept with the bench, so the next open reads nothing
        if (fresh) ctx.toast('Board redrawn from ' + pic.source);
      } catch (e) {
        if (P.board !== b) return;
        P.busy = ''; if (!P.pic) P.err = e.message; else ctx.toast(e.message);
        drawAll();
      }
    }

    // ── Drawing ──
    function px(x) { return ((x + M) / (P.pic.size.w + 2 * M) * 100) + '%'; }
    function py(y) { return ((y + M) / (P.pic.size.h + 2 * M) * 100) + '%'; }
    function drawAll() {
      const spec = P.spec, empty = $('#pn-empty');
      const showBoard = !!(P.pic && P.lay);
      $('#pn-stage').hidden = !showBoard;
      let msg = '';
      if (!P.board) msg = '<b>This bench isn’t linked to a Signoff EE board.</b> Link one in Details to draw it here.';
      else if (P.busy) msg = esc(P.busy);
      else if (P.err) msg = '✕ ' + esc(P.err);
      else if (showBoard && !P.text.trim()) msg = '<b>No panel yet.</b> Say which connectors are loads and which points and commands drive them. <button class="btn btn-primary" data-pn="start">Start a panel</button>';
      empty.innerHTML = msg; empty.hidden = !msg;
      if (showBoard) { drawBoard(); drawOverlay(); }
      drawEditor(); drawHead();
      $('#pn-note').textContent = P.pic ? P.board.name + ' · ' + P.pic.source + (ctx.demo ? ' (made up)' : '') + ' · drawn once from its outline, netlist, and pick-and-place, and kept with the bench' : '';
      $('#pn-redraw').hidden = !P.board || ctx.demo;
    }
    function drawBoard() {
      const pic = P.pic, W = pic.size.w, H = pic.size.h, svg = $('#pn-board');
      svg.setAttribute('viewBox', [-M, -M, W + 2 * M, H + 2 * M].join(' '));
      let h = pic.outline ? '<path class="pn-edge" d="' + pic.outline + '"/>' : '<rect class="pn-edge" x="0" y="0" width="' + W + '" height="' + H + '"/>';
      pic.holes.forEach((o) => { h += '<circle class="pn-hole" cx="' + o.x + '" cy="' + o.y + '" r="' + (o.d / 2) + '"/>'; });
      const bused = new Set(P.lay.buses.filter((b) => !b.inBar && b.part).map((b) => b.part.ref));
      P.lay.parts.forEach((p) => {
        if (P.lay.loadRefs.has(p.ref)) return;
        const fs = Math.max(1.4, Math.min(2.6, p.h * 0.45, p.w / Math.max(3, p.label.length) * 1.6));
        h += '<g class="pn-part' + (bused.has(p.ref) ? ' bused' : '') + '"><title>' + esc(p.ref) + '</title><rect x="' + p.x + '" y="' + p.y + '" width="' + p.w + '" height="' + p.h + '" rx="0.5"/>' +
          '<text x="' + (p.x + p.w / 2) + '" y="' + (p.y + p.h / 2 + fs * 0.35) + '" style="font-size:' + fs + 'px">' + esc(p.label) + '</text></g>';
      });
      P.lay.loads.forEach((l) => {
        const c = l.conn, fs = Math.max(2, Math.min(6, c.h * 0.55, c.w * 0.6));
        h += '<g data-conn="' + l.n + '" class="pn-conn"><title>Load ' + l.n + ' · ' + esc(c.ref) + '</title><rect x="' + c.x + '" y="' + c.y + '" width="' + c.w + '" height="' + c.h + '" rx="0.8"/>' +
          '<text class="pn-silk" x="' + (c.x + c.w / 2) + '" y="' + (c.y + c.h / 2 + fs * 0.36) + '" style="font-size:' + fs + 'px">' + l.n + '</text></g>';
      });
      svg.innerHTML = h;
    }
    function drawOverlay() {
      const W = P.pic.size.w + 2 * M;
      let h = '';
      P.lay.loads.forEach((l) => {
        const tele = l.volts || l.amps;
        h += '<div class="pn-load" data-load="' + l.n + '" style="visibility:hidden;width:' + (l.width / W * 100) + '%">' +
          (tele ? '<div class="pn-tele">' + (l.volts ? '<div class="pn-v" data-v></div>' : '') + (l.amps ? '<div class="pn-i" data-i></div>' : '') +
            (l.amps ? '<svg class="pn-spark" viewBox="0 0 ' + HIST + ' 14" preserveAspectRatio="none"><path data-spark d=""/></svg>' : '') + '</div>' : '<div class="pn-tele pn-tele-flag" data-v></div>') +
          '<button class="pn-btn" data-pn="toggle" data-n="' + l.n + '"></button>' +
          (l.cycle ? '<button class="pn-cycle" data-pn="cycle" data-n="' + l.n + '">Cycle</button>' : '') +
          (l.boot ? '<label class="pn-boot" title="Load ' + l.n + ' turns on by itself at power-up (a saved setting; ticking it turns nothing on now)"><input type="checkbox" data-pn-boot="' + l.n + '"> At boot</label>' : '') +
          '</div>';
      });
      P.lay.buses.forEach((b, k) => {
        if (b.inBar) return;
        h += '<div class="pn-bus" style="left:' + px(b.part.x + b.part.w / 2) + ';top:' + py(b.part.y + b.part.h / 2) + '"><small>' + esc(b.label) + '</small><span data-bus="' + k + '"></span></div>';
      });
      $('#pn-overlay').innerHTML = h;
      P.lay.loads.forEach(paintLoad);
      place();
    }
    // Each load's controls go above its connector when that's clear, else below, left, or right: the first spot that
    // covers no other load's connector or controls (loads needn't sit in a row). Measured in the page, so it's redone
    // when the stage changes size.
    function place() {
      const stage = $('#pn-stage'), W = P.pic.size.w + 2 * M, H = P.pic.size.h + 2 * M;
      const k = stage.clientWidth / W;                       // pixels per millimeter
      if (!k) return;
      const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      const conns = P.lay.loads.map((l) => ({ n: l.n, x: l.conn.x, y: l.conn.y, w: l.conn.w, h: l.conn.h }));
      const placed = [];
      P.lay.loads.slice().sort((a, b) => a.conn.y - b.conn.y || a.conn.x - b.conn.x).forEach((l) => {
        const el = root.querySelector('.pn-load[data-load="' + l.n + '"]'); if (!el) return;
        const c = l.conn, w = l.width, h = el.offsetHeight / k, g = 1.2, cx = c.x + c.w / 2, cy = c.y + c.h / 2;
        const tries = [{ x: cx - w / 2, y: c.y - g - h }, { x: cx - w / 2, y: c.y + c.h + g }, { x: c.x - g - w, y: cy - h / 2 }, { x: c.x + c.w + g, y: cy - h / 2 }]
          .map((r) => Object.assign(r, { w, h }));
        const ok = (r) => r.x >= -M && r.x + r.w <= W - M && r.y >= -M - h * 0.5 && r.y + r.h <= H &&
          !conns.some((o) => o.n !== l.n && hit(r, o)) && !placed.some((o) => hit(r, o));
        const r = tries.find(ok) || tries[0];
        placed.push(r);
        el.style.left = px(r.x); el.style.top = py(r.y); el.style.visibility = '';
      });
    }
    function drawEditor() {
      $('#pn-editor').hidden = !P.editing;
      $('#pn-edit').textContent = P.editing ? 'Done' : 'Edit panel';
      if (!P.editing) return;
      const t = $('#pn-text'); if (t.value !== P.text) t.value = P.text;
      const issues = P.spec.errors.map((e) => (e.line ? 'Line ' + e.line + ': ' : '') + e.msg).concat(ctx.lint(P.spec, P.pic));
      $('#pn-lint').innerHTML = issues.length ? issues.map((x) => '<li>▲ ' + esc(x) + '</li>').join('') : '<li class="ok">✓ Every point, command, and connector is the bench’s</li>';
    }
    function drawHead() {
      const pr = P.spec && P.spec.prepare, ns = (P.spec && P.spec.nodes) || [];
      const nb = $('#pn-nodes'); nb.hidden = ns.length < 2;
      nb.innerHTML = ns.length < 2 ? '' : ns.map((x) => '<button class="pn-node' + (x === P.spec.node ? ' on' : '') + '" data-pn="node" data-node="' + esc(x) + '" aria-pressed="' + (x === P.spec.node) + '" title="Show ' + esc(x) + ' on the board">' + esc(x) + '</button>').join('');
      const b = $('#pn-prepare'); b.hidden = !pr; if (pr) { b.textContent = P.preparing ? pr.label + '…' : pr.label; b.disabled = P.preparing; }
      $('#pn-alloff').hidden = !(P.spec && P.spec.loads.length);
      $('#pn-conn').innerHTML = ctx.connRows(usedTargets());
    }
    function usedTargets() {
      const s = P.spec, set = new Set();
      if (!s) return [];
      const add = (x) => { if (x) set.add(String(x).split('.')[0]); };
      s.loads.forEach((l) => ['volts', 'amps', 'on', 'fault', 'warn', 'turnOn', 'turnOff', 'clear', 'boot', 'bootOn', 'bootOff', 'cycle'].forEach((k) => add(l[k])));
      s.buses.forEach((b) => add(b.point)); s.status.forEach((x) => add(x.point)); add(s.allOff);
      if (s.prepare) s.prepare.steps.forEach((x) => add(x.send));
      return [...set];
    }

    function paintLoad(l) {
      const st = P.st[l.n], el = root.querySelector('.pn-load[data-load="' + l.n + '"]');
      if (!st || !el) return;
      el.classList.toggle('on', st.on && !st.fault);
      el.classList.toggle('off', !st.on && !st.fault);
      el.classList.toggle('fault', st.fault);
      el.classList.toggle('pending', st.pending);
      // Volts to 2 places, amps to 3 (a load's draw is tens of milliamps).
      const num = (v, u, d) => (v == null ? '—<span class="pn-unit">' + u + '</span>' : fmt(v, d) + '<span class="pn-unit">' + u + '</span>');
      const warn = st.warn ? ' <span class="pn-warn" title="Fault input seen">▲</span>' : '';
      const vEl = el.querySelector('[data-v]'), iEl = el.querySelector('[data-i]');
      if (vEl) vEl.innerHTML = st.fault ? '<span class="pn-flag" title="Tripped: latched off">✕ Trip</span>' : l.volts ? num(st.v, 'V', 2) + warn : (st.on ? 'On' : 'Off') + warn;
      if (iEl) iEl.innerHTML = num(st.i, 'A', 3);
      const btn = el.querySelector('.pn-btn');
      btn.textContent = st.pending ? 'Wait…' : st.fault ? (l.clear ? 'Clear' : '✕') : st.on ? 'On' : 'Off';
      btn.setAttribute('aria-pressed', st.on ? 'true' : 'false');
      btn.title = st.fault ? (l.clear ? 'Load ' + l.n + ' tripped. Clear the fault (it stays off): ' + l.clear : 'Load ' + l.n + ' tripped, and the panel has no clear step') : 'Load ' + l.n + ': ' + (st.on ? l.turnOff : l.turnOn);
      const cy = el.querySelector('.pn-cycle');
      if (cy) {
        cy.textContent = st.cycling ? 'Cycling…' : 'Cycle';
        // Only an on load: the board's cycle ends by switching the load on, so on an off load it would be a slow On.
        cy.disabled = st.cycling || st.pending || st.fault || !st.on;
        cy.title = st.fault ? 'Load ' + l.n + ' tripped: clear it first' : !st.on ? 'Load ' + l.n + ' is off: Cycle is for a load that is on' : 'Load ' + l.n + ': switched off, held off, and on again by the board: ' + l.cycle;
      }
      const box = el.querySelector('[data-pn-boot]');
      if (box) {
        box.disabled = st.bootPending;
        box.indeterminate = st.boot == null && !st.bootPending;  // no reading yet
        if (!st.bootPending && st.boot != null) box.checked = st.boot;
      }
      const sp = el.querySelector('[data-spark]');
      if (sp) {
        const pts = st.hist.filter((x) => x != null), max = Math.max(0.05, ...pts) * 1.2;
        let d = '';
        st.hist.forEach((x, k) => { if (x != null) d += (d ? 'L' : 'M') + (HIST - st.hist.length + k) + ' ' + (13 - Math.min(1, x / max) * 12).toFixed(2); });
        sp.setAttribute('d', d);
      }
      const conn = root.querySelector('[data-conn="' + l.n + '"]');
      if (conn) { conn.classList.toggle('on', st.on && !st.fault); conn.classList.toggle('fault', st.fault); }
    }
    function rd(ref) { try { const v = ctx.read(ref); return v == null ? null : v; } catch (e) { return null; } }
    function tick() {
      if (!P.spec || root.closest('[hidden]')) return;
      P.spec.loads.forEach((l) => {
        const st = P.st[l.n]; if (!st) return;
        const on = rd(l.on), f = l.fault ? rd(l.fault) : null, w = l.warn ? rd(l.warn) : null;
        st.v = l.volts ? (typeof rd(l.volts) === 'number' ? rd(l.volts) : null) : null;
        st.i = l.amps ? (typeof rd(l.amps) === 'number' ? rd(l.amps) : null) : null;
        st.on = on != null && truthy(on); st.fault = f != null && truthy(f); st.warn = w != null && truthy(w);
        if (l.boot) { const b = rd(l.boot); st.boot = b == null ? null : truthy(b); }
        st.hist.push(st.i); if (st.hist.length > HIST) st.hist.shift();
      });
      if (P.lay) {
        P.lay.loads.forEach(paintLoad);
        P.lay.buses.forEach((b, k) => { const e = root.querySelector('[data-bus="' + k + '"]'); if (e) { const v = rd(b.point); e.textContent = typeof v === 'number' ? fmt(v, 2) + ' V' : '— V'; } });
      }
      paintStatus();
    }
    function paintStatus() {
      const s = P.spec; if (!s) { $('#pn-status').innerHTML = ''; return; }
      const loads = s.loads.map((l) => P.st[l.n]).filter(Boolean);
      const on = loads.filter((x) => x.on && !x.fault).length, trip = loads.filter((x) => x.fault).length;
      const watts = loads.reduce((a, x) => a + (x.v || 0) * (x.i || 0), 0);
      const shown = (v) => (v == null ? '—' : typeof v === 'number' ? fmt(v, 2) : esc(v));
      $('#pn-status').innerHTML = s.status.map((x) => '<span class="pn-pill">' + esc(x.label) + ' <b>' + shown(rd(x.point)) + '</b></span>').join('') +
        (s.loads.length ? '<span class="pn-pill"><b>' + on + '</b> of ' + s.loads.length + ' on' + (trip ? ' · <b>✕ ' + trip + '</b> tripped' : '') + '</span>' : '') +
        (s.loads.some((l) => l.volts && l.amps) ? '<span class="pn-pill"><b>' + fmt(watts, 1) + '</b> W out</span>' : '') +
        (P.lay ? P.lay.buses.filter((b) => b.inBar).map((b) => { const v = rd(b.point); return '<span class="pn-pill">' + esc(b.label) + ' <b>' + (typeof v === 'number' ? fmt(v, 2) + ' V' : '—') + '</b></span>'; }).join('') : '');
    }

    // ── Actions ──
    async function send(line, what) {
      try { await ctx.send(line); return true; }
      catch (e) { ctx.toast(what + ' ✕ ' + e.message); return false; }
    }
    async function toggle(n) {
      const l = P.spec.loads.find((x) => x.n === n), st = P.st[n];
      if (!l || !st || st.pending) return;
      const line = st.fault ? l.clear : st.on ? l.turnOff : l.turnOn;
      if (!line) { ctx.toast('Load ' + n + ': the panel has no step for that'); return; }
      st.pending = true; P.lay && P.lay.loads.forEach(paintLoad);
      await send(line, 'Load ' + n);
      st.pending = false; tick();
    }
    // The board runs the whole cycle; the send settles at its answer, and the readings show the load go off and on.
    async function cycle(n) {
      const l = P.spec.loads.find((x) => x.n === n), st = P.st[n];
      if (!l || !st || !l.cycle || st.cycling || st.pending) return;
      st.cycling = true; P.lay && P.lay.loads.forEach(paintLoad);
      if (await send(l.cycle, 'Load ' + n + ' cycle')) ctx.toast('Load ' + n + ': cycling');
      st.cycling = false; tick();
    }
    async function setBoot(n, want) {
      const l = P.spec.loads.find((x) => x.n === n), st = P.st[n];
      if (!l || !st || st.bootPending) return;
      const line = want ? l.bootOn : l.bootOff;
      if (!line) { ctx.toast('Load ' + n + ': the panel has no boot ' + (want ? 'on' : 'off') + ' step'); return; }
      st.bootPending = true; P.lay && P.lay.loads.forEach(paintLoad);
      if (await send(line, 'Load ' + n + ' at boot')) ctx.toast('Load ' + n + (want ? ' will turn on at power-up' : ' stays off at power-up'));
      st.bootPending = false; tick();  // the box follows the reading, so a refused setting springs back
    }
    async function allOff() {
      if (P.spec.allOff) { if (await send(P.spec.allOff, 'All off')) ctx.toast('All off sent'); tick(); return; }
      for (const l of P.spec.loads) if (l.turnOff && P.st[l.n] && P.st[l.n].on) await send(l.turnOff, 'Load ' + l.n);
      tick();
    }
    async function waitFor(c, ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = rd(c.point); if (v != null && matches(v, c.is)) return true; await new Promise((r) => setTimeout(r, 100)); }
      return false;
    }
    async function prepare() {
      const pr = P.spec.prepare; if (!pr || P.preparing) return;
      P.preparing = true; drawHead();
      try {
        for (const s of pr.steps) {
          // A guard that can't be read yet (a board still in its boot window publishes nothing) stops the prepare: skipping
          // the step would leave the board short of where the button says it is.
          if (s.onlyIf) {
            const v = rd(s.onlyIf.point);
            if (v == null) { ctx.toast(pr.label + ': ' + s.onlyIf.point + ' has no reading yet, so nothing more was sent. Try again in a moment.'); return; }
            if (!matches(v, s.onlyIf.is)) continue;
          }
          if (!(await send(s.send, pr.label))) return;
          if (s.until && !(await waitFor(s.until, s.ms))) { ctx.toast(pr.label + ': ' + s.until.point + ' didn’t read ' + s.until.is.join(' or ') + ' within ' + (s.ms / 1000) + ' s'); return; }
        }
        ctx.toast(pr.label + ': done');
      } finally { P.preparing = false; drawHead(); tick(); }
    }

    return {
      // A bench opened, or its panel or board changed.
      // `stored` is the drawing kept with the bench (bench.boardPic): used as it is, with nothing read, when it's of
      // this board.
      open(text, board, stored) {
        const boardChanged = JSON.stringify(board || null) !== JSON.stringify(P.board || null);
        P.text = text || ''; P.board = board || null;
        const own = PlumbPanel.storedPic(stored, P.board);
        if (boardChanged) { P.pic = own; P.st = {}; }
        else if (own && P.pic !== own && (!P.pic || P.pic.sha256 !== own.sha256)) P.pic = own;
        reparse(); drawAll();
        if (boardChanged && !own) loadBoard(false);
      },
      show() { clearInterval(P.timer); P.timer = setInterval(tick, TICK); drawHead(); tick(); if (P.pic && P.lay) place(); },
      hide() { clearInterval(P.timer); P.timer = 0; },
      redrawHead: drawHead,
      state: P,
    };
  }

  // A bench's stored drawing, if it's a drawing of `board` that this code can draw; else null.
  function storedPic(pic, board) {
    if (!pic || !board || typeof pic !== 'object' || !pic.board || pic.board.id !== board.id) return null;
    if (!pic.size || !Array.isArray(pic.parts) || !Array.isArray(pic.holes)) return null;
    return pic;
  }

  window.PlumbPanel = { parse, lint, layout, fill, truthy, matches, mount, storedPic };
})();
