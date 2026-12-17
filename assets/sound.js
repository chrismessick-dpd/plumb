/* The Sound tab: a board's buzzer or speaker played from the page. Buttons for its tunes, a piano keyboard and a
   frequency box for single tones, the tone's length and the loudness, Stop, and live status. Like the Panel, it's a
   few lines of text kept with the bench (bench.sound), apart from the targets and tests, so the bridge never reads
   it. Every button sends an ordinary command step of the bench's targets (sendCommand), so a CAN target keeps its
   fence: Connect, Arm sending, and a stop that sends unarmed.

   The sound text, one item per line (# starts a comment):
     tune Ode to Joy MAIN.chime 7       a button: its label, then the command step it sends (the step starts at the
                                        first TARGET.command word). A last argument that is a number is the tune's
                                        number, which `playing` reads back
     tone MAIN.tone {hz}                what a key or the frequency box sends; {hz} is the pitch, a whole number
     length MAIN.tone_length {ms}       sets how long a tone sounds, in ms; 0 holds it (up to the board's own cap)
     volume MAIN.volume {v} 0..500      the loudness slider's step and its range
     stop MAIN.quiet                    Stop's step (a CAN target's stop sends even when sending isn't armed)
     keys C6..C8                        the keyboard's range, as note names (sharps as C#6)
     playing MAIN.chime_now             a point that reads the number of the tune sounding (0 = none)
     status State MAIN.state            a reading in the head
     prepare Power up                   a button running the steps under it, as the Panel's do:
       PSU.output on until MAIN.state == RUN within 6 s
*/
(function () {
  'use strict';

  const TICK = 250;       // ms between readings while the tab shows
  const STEP_RE = /^[A-Z][A-Z0-9_]*\.[A-Za-z_]\w*$/;
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  // The computer keys that play the keyboard's lowest octave, a piano's layout over the home row.
  const KEYMAP = 'awsedftgyhujk';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function noteMidi(s) {
    const m = /^([A-Ga-g])(#|b)?(-?\d)$/.exec(String(s || '').trim());
    if (!m) return null;
    let i = NAMES.indexOf(m[1].toUpperCase());
    if (m[2] === '#') i += 1; else if (m[2] === 'b') i -= 1;
    return (+m[3] + 1) * 12 + i;
  }
  function midiName(n) { return NAMES[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1); }
  function midiHz(n) { return Math.round(440 * Math.pow(2, (n - 69) / 12)); }
  const isBlack = (n) => [1, 3, 6, 8, 10].indexOf(((n % 12) + 12) % 12) >= 0;

  // ── The language ──
  function splitStep(words) {
    const i = words.findIndex((w) => STEP_RE.test(w));
    return i < 0 ? null : { label: words.slice(0, i).join(' '), step: words.slice(i).join(' ') };
  }
  function parseUntil(s) {
    const m = /^(.*?)\s+until\s+(\S+)\s*==\s*(\S+)\s+within\s+([\d.]+)\s*(ms|s)$/.exec(s);
    if (!m) return { send: s.trim() };
    return { send: m[1].trim(), until: { point: m[2], is: m[3].replace(/^"|"$/g, '').split('|') }, ms: +m[4] * (m[5] === 's' ? 1000 : 1) };
  }
  function parse(text) {
    const spec = { tunes: [], tone: null, length: null, volume: null, stop: null, keys: null, playing: null, status: [], prepare: null, errors: [] };
    const err = (line, msg) => spec.errors.push({ line, msg });
    let inPrep = false;
    String(text || '').split('\n').forEach((raw, k) => {
      const n = k + 1;
      const noComment = raw.replace(/\s+#.*$/, '');
      if (!noComment.trim() || noComment.trim().startsWith('#')) return;
      const indented = /^\s/.test(noComment);
      const line = noComment.trim();
      if (indented) {
        if (!inPrep) { err(n, 'An indented line belongs under prepare'); return; }
        spec.prepare.steps.push(Object.assign({ line: n }, parseUntil(line)));
        return;
      }
      inPrep = false;
      const words = line.split(/\s+/), kw = words.shift();
      if (kw === 'tune') {
        const s = splitStep(words);
        if (!s || !s.label) { err(n, 'tune takes a label, then a command step: tune Scale MAIN.chime 5'); return; }
        const args = s.step.split(/\s+/), last = args[args.length - 1];
        spec.tunes.push({ label: s.label, send: s.step, n: args.length > 1 && /^\d+$/.test(last) ? +last : null, line: n });
      } else if (kw === 'tone' || kw === 'length' || kw === 'volume') {
        let range = null;
        if (kw === 'volume' && /^\d+\.\.\d+$/.test(words[words.length - 1] || '')) { const r = words.pop().split('..'); range = [+r[0], +r[1]]; }
        const step = words.join(' ');
        const ph = { tone: '{hz}', length: '{ms}', volume: '{v}' }[kw];
        if (!STEP_RE.test(words[0] || '') || step.indexOf(ph) < 0) { err(n, kw + ' takes a command step with ' + ph + ' where the number goes'); return; }
        spec[kw] = { send: step, line: n, range: range || (kw === 'volume' ? [0, 1000] : null) };
      } else if (kw === 'stop') {
        if (!STEP_RE.test(words[0] || '')) { err(n, 'stop takes a command step: stop MAIN.quiet'); return; }
        spec.stop = { send: words.join(' '), line: n };
      } else if (kw === 'keys') {
        const r = /^(\S+)\.\.(\S+)$/.exec(words.join(''));
        const lo = r && noteMidi(r[1]), hi = r && noteMidi(r[2]);
        if (lo == null || hi == null || hi <= lo || hi - lo > 60) { err(n, 'keys takes a range of notes, such as keys C6..C8'); return; }
        spec.keys = { lo, hi, line: n };
      } else if (kw === 'playing') {
        if (words.length !== 1 || !STEP_RE.test(words[0])) { err(n, 'playing takes one point: playing MAIN.chime_now'); return; }
        spec.playing = words[0];
      } else if (kw === 'status') {
        const point = words.pop();
        if (!point || !STEP_RE.test(point) || !words.length) { err(n, 'status takes a label, then a point: status State MAIN.state'); return; }
        spec.status.push({ label: words.join(' '), point, line: n });
      } else if (kw === 'prepare') {
        if (!words.length) { err(n, 'prepare takes a label: prepare Power up'); return; }
        spec.prepare = { label: words.join(' '), steps: [], line: n };
        inPrep = true;
      } else err(n, 'Can’t read this line');
    });
    if (!spec.keys && spec.tone) spec.keys = { lo: noteMidi('C6'), hi: noteMidi('C8') };
    return spec;
  }

  // The sound's problems against the bench: lines that don't read, and steps the bench can't send as written.
  // check(line) -> '' when the bench has that command with that many parameters, else why not.
  function lint(spec, check) {
    const out = spec.errors.map((e) => ({ line: e.line, msg: e.msg }));
    const fill = (s) => s.replace('{hz}', '2000').replace('{ms}', '300').replace('{v}', '100');
    const steps = spec.tunes.map((t) => [t.line, t.send])
      .concat(['tone', 'length', 'volume', 'stop'].filter((k) => spec[k]).map((k) => [spec[k].line, fill(spec[k].send)]))
      .concat(spec.prepare ? spec.prepare.steps.map((s) => [s.line, s.send]) : []);
    if (check) steps.forEach(([line, s]) => { const why = check(s); if (why) out.push({ line, msg: why }); });
    if (!spec.stop && (spec.tunes.length || spec.tone)) out.push({ line: 0, msg: 'No stop line: Stop has nothing to send' });
    return out.sort((a, b) => a.line - b.line);
  }

  // ── The tab ──
  // ctx: { root, read(ref) (throws when there's no reading), send(line) -> Promise, toast(msg), check(line),
  //        connRows(names) -> html, connBind(el), save(text), starter() -> text, demo }
  function mount(ctx) {
    const S = { text: '', spec: parse(''), editing: false, hold: false, len: 300, sentLen: null, vol: null, hz: 2700,
      down: null, octave: 0, timer: 0, waiting: [], busy: false, preparing: false, key: '' };
    const root = ctx.root;
    root.innerHTML =
      '<div class="pn-head"><div class="pn-status" id="sd-status"></div><div class="pn-actions">' +
        '<span class="pn-conns" id="sd-conn"></span>' +
        '<button class="btn" data-sd="prepare" id="sd-prepare" hidden></button>' +
        '<button class="btn btn-danger" data-sd="stop" id="sd-stop" title="Silence the board. A stop command sends even when sending isn’t armed (Esc)">■ Stop</button>' +
        '<button class="btn btn-plain" data-sd="edit" id="sd-edit" title="The sound’s text: the tunes, and the commands behind each control">Edit sound</button>' +
      '</div></div>' +
      '<div class="pn-empty" id="sd-empty" hidden></div>' +
      '<div class="sd-body" id="sd-body">' +
        '<section class="sd-card" id="sd-tunes-card"><h3>Tunes</h3><div class="sd-tunes" id="sd-tunes"></div></section>' +
        '<section class="sd-card" id="sd-keys-card"><h3>Keyboard <span class="tb-dim" id="sd-keys-hint"></span></h3>' +
          '<div class="sd-piano" id="sd-piano" role="group" aria-label="Keyboard"></div>' +
          '<label class="sd-hold"><input type="checkbox" id="sd-hold"> Hold: a key sounds while it’s pressed</label></section>' +
        '<section class="sd-card" id="sd-tone-card"><h3>Tone</h3><div class="sd-grid">' +
          '<label for="sd-hz">Frequency</label><input type="range" id="sd-hz-r" min="0" max="1000" aria-label="Frequency">' +
            '<span class="sd-num"><input type="number" id="sd-hz" min="1" step="1"> Hz <button class="btn" data-sd="sound">Sound</button></span>' +
          '<label for="sd-len">Length</label><input type="range" id="sd-len-r" min="0" max="2000" step="10" aria-label="Length">' +
            '<span class="sd-num"><input type="number" id="sd-len" min="0" step="10"> ms <span class="tb-dim" id="sd-len-note"></span></span>' +
          '<label for="sd-vol" id="sd-vol-l">Volume</label><input type="range" id="sd-vol-r" aria-label="Volume">' +
            '<span class="sd-num"><input type="number" id="sd-vol"> <span class="tb-dim" id="sd-vol-note"></span></span>' +
        '</div></section>' +
      '</div>' +
      '<div class="pn-editor" id="sd-editor" hidden><textarea id="sd-text" spellcheck="false" aria-label="Sound text"></textarea><ul class="pn-lint" id="sd-lint"></ul></div>';
    const $ = (s) => root.querySelector(s);

    // ── Sending: one command at a time. While one is out, only the newest tone, length, and volume wait; Stop goes
    // ahead of everything and drops what waits.
    function sendInTurn(line, what, kind) {
      if (kind) S.waiting = S.waiting.filter((q) => { if (q.kind !== kind) return true; q.resolve(false); return false; });
      return new Promise((resolve) => { S.waiting.push({ line, what, kind, resolve }); pump(); });
    }
    async function pump() {
      if (S.busy) return;
      const q = S.waiting.shift(); if (!q) return;
      S.busy = true;
      let ok = false;
      try { await ctx.send(q.line); ok = true; } catch (e) { ctx.toast(q.what + ' ✕ ' + e.message); }
      S.busy = false; q.resolve(ok); pump();
    }
    async function stop() {
      S.waiting.forEach((q) => q.resolve(false)); S.waiting = [];
      if (!S.spec.stop) { ctx.toast('The sound has no stop line'); return; }
      await sendInTurn(S.spec.stop.send, 'Stop');
    }
    const fillIn = (s, k, v) => s.replace(k, String(Math.round(v)));
    async function setLength(ms) {
      if (!S.spec.length || S.sentLen === ms) return true;
      const ok = await sendInTurn(fillIn(S.spec.length.send, '{ms}', ms), 'Length', 'length');
      if (ok) S.sentLen = ms;
      return ok;
    }
    async function tone(hz) {
      if (!S.spec.tone) { ctx.toast('The sound has no tone line'); return; }
      if (!(await setLength(S.hold ? 0 : S.len))) return;
      sendInTurn(fillIn(S.spec.tone.send, '{hz}', hz), 'Tone ' + hz + ' Hz', 'tone');
    }
    function volume(v) {
      if (!S.spec.volume) return;
      S.vol = v; keep();
      sendInTurn(fillIn(S.spec.volume.send, '{v}', v), 'Volume', 'volume');
    }

    // ── The keyboard ──
    function press(n) {
      S.down = n; paintKeys();
      tone(midiHz(n));
    }
    function release() {
      if (S.down == null) return;
      S.down = null; paintKeys();
      if (S.hold) stop();
    }
    function drawPiano() {
      const k = S.spec.keys; const el = $('#sd-piano');
      if (!k) { el.innerHTML = ''; return; }
      let lo = k.lo, hi = k.hi;
      if (isBlack(lo)) lo -= 1; if (isBlack(hi)) hi += 1;
      const whites = []; for (let n = lo; n <= hi; n++) if (!isBlack(n)) whites.push(n);
      const w = 100 / whites.length;
      let h = '';
      whites.forEach((n, i) => {
        h += '<button class="sd-key white" data-note="' + n + '" style="left:' + (i * w) + '%;width:' + w + '%" title="' + midiName(n) + ' · ' + midiHz(n) + ' Hz">' +
          (n % 12 === 0 ? '<span>' + midiName(n) + '</span>' : '') + '</button>';
      });
      for (let n = lo; n <= hi; n++) {
        if (!isBlack(n)) continue;
        const i = whites.indexOf(n - 1);
        h += '<button class="sd-key black" data-note="' + n + '" style="left:' + ((i + 1) * w - w * 0.3) + '%;width:' + (w * 0.6) + '%" title="' + midiName(n) + ' · ' + midiHz(n) + ' Hz"></button>';
      }
      el.innerHTML = h;
      const base = firstC();
      $('#sd-keys-hint').textContent = base == null ? '' : '· keys ' + KEYMAP.toUpperCase().split('').join(' ') + ' play ' + midiName(base + S.octave * 12) + ' to ' + midiName(base + S.octave * 12 + 12) + ', Z and X shift an octave';
      paintKeys();
    }
    function firstC() { const k = S.spec.keys; if (!k) return null; return k.lo % 12 === 0 ? k.lo : k.lo + (12 - (k.lo % 12)); }
    function paintKeys() { root.querySelectorAll('.sd-key').forEach((b) => b.classList.toggle('down', +b.dataset.note === S.down)); }

    // ── Drawing ──
    function rd(ref) { try { const v = ctx.read(ref); return v == null ? null : v; } catch (e) { return null; } }
    function drawAll() {
      const s = S.spec, any = s.tunes.length || s.tone || s.stop;
      const empty = $('#sd-empty');
      empty.innerHTML = any ? '' : '<b>No sound controls yet.</b> Name the commands that play a board’s tunes and tones, and Stop. <button class="btn btn-primary" data-sd="start">Start a sound</button>';
      empty.hidden = !!any;
      $('#sd-body').hidden = !any;
      $('#sd-tunes-card').hidden = !s.tunes.length;
      $('#sd-tunes').innerHTML = s.tunes.map((t, i) => '<button class="btn sd-tune" data-sd="tune" data-i="' + i + '"' + (t.n != null ? ' data-n="' + t.n + '"' : '') + '>' + esc(t.label) + '</button>').join('');
      $('#sd-keys-card').hidden = !s.tone;
      $('#sd-tone-card').hidden = !s.tone && !s.volume;
      drawPiano();
      const lr = $('#sd-len-r'), ln = $('#sd-len');
      [lr, ln].forEach((x) => { x.closest('.sd-grid') && (x.disabled = !s.length); });
      lr.value = ln.value = S.len;
      $('#sd-len-note').textContent = s.length ? (S.len === 0 ? 'held (up to the board’s cap)' : '') : 'no length line: the board’s own';
      const vr = $('#sd-vol-r'), vn = $('#sd-vol');
      const r = s.volume ? s.volume.range : [0, 1000];
      [vr, vn].forEach((x) => { x.min = r[0]; x.max = r[1]; x.disabled = !s.volume; });
      if (S.vol == null || S.vol > r[1]) S.vol = Math.min(r[1], Math.max(r[0], 100));
      vr.value = vn.value = S.vol;
      $('#sd-vol-note').textContent = s.volume ? 'of ' + r[1] + ' (sent on release)' : 'no volume line';
      $('#sd-hz').value = S.hz; $('#sd-hz-r').value = hzToSlider(S.hz);
      $('#sd-hold').checked = S.hold;
      drawEditor(); drawHead();
    }
    function drawHead() {
      const s = S.spec;
      const pr = $('#sd-prepare');
      pr.hidden = !s.prepare; if (s.prepare) { pr.textContent = S.preparing ? s.prepare.label + '…' : s.prepare.label; pr.disabled = S.preparing; }
      $('#sd-stop').disabled = !s.stop;
      const names = [];
      [s.stop, s.tone].concat(s.tunes).forEach((x) => { const m = x && /^([A-Z][A-Z0-9_]*)\./.exec(x.send); if (m && names.indexOf(m[1]) < 0) names.push(m[1]); });
      $('#sd-conn').innerHTML = ctx.connRows ? ctx.connRows(names) : '';
    }
    function drawEditor() {
      $('#sd-editor').hidden = !S.editing;
      $('#sd-edit').textContent = S.editing ? 'Done' : 'Edit sound';
      if (!S.editing) return;
      const t = $('#sd-text'); if (t.value !== S.text) t.value = S.text;
      const probs = lint(S.spec, ctx.check);
      $('#sd-lint').innerHTML = probs.length ? probs.map((p) => '<li>' + (p.line ? 'Line ' + p.line + ': ' : '') + esc(p.msg) + '</li>').join('') : '<li class="ok">✓ Every line reads, and the bench has every command as written.</li>';
    }
    function tick() {
      if (root.closest('[hidden]')) return;
      const s = S.spec;
      const playing = s.playing ? rd(s.playing) : null;
      const n = typeof playing === 'number' ? Math.round(playing) : null;   // a fraction of a flag word reads as its tune
      root.querySelectorAll('.sd-tune').forEach((b) => b.classList.toggle('on', n != null && n > 0 && +b.dataset.n === n));
      const shown = (v) => (v == null ? '—' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : esc(v));
      const tune = n ? s.tunes.find((t) => t.n === n) : null;
      $('#sd-status').innerHTML = (s.playing ? '<span class="pn-pill">Sounding <b>' + (n == null ? '—' : !n ? 'nothing' : tune ? esc(tune.label) : n === 255 ? 'a tone' : '#' + n) + '</b></span>' : '') +
        s.status.map((x) => '<span class="pn-pill">' + esc(x.label) + ' <b>' + shown(rd(x.point)) + '</b></span>').join('');
    }

    // The frequency slider is logarithmic over the tone's range (100 Hz to 10 kHz unless the command says).
    function hzRange() { return [100, 10000]; }
    function sliderToHz(v) { const [a, b] = hzRange(); return Math.round(a * Math.pow(b / a, v / 1000)); }
    function hzToSlider(hz) { const [a, b] = hzRange(); return Math.round(1000 * Math.log(Math.max(a, Math.min(b, hz)) / a) / Math.log(b / a)); }

    // ── Prepare (as the Panel's) ──
    async function waitFor(c, ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = rd(c.point); if (v != null && c.is.some((x) => String(v).toUpperCase() === String(x).toUpperCase() || (typeof v === 'number' && +x === v))) return true; await new Promise((r) => setTimeout(r, 100)); }
      return false;
    }
    async function prepare() {
      const pr = S.spec.prepare; if (!pr || S.preparing) return;
      S.preparing = true; drawHead();
      try {
        for (const st of pr.steps) {
          if (!(await sendInTurn(st.send, pr.label))) return;
          if (st.until && !(await waitFor(st.until, st.ms))) { ctx.toast(pr.label + ': ' + st.until.point + ' didn’t read ' + st.until.is.join(' or ') + ' within ' + (st.ms / 1000) + ' s'); return; }
        }
        ctx.toast(pr.label + ': done');
      } finally { S.preparing = false; drawHead(); }
    }

    // ── Kept per bench in this browser: length, volume, frequency, and Hold ──
    const UI_KEY = 'plumb.v1.ui.sound';
    function keep() { if (!S.key) return; try { const m = JSON.parse(localStorage.getItem(UI_KEY) || '{}'); m[S.key] = { len: S.len, vol: S.vol, hz: S.hz, hold: S.hold }; localStorage.setItem(UI_KEY, JSON.stringify(m)); } catch (e) { /* private mode */ } }
    function restore() { try { const u = (JSON.parse(localStorage.getItem(UI_KEY) || '{}'))[S.key]; if (u) { S.len = u.len != null ? u.len : 300; S.vol = u.vol != null ? u.vol : null; S.hz = u.hz || 2700; S.hold = !!u.hold; } } catch (e) { /* private mode */ } }

    // ── Events ──
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-sd]'); if (!b) return;
      const a = b.dataset.sd;
      if (a === 'stop') stop();
      else if (a === 'tune') { const t = S.spec.tunes[+b.dataset.i]; if (t) sendInTurn(t.send, t.label); }
      else if (a === 'sound') tone(S.hz);
      else if (a === 'edit') { S.editing = !S.editing; drawEditor(); }
      else if (a === 'prepare') prepare();
      else if (a === 'start') { setText(ctx.starter ? ctx.starter() : ''); S.editing = true; drawEditor(); }
    });
    const piano = $('#sd-piano');
    piano.addEventListener('pointerdown', (e) => {
      const k = e.target.closest('.sd-key'); if (!k) return;
      e.preventDefault(); try { k.setPointerCapture(e.pointerId); } catch (x) { /* fine */ }
      press(+k.dataset.note);
    });
    piano.addEventListener('pointerup', release);
    piano.addEventListener('pointercancel', release);
    $('#sd-hold').addEventListener('change', (e) => { S.hold = e.target.checked; keep(); if (!S.hold) setLength(S.len); });
    const hzBox = $('#sd-hz'), hzR = $('#sd-hz-r');
    hzR.addEventListener('input', () => { S.hz = sliderToHz(+hzR.value); hzBox.value = S.hz; });
    hzR.addEventListener('change', () => { keep(); tone(S.hz); });
    hzBox.addEventListener('change', () => { const v = Math.round(+hzBox.value); if (v > 0) { S.hz = v; hzR.value = hzToSlider(v); keep(); } });
    hzBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') { hzBox.dispatchEvent(new Event('change')); tone(S.hz); } });
    const lenR = $('#sd-len-r'), lenBox = $('#sd-len');
    const setLen = (v) => { S.len = Math.max(0, Math.round(v)); lenR.value = lenBox.value = S.len; keep(); $('#sd-len-note').textContent = S.len === 0 ? 'held (up to the board’s cap)' : ''; if (!S.hold) setLength(S.len); };
    lenR.addEventListener('input', () => { lenBox.value = lenR.value; });
    lenR.addEventListener('change', () => setLen(+lenR.value));
    lenBox.addEventListener('change', () => setLen(+lenBox.value));
    const volR = $('#sd-vol-r'), volBox = $('#sd-vol');
    volR.addEventListener('input', () => { volBox.value = volR.value; });
    volR.addEventListener('change', () => volume(+volR.value));
    volBox.addEventListener('change', () => { const r = S.spec.volume ? S.spec.volume.range : [0, 1000]; const v = Math.max(r[0], Math.min(r[1], Math.round(+volBox.value))); volR.value = volBox.value = v; volume(v); });
    let saveT = 0;
    $('#sd-text').addEventListener('input', (e) => {
      S.text = e.target.value; S.spec = parse(S.text); drawAll();
      clearTimeout(saveT); saveT = setTimeout(() => ctx.save(S.text), 400);
    });
    // The computer keyboard plays the lowest octave while the tab shows and nothing takes the typing.
    const held = new Set();
    function typing(e) { const t = e.target; return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && t.type !== 'checkbox' && t.type !== 'range'); }
    document.addEventListener('keydown', (e) => {
      if (root.closest('[hidden]') || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') { if (!document.querySelector('.tb-modal:not([hidden]), dialog[open], #sheet:not([hidden])')) stop(); return; }
      const base = firstC(); if (base == null || !S.spec.tone) return;
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'x') {
        const span = Math.floor((S.spec.keys.hi - base) / 12);
        S.octave = Math.max(0, Math.min(Math.max(0, span - 1), S.octave + (k === 'x' ? 1 : -1))); drawPiano(); e.preventDefault(); return;
      }
      const i = KEYMAP.indexOf(k); if (i < 0 || e.repeat || held.has(k)) return;
      held.add(k); e.preventDefault();
      press(base + S.octave * 12 + i);
    });
    document.addEventListener('keyup', (e) => {
      const k = e.key.toLowerCase();
      if (!held.has(k)) return;
      held.delete(k); if (!held.size) release();
    });

    function setText(t) { S.text = t; $('#sd-text').value = t; S.spec = parse(t); drawAll(); ctx.save(t); }
    ctx.connBind && ctx.connBind($('#sd-conn'));

    return {
      // A bench opened, or its sound changed. `key` names the bench, for the controls kept in this browser.
      open(text, key) {
        if (key !== S.key) { S.key = key || ''; S.len = 300; S.vol = null; S.hz = 2700; S.hold = false; S.sentLen = null; restore(); }
        S.text = text || ''; S.spec = parse(S.text); drawAll();
      },
      show() { clearInterval(S.timer); S.timer = setInterval(tick, TICK); drawHead(); tick(); },
      hide() { clearInterval(S.timer); S.timer = 0; release(); },
      redrawHead: drawHead,
      state: S,
    };
  }

  window.PlumbSound = { parse, lint, mount, noteMidi, midiName, midiHz };
})();
