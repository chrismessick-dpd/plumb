/* The picture of a bench's board for the Panel tab, drawn from the fab package Fabcheck stored with the linked Signoff
   EE board: the latest tagged revision's package, or, with none tagged, the latest stored run's (as Loom's From a board
   picks it). Read with Fabcheck's own parsers (assets/vendor/fab-*.js) and assets/unzip.js:
     - the edge: the largest closed loop on an outline-like Gerber layer that holds the placed parts (Loom's rule);
     - every connector and relay: its pads' extent from the IPC-356 netlist, put in millimeters by fitting the netlist to the
       pick-and-place;
     - mounting holes: unplated holes in the netlist.
   Nothing is written anywhere. Only the drawing (a few kilobytes) is kept in this browser, by board and the package's
   SHA-256, so the package (often tens of megabytes) is read once per package. In the demo the boards are Fabcheck's
   made-up thermostat packages, read from this site.

   PlumbBoard.get(board, { demo, fresh }) -> Promise<picture>
   picture: { v, board: { id, name }, sha256, source, size: { w, h }, outline: 'M… Z' | null, corner,
              holes: [{ x, y, d }], parts: [{ ref, x, y, w, h, pins }] }   millimeters, origin top-left, y down. */
(function () {
  'use strict';

  const V = 1;
  const EE = { owner: 'chrismessick-dpd', dataRepo: 'ee_design_review_data', prefix: 'review-ee-' };
  const DEMO_FILES = { pdemo7: '../pcb_dfm/demo/thermostat-main-pcba.zip', pdemo11: '../pcb_dfm/demo/thermostat-display-board.zip' };
  const CACHE = (demo) => (demo ? 'plumb.demo.' : 'plumb.v1.') + 'boardpic';

  // ── GitHub, read only, with the suite's sign-in ──
  function token() {
    const clean = (t) => String(t || '').replace(/[\s​-‍⁠﻿]/g, '');
    try { return clean(sessionStorage.getItem('signoff.token') || localStorage.getItem('signoff.token') || ''); } catch (e) { return ''; }
  }
  function settings() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem('signoff.v1.settings') || '{}') || {}; } catch (e) { /* storage blocked */ }
    return { owner: s.owner || EE.owner, dataRepo: s.dataRepo || EE.dataRepo, prefix: s.prefix || EE.prefix };
  }
  async function gh(path) {
    const A = window.SignoffAuth, mine = A && A.owns && A.owns(token());
    const get = (tok) => fetch('https://api.github.com' + path, { headers: { Authorization: 'token ' + tok, Accept: 'application/vnd.github+json' }, cache: 'no-store' });
    const tok = mine ? (await A.token()) || token() : token();
    let r = await get(tok);
    if (r.status === 401 && mine) { const t2 = await A.refresh(tok); if (t2) r = await get(t2); }
    if (!r.ok) { const e = new Error('GitHub said ' + r.status + ' for ' + path.split('?')[0]); e.status = r.status; throw e; }
    return r.json();
  }
  function b64(s) {
    const bin = atob(String(s).replace(/\s+/g, '')), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const blob = (repo, sha) => gh('/repos/' + repo + '/git/blobs/' + sha).then((b) => b64(b.content));
  async function sha256(bytes) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  // ── Which package ──
  // Signoff EE's working copy in this browser has the review and the repo it lives in; else the repos are searched.
  async function eeLocal(id, demo) {
    const L = window.SignoffLocal && window.SignoffLocal.store(demo ? 'signoff.demo.' : 'signoff.v1.');
    if (!L) return {};
    try {
      const d = await L.load();
      const doc = Object.values((d && d.projects) || {}).find((p) => p && p.id === id) || null;
      return { doc, repo: (d && d.homes && d.homes[id]) || null };
    } catch (e) { return {}; }
  }
  async function findRepo(id) {
    const st = settings();
    const names = [];
    for (let page = 1; page < 6; page++) {
      const got = await gh('/user/repos?per_page=100&page=' + page);
      got.forEach((r) => { if (r.owner && r.owner.login.toLowerCase() === st.owner.toLowerCase() && (r.name === st.dataRepo || r.name.startsWith(st.prefix))) names.push(r.full_name); });
      if (got.length < 100) break;
    }
    for (const full of names) {
      const t = await tree(full);
      if (t.some((e) => e.path === 'projects/' + id + '.json')) return { repo: full, tree: t };
    }
    return null;
  }
  async function tree(repo) {
    const info = await gh('/repos/' + repo);
    const head = await gh('/repos/' + repo + '/branches/' + encodeURIComponent(info.default_branch || 'main'));
    return (await gh('/repos/' + repo + '/git/trees/' + head.commit.sha + '?recursive=1')).tree;
  }
  const partsOf = (z) => (Array.isArray(z.parts) && z.parts.length ? z.parts : [z.path]);
  async function pickPackage(doc, repo, t) {
    const revs = Object.keys((doc && doc.revisions) || {}).map((k) => Object.assign({ id: k }, doc.revisions[k]))
      .filter((r) => r && typeof r === 'object' && !r.deleted && r.source && r.source.zip && r.source.zip.path)
      .sort((x, y) => String(x.source.at || x.createdAt || '').localeCompare(String(y.source.at || y.createdAt || '')));
    const live = revs.filter((r) => r.status !== 'withdrawn');
    const rev = live[live.length - 1] || revs[revs.length - 1];
    if (rev) return { parts: partsOf(rev.source.zip), sha256: rev.source.zip.sha256, source: 'Revision ' + rev.label };
    const runs = [];
    for (const f of t.filter((e) => e.type === 'blob' && new RegExp('(^|/)fabcheck/' + doc.id + '/runs/[^/]+\\.json$').test(e.path))) {
      try { const r = JSON.parse(new TextDecoder().decode(await blob(repo, f.sha))).run; if (r && r.package && r.package.zip && r.package.zip.path) runs.push(r); } catch (e) { /* skip */ }
    }
    runs.sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));
    if (!runs[0]) return null;
    return { parts: partsOf(runs[0].package.zip), sha256: runs[0].package.zip.sha256, source: 'Latest stored Fabcheck run (no revision tagged)' };
  }

  // ── Reading a package ──
  const SCALES = [0.00254, 0.001, 0.0254, 0.01, 0.0001];
  const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
  const REF = /^(J|P|CN|CON|X|XS|XP|XJ|K)\d+([._-]?\d+)?[A-Z]?$/i;   // connectors, and relays (switched loads)
  const OUTLINE = /(outline|profile|edge[._ -]?cuts|board|\.gko$|\.gm1$|\.gml$|mech(anical)?_?1(?!\d))/i;

  function fitScale(byDes, pnp) {
    const common = pnp ? pnp.parts.map((q) => [q, byDes.get(q.des.toUpperCase())]).filter((x) => x[1]) : [];
    if (common.length >= 3) {
      let best = null;
      SCALES.forEach((k) => {
        const dx = median(common.map(([q, c]) => q.x - c.x * k)), dy = median(common.map(([q, c]) => q.y - c.y * k));
        const err = median(common.map(([q, c]) => Math.hypot(q.x - (c.x * k + dx), q.y - (c.y * k + dy))));
        if (!best || err < best.err) best = { k, dx, dy, err };
      });
      if (best && best.err < 3) return best;
    }
    const xs = [...byDes.values()].map((c) => c.x), ys = [...byDes.values()].map((c) => c.y);
    const span = xs.length ? Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) : 0;
    return { k: SCALES.find((k) => span * k >= 5 && span * k <= 1000) || SCALES[0], dx: 0, dy: 0, err: null };
  }

  async function readPackage(bytes) {
    const F = window.Fab;
    if (!F || !F.ipc356 || !F.assembly || !F.gerber || !F.classify) throw new Error('Fabcheck\'s parsers didn\'t load');
    const z = PlumbUnzip.open(bytes);
    let net = null;
    for (const n of z.names.filter((n) => /\.(ipc|356|ipc356)$/i.test(n) || /ipc-?356/i.test(n))) {
      const p = F.ipc356.parse(await z.text(n));
      if (p.recs.length && (!net || p.recs.length > net.recs.length)) net = p;
    }
    if (!net) throw new Error('The package has no IPC-356 netlist, so its connectors can\'t be placed');
    let pnp = null;
    for (const n of z.names.filter((n) => /\.(txt|csv)$/i.test(n) && /pick|place|pnp|centroid|xy/i.test(n))) {
      try { const p = F.assembly.parsePnp(await z.text(n), n); if (p.parts.length && (!pnp || p.parts.length > pnp.parts.length)) pnp = p; } catch (e) { /* not a PnP */ }
    }
    // Pad centers by designator, for the fit.
    const byDes = new Map();
    net.recs.forEach((r) => {
      if (!r.des || r.des === 'VIA') return;
      const k = r.des.toUpperCase(), c = byDes.get(k) || { x: 0, y: 0, n: 0 };
      c.x += r.xr; c.y += r.yr; c.n++; byDes.set(k, c);
    });
    byDes.forEach((c) => { c.x /= c.n; c.y /= c.n; });
    const fit = fitScale(byDes, pnp);
    const X = (r) => r.xr * fit.k + fit.dx, Y = (r) => r.yr * fit.k + fit.dy;
    // Connectors: each one's pads' extent, pad sizes included.
    const boxes = new Map(), holes = [];
    net.recs.forEach((r) => {
      if (!r.des || r.des === 'VIA') return;
      if (r.holeR && r.plated === false && !r.net) { holes.push({ x: X(r), y: Y(r), d: r.holeR * fit.k }); return; }
      if (!REF.test(r.des) || /^TP/i.test(r.des)) return;
      const turned = r.rot === 90 || r.rot === 270;
      const hw = ((turned ? r.hr : r.wr) || r.holeR || 0) * fit.k / 2, hh = ((turned ? r.wr : r.hr) || r.holeR || 0) * fit.k / 2;
      const b = boxes.get(r.des) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, pins: 0 };
      b.x0 = Math.min(b.x0, X(r) - hw); b.x1 = Math.max(b.x1, X(r) + hw);
      b.y0 = Math.min(b.y0, Y(r) - hh); b.y1 = Math.max(b.y1, Y(r) + hh); b.pins++;
      boxes.set(r.des, b);
    });
    // The edge (Loom's boardShape): an outline-like layer's largest closed loop holding nearly every placed part.
    const pts = pnp ? pnp.parts.map((q) => ({ x: q.x, y: q.y })) : [...byDes.values()].map((c) => ({ x: c.x * fit.k + fit.dx, y: c.y * fit.k + fit.dy }));
    let edge = null;
    for (const n of z.names.filter((n) => OUTLINE.test(n.split('/').pop()) && !/\.(pdf|txt|csv|xlsx?|zip|drl|drr|ipc|356|json|md|html?|png|jpe?g|webp)$/i.test(n))) {
      let loops;
      try { loops = F.classify.outlineLoops(F.gerber.parse(await z.text(n), n)).filter((l) => l.closed && l.area > 1 && l.pts && l.pts.length >= 6); } catch (e) { continue; }
      if (!loops.length) continue;
      const L = loops.sort((a, b) => b.area - a.area)[0], bb = L.bbox;
      const inside = pts.length ? pts.filter((q) => q.x >= bb[0] - 0.5 && q.x <= bb[2] + 0.5 && q.y >= bb[1] - 0.5 && q.y <= bb[3] + 0.5).length / pts.length : 1;
      if (inside < 0.95) continue;
      if (!edge || L.area < edge.area) edge = L;
    }
    let bb;
    if (edge) bb = edge.bbox;
    else {
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      bb = [Math.min(...xs) - 3, Math.min(...ys) - 3, Math.max(...xs) + 3, Math.max(...ys) + 3];
    }
    // Board millimeters, origin at the top-left corner, y down.
    const r2 = (v) => Math.round(v * 100) / 100;
    const tx = (x) => r2(x - bb[0]), ty = (y) => r2(bb[3] - y);
    let outline = null;
    if (edge) {
      let p = edge.pts;
      if (p.length > 1200) { const k = Math.ceil(p.length / 1200), q = []; for (let i = 0; i < p.length; i += 2 * k) q.push(p[i], p[i + 1]); p = q; }
      let d = '';
      for (let i = 0; i < p.length; i += 2) d += (i ? 'L' : 'M') + tx(p[i]) + ' ' + ty(p[i + 1]);
      outline = d + 'Z';
    }
    const parts = [...boxes].map(([ref, b]) => ({ ref, x: tx(b.x0), y: ty(b.y1), w: r2(b.x1 - b.x0), h: r2(b.y1 - b.y0), pins: b.pins }))
      .filter((p) => p.x > -5 && p.y > -5)
      .sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));
    return {
      size: { w: r2(bb[2] - bb[0]), h: r2(bb[3] - bb[1]) }, outline, corner: 0,
      holes: holes.map((o) => ({ x: tx(o.x), y: ty(o.y), d: r2(o.d) })).filter((o) => o.d > 1.5),
      parts,
    };
  }

  // ── The cache ──
  function cached(demo) { try { return JSON.parse(localStorage.getItem(CACHE(demo)) || '{}') || {}; } catch (e) { return {}; } }
  function keep(demo, pic) {
    const all = cached(demo);
    all[pic.board.id] = pic;
    try { localStorage.setItem(CACHE(demo), JSON.stringify(all)); } catch (e) { /* storage full: drawn, not kept */ }
  }
  const peek = (board, demo) => { const p = board && cached(demo)[board.id]; return p && p.v === V ? p : null; };

  async function get(board, opts) {
    opts = opts || {};
    const demo = !!opts.demo;
    if (!board || !board.id) throw Object.assign(new Error('This bench isn\'t linked to a Signoff EE board'), { code: 'noboard' });
    const had = peek(board, demo);
    let bytes, want, source;
    if (demo) {
      const file = DEMO_FILES[board.id];
      if (!file) throw Object.assign(new Error('The demo has no package for ' + board.name), { code: 'nopkg' });
      if (had && !opts.fresh) return had;
      const r = await fetch(file);
      if (!r.ok) throw new Error('Couldn\'t read ' + file + ' (' + r.status + ')');
      bytes = new Uint8Array(await r.arrayBuffer());
      source = 'Fabcheck demo package';
    } else {
      if (!token()) throw Object.assign(new Error('Sign in to draw this bench\'s board from Signoff EE'), { code: 'signin' });
      let { doc, repo } = await eeLocal(board.id, false);
      let t = null;
      if (!repo) { const f = await findRepo(board.id); if (!f) throw Object.assign(new Error(board.name + ' isn\'t in a Signoff EE repo you can read'), { code: 'nopkg' }); repo = f.repo; t = f.tree; }
      // The package is named by the review; with EE's copy here, a cached drawing of the same package needs no reads.
      if (doc) {
        const pick = await pickPackage(doc, repo, []);
        if (pick && had && !opts.fresh && had.sha256 === String(pick.sha256 || '').toLowerCase()) return had;
      }
      t = t || await tree(repo);
      if (!doc) {
        const f = t.find((e) => e.path === 'projects/' + board.id + '.json');
        doc = f ? JSON.parse(new TextDecoder().decode(await blob(repo, f.sha))) : null;
        if (!doc) throw Object.assign(new Error(board.name + ' isn\'t in ' + repo), { code: 'nopkg' });
      }
      const pick = await pickPackage(doc, repo, t);
      if (!pick) throw Object.assign(new Error(board.name + ' has no fab package stored yet. Send a Fabcheck run to Signoff EE first.'), { code: 'nopkg' });
      want = String(pick.sha256 || '').toLowerCase();
      if (had && !opts.fresh && want && had.sha256 === want) return had;
      const chunks = [];
      for (const q of pick.parts.map((x) => x.replace(/^\/+/, ''))) {
        const e = t.find((x) => x.type === 'blob' && x.path === q);
        if (!e) throw new Error(q + ' isn\'t in ' + repo);
        if (opts.progress) opts.progress('Reading the fab package, part ' + (chunks.length + 1) + ' of ' + pick.parts.length);
        chunks.push(await blob(repo, e.sha));
      }
      bytes = chunks.length === 1 ? chunks[0] : new Uint8Array(await new Blob(chunks).arrayBuffer());
      if (want && (await sha256(bytes)) !== want) throw new Error('The fab package doesn\'t match its recorded SHA-256, so it wasn\'t used');
      source = pick.source;
    }
    if (opts.progress) opts.progress('Drawing the board');
    const pic = Object.assign({ v: V, board: { id: board.id, name: board.name }, sha256: want || (await sha256(bytes)), source }, await readPackage(bytes));
    keep(demo, pic);
    return pic;
  }

  window.PlumbBoard = { get, peek, readPackage, fitScale };
})();
