/* Tests for assets/gsusb.js and assets/canlink.js against tests/fake-gsusb.js. Made-up ids and messages only. */
(function () {
  'use strict';
  const G = window.GsUsb, C = window.PlumbCan, F = window.FakeGsUsb;
  G.quietMs = 0; // the tests push frames right after connect; one test puts the quiet time back
  const queue = [], results = [];
  const test = (name, fn) => queue.push({ name, fn });
  function eq(a, b, what) { const ja = JSON.stringify(a), jb = JSON.stringify(b); if (ja !== jb) throw new Error((what ? what + ': ' : '') + ja + ' !== ' + jb); }
  function ok(c, what) { if (!c) throw new Error(what || 'expected true'); }
  function throws(fn, re) { try { fn(); } catch (e) { if (re && !re.test(e.message)) throw new Error('wrong error: ' + e.message); return; } throw new Error('expected an error'); }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const ECHO = 'echo 0x123 seq 1 result 8 enum NONE|DONE|NO ok DONE cause 4 enum -|-|-|hot';
  const iface = (text) => ({ type: 'usb', parts: text.split(/\s+/), text: 'usb ' + text });

  /* Encode a small protobuf message by hand: [field, value] pairs, a value a number or a Uint8Array. */
  function pb(pairs) {
    const out = [];
    const vi = (v) => { v = v >>> 0; while (v > 0x7F) { out.push((v & 0x7F) | 0x80); v >>>= 7; } out.push(v); };
    pairs.forEach(([f, v]) => { if (v instanceof Uint8Array) { vi((f << 3) | 2); vi(v.length); v.forEach((x) => out.push(x)); } else { vi(f << 3); vi(v); } });
    return new Uint8Array(out);
  }

  /* ---- bit timing ---- */

  test('exact timing from a 40 MHz adapter clock: 1 Mbit/s and 2 Mbit/s at 80 %', () => {
    eq(G.solveBitTiming(40e6, 1e6, F.NOMINAL, 800), { prop_seg: 1, phase_seg1: 30, phase_seg2: 8, sjw: 8, brp: 1 });
    eq(G.solveBitTiming(40e6, 2e6, F.DATA, 800), { prop_seg: 1, phase_seg1: 14, phase_seg2: 4, sjw: 4, brp: 1 });
  });
  test('80 MHz: 80 tq nominal, 40 tq data', () => {
    const n = G.solveBitTiming(80e6, 1e6, F.NOMINAL, 800), d = G.solveBitTiming(80e6, 2e6, F.DATA, 800);
    eq([n.brp, n.prop_seg + n.phase_seg1, n.phase_seg2, n.sjw], [1, 63, 16, 16]);
    eq([d.brp, d.prop_seg + d.phase_seg1, d.phase_seg2, d.sjw], [1, 31, 8, 8]);
  });
  test('inexact rates are refused', () => {
    eq(G.solveBitTiming(40e6, 3e6, F.NOMINAL, 800), null);
    eq(G.solveBitTiming(40e6, 0, F.NOMINAL, 800), null);
  });
  test('timing bytes are five LE words', () => {
    const b = G.timingBytes({ prop_seg: 1, phase_seg1: 30, phase_seg2: 8, sjw: 8, brp: 1 });
    eq(Array.from(b.slice(0, 8)), [1, 0, 0, 0, 30, 0, 0, 0]); eq(Array.from(b.slice(16)), [1, 0, 0, 0]);
  });

  /* ---- host frames ---- */

  test('an FD frame decodes; a timestamp tail is ignored', () => {
    const p = new Uint8Array(48).map((_, i) => i);
    const d = F.hostFrame(0x123, p, 0);
    const tail = new Uint8Array(d.byteLength + 4); tail.set(new Uint8Array(d.buffer)); tail.fill(0xAA, d.byteLength);
    const r = G.decodeFrame(new DataView(tail.buffer), 0);
    eq([r.kind, r.frame.id, r.frame.fd, r.frame.brs, r.frame.data.length], ['frame', 0x123, true, true, 48]);
  });
  test('echoes, other channels, error frames and overflow are told apart', () => {
    const d = F.hostFrame(0x10, new Uint8Array([9]), 0);
    const echo = new DataView(d.buffer.slice(0)); echo.setUint32(0, 3, true);
    eq(G.decodeFrame(echo, 0), { kind: 'echo', echoId: 3 });
    eq(G.decodeFrame(F.hostFrame(0x10, new Uint8Array([9]), 1), 0), { kind: 'other', channel: 1 });
    const err = new DataView(d.buffer.slice(0)); err.setUint32(4, (G.CAN_ERR_FLAG | G.CAN_ERR_BUSOFF) >>> 0, true);
    eq(G.decodeFrame(err, 0).cls, G.CAN_ERR_BUSOFF);
    eq(G.describeError(G.CAN_ERR_BUSOFF | 4), 'controller+bus-off');
    const ovf = new DataView(d.buffer.slice(0)); ovf.setUint8(10, G.FLAG_OVERFLOW | G.FLAG_FD);
    eq(G.decodeFrame(ovf, 0).kind, 'overflow');
    eq(G.decodeFrame(new DataView(new ArrayBuffer(8)), 0), null);
  });

  /* ---- interface lines and queries ---- */

  test('interface line: serial, channel, bit rates, staleness', () => {
    eq(C.parseIface(iface('gsusb')), { serial: null, channel: 0, nominal: 1e6, data: 2e6, stale: 2.5, send: false });
    eq(C.parseIface(iface('gsusb AB12/1 500000/2000000 stale=800ms send=on')), { serial: 'AB12', channel: 1, nominal: 5e5, data: 2e6, stale: 0.8, send: true });
    eq(C.parseIface(iface('usbtmc 1AB1:04CE')), null);
  });
  test('queries compile; mistakes say what is wrong', () => {
    eq(C.compileQuery('can 0x123 pb 3 enum OFF|ON').names, ['OFF', 'ON']);
    eq(C.compileQuery('can 0x123 pb 20.1 ÷1000').path, [20, 1]);
    eq(C.compileQuery('can 0x123 pb 20.1 ÷1000').div, 1000);
    eq(C.compileQuery('can 0x18FF0001 age').ext, true);
    throws(() => C.compileQuery('can 123 pb 1'), /hex/);
    throws(() => C.compileQuery('can 0x123 pb x'), /field number/);
    throws(() => C.compileQuery('can 0x123 pb 1 bit'), /bit is/);
    throws(() => C.compileQuery('can 0x123 pb 1 extra'), /Can't read/);
  });
  test('lint names the target and the point or command', () => {
    const t = { name: 'BRD', iface: { type: 'usb', parts: ['gsusb'] }, telemetry: { a: { query: 'can 0x1 pb 1' }, b: { query: 'pb 1' } }, order: ['a', 'b'],
      commands: { go: { name: 'go', wire: 'can 0x321 pb 1=#seq 3={n} ' + ECHO }, bad: { name: 'bad', wire: 'can 0x321 pb 3=1 echo 0x123 seq 1 result 8 enum A|B ok B' } } };
    eq(C.lintDefs({ BRD: t }).map((x) => x.target + ' ' + x.msg.split(':')[0]), ['BRD b', 'BRD bad']);
  });

  /* ---- protobuf without a schema, through CAN FD padding ---- */

  test('fields read as unsigned, sint, bit, enum, text, hex, nested, scaled', () => {
    const inner = pb([[1, 2500]]);
    const f = C.pbPadded(pb([[1, 200], [2, 9], [3, 2], [4, new TextEncoder().encode('v1.2')], [5, (1 << 9) | 1], [20, inner]]));
    const v = (q) => C.pbValue(f, C.compileQuery('can 0x1 ' + q));
    eq([v('pb 1'), v('pb 2 sint'), v('pb 3 enum A|B|C'), v('pb 4 text'), v('pb 4 hex')], [200, -5, 'C', 'v1.2', '76312e32']);
    eq(v('pb 5 hex'), '0x00000201');
    eq([v('pb 5 bit 0'), v('pb 5 bit 9'), v('pb 5 bit 10'), v('pb 20.1 ÷1000'), v('pb 99'), v('pb 21.1'), v('pb 98 text')], [1, 1, 0, 2.5, 0, 0, '']);
  });
  test('padding: raw, trimmed, and a last real byte of 0x00', () => {
    const msg = pb([[1, 1], [4, new Uint8Array([0x61, 0x00])]]); // 08 01 22 02 61 00
    const padded = new Uint8Array(8); padded.set(msg);
    eq(Array.from(C.pbPadded(padded).get(4).bytes), [0x61, 0]);
    const plain = pb([[1, 7]]); const p2 = new Uint8Array(8); p2.set(plain);
    eq(C.pbPadded(p2).get(1).lo, 7);
    throws(() => C.pbPadded(new Uint8Array([0x22, 9, 1, 0, 0, 0, 0, 0])), /Not protobuf/);
  });
  test('commands encode with #seq and signed fields', () => {
    const f = C.encodeCommand('can 0x123 pb 1=#seq 2=0 3=4 4s=-2', 5);
    eq([f.id, C.hex(f.payload)], [0x123, '0805180420' + '03']);
    throws(() => C.encodeCommand('can 0x123 pb 3=x', 1), /Can't read field/);
    throws(() => C.encodeCommand('can 0x123 pb 4s=3000000000', 1), /out of range/);
  });
  test('command options compile: echo, confirm, stop; mistakes say what is wrong', () => {
    const c = C.compileCommand('can 0x321 pb 1=#seq 3=3 4s={n} ' + ECHO + ' confirm');
    eq([c.confirm, c.stop, c.echo.id, c.echo.seq, c.echo.result, c.echo.ok, c.echo.cause, c.echo.causes[3]], [true, false, 0x123, 1, 8, 'DONE', 4, 'hot']);
    eq(C.compileCommand('can 0x321 pb 1=#seq 3=1 stop').stop, true);
    throws(() => C.compileCommand('can 0x321 pb 1=#seq echo 0x123 seq 1 result 8 enum A|B'), /ok NAME/);
    throws(() => C.compileCommand('can 0x321 pb 1=#seq echo 0x123 seq 1 result 8 enum A|B ok C'), /isn't one of/);
    throws(() => C.compileCommand('can 0x321 pb 3=1 echo 0x123 seq 1 result 8 enum A|B ok B'), /F=#seq/);
    throws(() => C.compileCommand('can 0x321 pb 1=#seq sometimes'), /Can't read "sometimes"/);
  });

  test('paged points: [i] of a packed or repeated field, ×, ÷, invalid, when', () => {
    const page = (n, vals) => C.pbPadded(pb([[9, pb([[2, n], [3, new Uint8Array(vals)]])]]));
    const f = page(1, [10, 200, 1, 255, 1, 127]); // packed varints 10, 200, 255, 127
    const v = (q) => C.pbValue(f, C.compileQuery('can 0x1 ' + q));
    eq([v('pb 9.3[0]'), v('pb 9.3[1] ×0.5'), v('pb 9.3[2] ÷5 ×2')], [10, 100, 102]);
    throws(() => v('pb 9.3[3] invalid 127'), /reads 127, which means no valid reading/);
    throws(() => v('pb 9.3[4]'), /has 4 entries; no \[4\]/);
    const rep = C.pbPadded(pb([[9, pb([[3, 7], [3, 8], [3, 9]])]])); // not packed: one occurrence each
    eq(C.pbValue(rep, C.compileQuery('can 0x1 pb 9.3[2]')), 9);
    ok(C.pbMatches(f, C.compileQuery('can 0x1 pb 9.3[0] when 9.2=1').when), 'page 1 matches');
    ok(!C.pbMatches(f, C.compileQuery('can 0x1 pb 9.3[0] when 9.2=0').when), 'absent or other page');
    ok(C.pbMatches(C.pbPadded(pb([[1, 1]])), C.compileQuery('can 0x1 pb 1 when 9.2=0').when), 'an absent field reads 0');
    throws(() => C.compileQuery('can 0x1 pb 9.3[0] when 9.2'), /when takes a field and a value/);
    throws(() => C.compileQuery('can 0x1 pb 9.3[0] text'), /reads as a number/);
    throws(() => C.compileQuery('can 0x1 byte 2 when 9.2=1'), /when goes with pb points/);
    eq(C.pbValue(C.pbPadded(pb([[1, 4095]])), C.compileQuery('can 0x1 pb 1 invalid 4096 ×2')), 8190);
  });

  /* ---- a link against the simulated adapter ---- */

  test('connect follows the gs_usb start sequence on the vendor interface', async () => {
    const a = new F.Adapter(), l = new C.Link('BRD');
    await l.connect(C.parseIface(iface('gsusb /0')), a);
    eq(l.state, 'live');
    eq(a.controls.map((c) => c.dir + ':' + c.request + ':' + c.value + ':' + c.index),
      ['out:0:1:0', 'in:5:1:0', 'in:4:0:0', 'in:11:0:0', 'out:2:0:0', 'out:1:0:0', 'out:10:0:0', 'out:2:0:0']);
    ok(a.claimed[0] && !a.claimed[1], 'claims the vendor interface, not the DFU one');
    eq(a.timing[0].nominal.phase_seg1, 30); eq(a.timing[0].data.phase_seg1, 14);
    eq(a.controls[7].data, [1, 0, 0, 0, 0, 1, 0, 0], 'MODE start with the FD flag');
    await l.disconnect();
    eq(a.mode[0], 'reset');
  });
  test('reads: latest frame per id, age, count, staleness, not-yet', async () => {
    const a = new F.Adapter(), l = new C.Link('BRD');
    await l.connect(C.parseIface(iface('gsusb stale=0.05s')), a);
    throws(() => l.read(C.compileQuery('can 0x123 pb 1')), /No frames with id 0x123 yet/);
    a.push(0x123, pb([[1, 3]])); a.push(0x123, pb([[1, 4]])); a.push(0x456, [1, 2, 3]);
    await tick();
    eq(l.read(C.compileQuery('can 0x123 pb 1')), 4);
    eq(l.read(C.compileQuery('can 0x123 count')), 2);
    eq(l.read(C.compileQuery('can 0x456 byte 2')), 3);
    ok(l.read(C.compileQuery('can 0x123 age')) < 0.05);
    await new Promise((r) => setTimeout(r, 80));
    throws(() => l.read(C.compileQuery('can 0x123 pb 1')), /for 0\.\d s/);
    await l.disconnect();
    throws(() => l.read(C.compileQuery('can 0x123 pb 1')), /Not connected/);
  });
  test('a when point holds its page between frames, and goes stale on its own', async () => {
    const a = new F.Adapter(), l = new C.Link('BRD');
    const q0 = C.query('can 0x2A0 pb 9.3[1] when 9.2=0 ×0.01'), q1 = C.query('can 0x2A0 pb 9.3[0] when 9.2=1');
    l.prime([q0.text, q1.text, 'can 0x2A0 pb 9.2']);
    await l.connect(C.parseIface(iface('gsusb stale=0.1s')), a);
    throws(() => l.read(q0), /yet/);
    a.push(0x2A0, pb([[9, pb([[3, new Uint8Array([1, 250, 1])]])]])); await tick(); // page 0 (absent)
    a.push(0x2A0, pb([[9, pb([[2, 1], [3, new Uint8Array([77])]])]])); await tick(); // page 1
    eq([l.read(q0), l.read(q1), l.read(C.query('can 0x2A0 pb 9.2'))], [2.5, 77, 1]);
    for (let k = 0; k < 3; k++) { await new Promise((r) => setTimeout(r, 40)); a.push(0x2A0, pb([[9, pb([[2, 1], [3, new Uint8Array([78])]])]])); await tick(); }
    eq(l.read(q1), 78);
    throws(() => l.read(q0), /where 9\.2 = 0 for 0\.\d s/);
    await l.disconnect();
  });
  test('frames in the first moments after the start are dropped (a held-over burst from the adapter)', async () => {
    G.quietMs = 50;
    try {
      const a = new F.Adapter(), l = new C.Link('BRD');
      await l.connect(C.parseIface(iface('gsusb')), a);
      a.push(0x123, pb([[1, 99]])); await tick();
      throws(() => l.read(C.query('can 0x123 pb 1')), /yet/);
      await new Promise((r) => setTimeout(r, 70));
      a.push(0x123, pb([[1, 5]])); await tick();
      eq([l.read(C.query('can 0x123 pb 1')), l.read(C.query('can 0x123 count'))], [5, 1]);
      await l.disconnect();
    } finally { G.quietMs = 0; }
  });
  /* A made-up board: commands on 0x321 {seq 1, verb 3, arg 4s}, state on 0x123 {seq 1, cause 4, last 8}.
     It answers verb 9 with NO (last 2) and cause 3, and anything else with DONE (last 1). */
  async function board(ifaceText, opts) {
    opts = opts || {};
    const a = new F.Adapter(), l = new C.Link('BRD');
    await l.connect(C.parseIface(iface(ifaceText || 'gsusb send=on')), a);
    const st = { seq: opts.seq || 0 };
    a.push(0x123, pb([[1, st.seq]])); await tick();
    a.onSend = (f) => {
      if (f.id !== 0x321 || opts.silent) return;
      const m = C.pbPadded(f.data), v = (n) => (m.get(n) ? m.get(n).lo : 0);
      st.seq = v(1);
      a.push(0x123, v(3) === 9 ? pb([[1, st.seq], [4, 3], [8, 2]]) : pb([[1, st.seq], [8, 1]]));
    };
    return { a, l, st };
  }
  const go = (verb, extra) => 'can 0x321 pb 1=#seq 3=' + verb + ' ' + ECHO + (extra ? ' ' + extra : '');
  const rejects = async (p, re) => { try { await p; } catch (e) { if (re && !re.test(e.message)) throw new Error('wrong error: ' + e.message); return e; } throw new Error('expected a rejection'); };

  test('sending needs send=on and arming; nothing reaches the adapter until then', async () => {
    const { a, l } = await board('gsusb');
    await rejects(l.send(go(4)), /only listens/);
    throws(() => l.arm(true), /only listens/);
    await l.disconnect();
    const b = await board();
    await rejects(b.l.send(go(4)), /isn’t armed/);
    eq(a.sent.length + b.a.sent.length, 0, 'no OUT transfer');
    await b.l.disconnect();
  });
  test('an armed command goes out as one FD frame, seq one past the board, and returns the ok result', async () => {
    const { a, l, st } = await board('gsusb send=on', { seq: 41 });
    l.arm(true);
    eq(await l.send(go(4)), 'DONE · seq 42');
    const f = a.sent[0];
    eq([f.ep, f.id, f.ext, f.size, f.flags, C.hex(f.data)], [2, 0x321, false, 76, G.FLAG_FD | G.FLAG_BRS, '082a1804']);
    eq([st.seq, l.seq, l.sent, l.lastSend.ok], [42, 42, 1, true]);
    eq(await l.send(go(4)), 'DONE · seq 43');
    await l.disconnect();
  });
  test('a refusal fails with the result and the cause by name', async () => {
    const { l } = await board();
    l.arm(true);
    const e = await rejects(l.send(go(9)), /^NO \(cause: hot\) · seq 1$/);
    ok(e && l.lastSend.ok === false);
    await l.disconnect();
  });
  test('no echo within 1 s, or no ACK from the bus, fails and says which', async () => {
    const { a, l } = await board('gsusb send=on', { silent: true });
    l.arm(true);
    await rejects(l.send(go(4)), /no frame 0x123 echoed seq 1 within 1 s/);
    a.ack = false;
    await rejects(l.send(go(4)), /didn't put the frame on the bus/);
    await l.disconnect();
  });
  test('no state frame yet: the seq is unknown, so it refuses (a stop still goes)', async () => {
    const a = new F.Adapter(), l = new C.Link('BRD');
    await l.connect(C.parseIface(iface('gsusb send=on')), a);
    l.arm(true);
    await rejects(l.send(go(4)), /to take the board’s seq from/);
    eq(a.sent.length, 0);
    await l.disconnect();
  });
  test('confirm asks every time: no sends nothing, yes sends; with no hook nothing is confirmed', async () => {
    const { a, l } = await board();
    l.arm(true);
    await rejects(l.send(go(3, 'confirm')), /operator said no/);
    const asked = [];
    C.onConfirm(async (q) => { asked.push(q); return asked.length > 1; });
    await rejects(l.send(go(3, 'confirm')), /operator said no/);
    eq(a.sent.length, 0);
    eq(await l.send(go(3, 'confirm')), 'DONE · seq 1');
    eq([asked.length, asked[1].target, asked[1].frame], [2, 'BRD', '0x321 [08011803]']);
    C.onConfirm(async () => false);
    await l.disconnect();
  });
  test('frames joined by then go in order, each on its own echo; one confirm covers them', async () => {
    const { a, l } = await board();
    l.arm(true);
    const asked = [];
    C.onConfirm(async (q) => { asked.push(q.frame); return true; });
    eq(await l.send(go(5) + ' then ' + go(3, 'confirm')), 'DONE · seq 1, then DONE · seq 2');
    eq([asked, a.sent.map((f) => C.hex(f.data))], [['0x321 [08011805] then 0x321 [08021803]'], ['08011805', '08021803']]);
    C.onConfirm(async () => false);
    await l.disconnect();
  });
  test('a board answering on two frames counts each seq on its own', async () => {
    // A made-up board with a second command frame, 0x322, answered on 0x124 {seq 1, last 5}.
    const { a, l, st } = await board('gsusb send=on', { seq: 7 });
    const sup = { seq: 2 };
    a.push(0x124, pb([[1, sup.seq]])); await tick();
    const inner = a.onSend;
    a.onSend = (f) => {
      if (f.id === 0x322) { sup.seq = C.pbPadded(f.data).get(1).lo; a.push(0x124, pb([[1, sup.seq], [5, 1]])); return; }
      inner(f);
    };
    l.arm(true);
    const other = 'can 0x322 pb 1=#seq 2=9 echo 0x124 seq 1 result 5 enum NONE|DONE|NO ok DONE';
    eq(await l.send(other), 'DONE · seq 3');
    eq(await l.send(other), 'DONE · seq 4');
    eq(await l.send(go(4)), 'DONE · seq 8', 'the first frame still counts from its own echo');
    eq([st.seq, sup.seq], [8, 4]);
    await l.disconnect();
  });
  test('the board\'s count wins: after a restart, or a command it dropped unanswered, the next seq is one past its own', async () => {
    const { a, l, st } = await board('gsusb send=on', { seq: 6 });
    l.arm(true);
    eq(await l.send(go(4)), 'DONE · seq 7');
    st.seq = 1; a.push(0x123, pb([[1, 1]])); await tick();       // the board restarts: it publishes seq 1 again
    eq(await l.send(go(4)), 'DONE · seq 2', 'not 8');
    const inner = a.onSend; a.onSend = () => {};                    // a gatekeeper drops the next command, no echo
    await rejects(l.send(go(4)), /no frame 0x123 echoed seq 3 within 1 s/);
    a.onSend = inner;
    eq(await l.send(go(4)), 'DONE · seq 3', 'the dropped seq is used again, not 4');
    await l.disconnect();
  });
  test('the first refusal stops the frames after it', async () => {
    const { a, l } = await board();
    l.arm(true);
    await rejects(l.send(go(9) + ' then ' + go(3)), /^Frame 1 of 2: NO \(cause: hot\)/);
    eq(a.sent.length, 1);
    throws(() => C.compileCommands(go(3) + ' then can 0x321 pb 3=x'), /^Frame 2:/);
    await l.disconnect();
  });
  test('stop goes unarmed and never asks; disconnect disarms', async () => {
    const { a, l } = await board();
    C.onConfirm(async () => { throw new Error('asked'); });
    eq(await l.send(go(1, 'stop confirm')), 'DONE · seq 1');
    eq(a.sent.length, 1);
    l.arm(true); ok(l.armed);
    await l.disconnect(); ok(!l.armed, 'disarmed');
    await rejects(l.send(go(1, 'stop')), /Not connected/);
    C.onConfirm(async () => false);
  });
  test('a bus-off error frame shows on the link', async () => {
    const a = new F.Adapter(), l = new C.Link('BRD');
    await l.connect(C.parseIface(iface('gsusb')), a);
    const d = F.hostFrame(0, new Uint8Array(8), 0); d.setUint32(4, (G.CAN_ERR_FLAG | G.CAN_ERR_BUSOFF) >>> 0, true);
    a.pushRaw(d); await tick();
    eq(l.stats().bus, 'bus-off');
    await l.disconnect();
  });

  /* ---- several targets on one adapter channel (boards on one CAN network) ---- */

  const opens = (a) => a.controls.filter((c) => c.request === G.BREQ.MODE && c.dir === 'out').length;
  test('two targets on one adapter: one open, every frame to both, the channel closes with the last', async () => {
    const a = new F.Adapter(), x = new C.Link('NODE_A'), y = new C.Link('NODE_B');
    await Promise.all([x.connect(C.parseIface(iface('gsusb')), a), y.connect(C.parseIface(iface('gsusb')), a)]);
    eq([x.state, y.state], ['live', 'live']);
    eq(C.ports.length, 1, 'one port');
    eq(opens(a), 2, 'one reset and one start, not two of each');
    eq([x.sharing, y.sharing], [['NODE_B'], ['NODE_A']]);
    a.push(0x0A1, pb([[1, 7]])); a.push(0x0A2, pb([[1, 8]])); await tick();
    eq([x.read(C.query('can 0x0A1 pb 1')), y.read(C.query('can 0x0A2 pb 1'))], [7, 8]);
    await x.disconnect();
    eq([x.state, y.state, a.mode[0]], ['off', 'live', 'start'], 'the other stays on, the channel open');
    a.push(0x0A2, pb([[1, 9]])); await tick();
    eq(y.read(C.query('can 0x0A2 pb 1')), 9);
    await y.disconnect();
    eq([a.mode[0], C.ports.length], ['reset', 0]);
  });
  test('the same adapter found twice (a fresh object, same serial) is one port; another serial is another', async () => {
    const a = new F.Adapter({ serial: 'SIM7' }), again = new F.Adapter({ serial: 'SIM7' }), other = new F.Adapter({ serial: 'SIM8' });
    const x = new C.Link('NODE_A'), y = new C.Link('NODE_B'), z = new C.Link('NODE_C');
    await x.connect(C.parseIface(iface('gsusb SIM7')), a);
    await y.connect(C.parseIface(iface('gsusb SIM7')), again);
    await z.connect(C.parseIface(iface('gsusb SIM8')), other);
    eq([C.ports.length, x.sharing, z.sharing, opens(again)], [2, ['NODE_B'], [], 0]);
    await x.disconnect(); await y.disconnect(); await z.disconnect();
    eq(C.ports.length, 0);
  });
  test('a target joining an open channel must ask for its bit rates, and another channel is refused', async () => {
    const a = new F.Adapter(), x = new C.Link('NODE_A'), y = new C.Link('NODE_B'), z = new C.Link('NODE_C');
    await x.connect(C.parseIface(iface('gsusb')), a);
    await y.connect(C.parseIface(iface('gsusb 500000/2000000')), a);
    eq(y.state, 'off'); ok(/open at 1000000\/2000000 bit\/s for NODE_A/.test(y.err), y.err);
    await z.connect(C.parseIface(iface('gsusb /1')), a);
    eq(z.state, 'off'); ok(/channel 0 is open for NODE_A/.test(z.err), z.err);
    eq(x.state, 'live');
    await x.disconnect();
  });
  test('each target on a shared channel keeps its own arming and seq', async () => {
    const a = new F.Adapter(), x = new C.Link('NODE_A'), y = new C.Link('NODE_B');
    await x.connect(C.parseIface(iface('gsusb send=on')), a);
    await y.connect(C.parseIface(iface('gsusb send=on')), a);
    a.onSend = (f) => { if (f.id === 0x321) { const m = C.pbPadded(f.data); a.push(0x123, pb([[1, m.get(1).lo], [8, 1]])); } };
    a.push(0x123, pb([[1, 4]])); await tick();
    x.arm(true);
    eq(x.armed && !y.armed, true);
    await x.send(go(4));
    eq(x.seq, 5);
    eq(y.seq, 0, 'the other target sent nothing');
    await rejects(y.send(go(4)), /isn’t armed/);
    await x.disconnect(); await y.disconnect();
  });
  test('an adapter lost from USB drops every target on it, failing their waits', async () => {
    const a = new F.Adapter(), x = new C.Link('NODE_A'), y = new C.Link('NODE_B');
    await x.connect(C.parseIface(iface('gsusb send=on')), a);
    await y.connect(C.parseIface(iface('gsusb send=on')), a);
    a.push(0x123, pb([[1, 1]])); await tick();
    x.arm(true); y.arm(true);
    const px = x.send(go(4)), py = y.send(go(4)); // no answers: both wait for their echo
    await tick();
    const w = a.waiters; a.waiters = []; w.forEach((v) => v.reject(new Error('gone')));
    await rejects(px, /gone/); await rejects(py, /gone/);
    eq([x.state, y.state, C.ports.length], ['lost', 'lost', 0]);
    ok(!x.armed && !y.armed, 'disarmed');
  });

  async function run() {
    for (const t of queue) {
      try { await t.fn(); results.push({ name: t.name, ok: true }); } catch (e) { results.push({ name: t.name, ok: false, msg: e.message }); }
    }
    const failed = results.filter((r) => !r.ok);
    document.getElementById('out').innerHTML = results.map((r) => '<li class="' + (r.ok ? 'ok' : 'bad') + '">' + (r.ok ? '✓ ' : '✕ ') + r.name + (r.msg ? '<pre>' + r.msg.replace(/</g, '&lt;') + '</pre>' : '') + '</li>').join('');
    document.getElementById('sum').textContent = (results.length - failed.length) + ' of ' + results.length + ' passed';
    document.title = failed.length ? 'FAIL' : 'PASS';
  }
  run().catch((e) => { document.title = 'ERROR'; document.getElementById('sum').textContent = 'ERROR: ' + e.message; });
})();
