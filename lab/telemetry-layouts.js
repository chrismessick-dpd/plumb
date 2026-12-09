/* Plumb lab: layouts for the Telemetry and commands tab (Chris, 2026-12-08).
   One simulated bench, one recording, one plot, and one set of parts (command list and sender, telemetry list,
   point details, tiles, gauges, and sparklines); each layout only arranges them, so switching layouts keeps the
   data and the plot. Every layout is built from the target definitions text, plus small per-bench preferences
   (favorites, plotted points, pane sizes), kept under plumb.lab.layouts in this browser.
   Copied from assets/app.js: fmtQty, trimNum, parseQty, parseDefs, limitState, the ring buffers, and drawPlot
   (made an instance here, with zoom, pan, y scaling, and drop). Nothing here touches the real tool. */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const now = () => performance.now();

  /* ---------- Quantities (from app.js) ---------- */

  const BASE = ['V', 'A', 'Hz', 's', 'W', 'Ω', '°C', '%', 'baud'];
  const PREFIX = { n: 1e-9, u: 1e-6, 'µ': 1e-6, m: 1e-3, k: 1e3, M: 1e6 };
  const SCALED = ['V', 'A', 'Hz', 's', 'W', 'Ω'];
  function unitOf(u) {
    if (!u) return { unit: '', mult: 1 };
    if (BASE.includes(u)) return { unit: u, mult: 1 };
    const p = PREFIX[u[0]], rest = u.slice(1);
    if (p && SCALED.includes(rest)) return { unit: rest, mult: p };
    return null;
  }
  function parseQty(str) {
    const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(\S*)$/i.exec(String(str).trim());
    if (!m) return null;
    const u = unitOf(m[2]);
    if (!u) return { v: parseFloat(m[1]), unit: m[2] };
    return { v: parseFloat(m[1]) * u.mult, unit: u.unit };
  }
  function trimNum(x, digits) {
    let s = Number(x).toPrecision(digits || 4);
    if (s.includes('e')) return String(Number(s));
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function fmtQty(v, unit) {
    if (typeof v !== 'number') return String(v);
    if (!unit) return trimNum(v);
    if (!SCALED.includes(unit) || v === 0) return trimNum(v) + ' ' + unit;
    const a = Math.abs(v);
    const [p, d] = a >= 1e6 ? ['M', 1e6] : a >= 1e3 && unit === 'Hz' ? ['k', 1e3] : a >= 1 ? ['', 1] : a >= 1e-3 ? ['m', 1e-3] : ['µ', 1e-6];
    return trimNum(v / d) + ' ' + p + unit;
  }
  function limitState(t, v) {
    if (typeof v !== 'number' || !t) return 'none';
    if (t.red && (v < t.red[0] || v > t.red[1])) return 'red';
    if (t.yellow && (v < t.yellow[0] || v > t.yellow[1])) return 'yellow';
    return t.red || t.yellow ? 'ok' : 'none';
  }
  const GLYPH = { red: '✕ ', yellow: '▲ ' };

  /* ---------- Target definitions (parseDefs from app.js) ---------- */

  function parseRange(s) {
    const m = /^(-?[\d.]*)\.\.(-?[\d.]*)$/.exec(s);
    if (!m) return null;
    return [m[1] === '' ? -Infinity : +m[1], m[2] === '' ? Infinity : +m[2]];
  }
  function parseDefs(text) {
    const targets = {};
    let cur = null;
    text.split('\n').forEach((raw) => {
      const line = raw.replace(/\s+#.*$/, '').trim();
      if (!line || line.startsWith('#')) return;
      let m;
      if ((m = /^target\s+([A-Z][A-Z0-9_]*)\s+"([^"]*)"$/.exec(line))) cur = targets[m[1]] = { name: m[1], title: m[2], iface: null, commands: {}, telemetry: {}, order: [], corder: [] };
      else if (!cur) return;
      else if ((m = /^interface\s+(\S+)\s*(.*)$/.exec(line))) cur.iface = { type: m[1], parts: m[2].split(/\s+/), text: m[1] + ' ' + m[2] };
      else if ((m = /^command\s+([A-Za-z_]\w*)\s*(.*?)(?:\s*->\s*(\w+))?$/.exec(line))) {
        const rest = m[2], wm = /"([^"]*)"\s*$/.exec(rest);
        const specs = (wm ? rest.slice(0, wm.index) : rest).trim().split(/\s+/).filter(Boolean);
        const params = specs.map((s) => {
          const [name, spec] = s.split('=');
          if (!spec) return { name, kind: 'any' };
          if (spec.includes('|')) return { name, kind: 'choice', choices: spec.split('|') };
          const um = /^(-?[\d.]*\.\.-?[\d.]*)(\S*)$/.exec(spec);
          const r = um && parseRange(um[1]);
          return r ? { name, kind: 'range', range: r, unit: um[2] || '' } : { name, kind: 'any' };
        });
        cur.commands[m[1]] = { name: m[1], params, wire: wm ? wm[1] : '', returns: m[3] || null };
        cur.corder.push(m[1]);
      } else if ((m = /^telemetry\s+([A-Za-z_]\w*)\s+(\S+)\s+"([^"]*)"\s*(.*)$/.exec(line))) {
        const t = { name: m[1], unit: m[2] === '-' ? '' : m[2], query: m[3], yellow: null, red: null };
        (m[4].match(/(yellow|red)\s+(\S+)/g) || []).forEach((x) => { const [k, r] = x.split(/\s+/); t[k] = parseRange(r); });
        cur.telemetry[m[1]] = t; cur.order.push(m[1]);
      }
    });
    return { targets };
  }
  function ifaceLabel(i) {
    if (!i) return 'No interface';
    const p = i.parts;
    if (i.type === 'serial') return 'Serial ' + p[0] + ' · ' + p[1] + ' baud';
    if (i.type === 'lan') return 'LAN ' + p[0] + (p[1] ? ' · ' + p[1].toUpperCase() : '');
    if (i.type === 'usb' && p[0] === 'gsusb') return 'CAN · gs_usb ch ' + p[1] + ' · ' + p[2];
    return 'USB ' + p.join(' ');
  }

  /* ---------- The made-up bench: three sizes, written as definitions text ---------- */

  // Each point and command has the smallest bench it's on (1 Small, 2 Medium, 3 Large) and, for the simulation
  // only, how it moves. The UI never reads these hints: it reads the definitions text built from them.
  const TARGETS = [
    { n: 'PSU', title: 'Bench power supply', iface: 'lan 192.168.1.40:5025 scpi', lv: 1 },
    { n: 'SCOPE', title: 'Oscilloscope', iface: 'usb usbtmc 1AB1:04CE', lv: 2 },
    { n: 'LOGIC', title: 'Logic analyzer', iface: 'usb sigrok fx2lafw', lv: 2 },
    { n: 'MAIN', title: 'Main PCBA (board under test)', iface: 'serial COM7 115200 line', lv: 1 },
    { n: 'RELAY', title: 'Relay node (CAN)', iface: 'usb gsusb 0 500k/2M send=on', lv: 2 },
    { n: 'DAQ', title: 'Data logger', iface: 'lan 192.168.1.41:5025 scpi', lv: 3 }
  ];
  const PTS = [], CMDS = [];
  const pt = (lv, t, name, unit, q, o) => PTS.push(Object.assign({ lv, t, name, unit, q }, o || {}));
  const cm = (lv, t, line) => CMDS.push({ lv, t, line });
  (function build() {
    pt(1, 'PSU', 'ch1_voltage', 'V', 'MEAS:VOLT? CH1', { fn: 'psuV' });
    pt(1, 'PSU', 'ch1_current', 'A', 'MEAS:CURR? CH1', { fn: 'psuI', y: '0..0.4', r: '0..0.5' });
    pt(2, 'PSU', 'ch1_power', 'W', 'MEAS:POW? CH1', { fn: 'psuP' });
    pt(2, 'PSU', 'ch2_voltage', 'V', 'MEAS:VOLT? CH2', { nom: 5.0, noise: 0.002 });
    pt(2, 'PSU', 'ch2_current', 'A', 'MEAS:CURR? CH2', { nom: 0.012, noise: 0.0004, y: '0..0.05', r: '0..0.1' });
    pt(2, 'PSU', 'output', '-', 'OUTP?', { fn: 'psuOut' });
    cm(1, 'PSU', 'command output state=on|off "OUTP {state}"');
    cm(1, 'PSU', 'command set_voltage v=0..30V "VOLT {v}"');
    cm(1, 'PSU', 'command set_current_limit i=0..3A "CURR {i}"');
    cm(2, 'PSU', 'command select ch=1..2 "INST CH{ch}"');
    cm(2, 'PSU', 'command set_ovp v=0..33V "VOLT:PROT {v}"');
    cm(3, 'PSU', 'command recall slot=1..10 "*RCL {slot}"');
    cm(3, 'PSU', 'command save slot=1..10 "*SAV {slot}"');

    const meas = { vpp: ['V', 0.024, 0.0015, '0..0.04', '0..0.05'], freq: ['Hz', 20000, 30], mean: ['V', 1.65, 0.004], duty: ['%', 50, 0.3, '45..55', '40..60'] };
    [1, 2, 3, 4].forEach((ch) => Object.keys(meas).forEach((w, i) => {
      const lv = (ch === 1 && w === 'vpp') || (ch === 2 && w === 'freq') || (ch === 3 && w === 'mean') || (ch === 4 && w === 'duty') ? 2 : 3;
      const [u, nom, noise, y, r] = meas[w];
      pt(lv, 'SCOPE', 'ch' + ch + '_' + w, u, ':MEAS:ITEM? ' + w.toUpperCase() + ',CHAN' + ch, { nom: y ? nom * (1 + ch * 0.01) : nom * (1 + ch * 0.03 * i), noise, y, r, ex: ch === 1 && w === 'vpp' ? { every: 55, dur: 6, to: 'yellow' } : null });
    }));
    pt(2, 'SCOPE', 'trigger', '-', ':TRIG:STAT?', { vals: ['TD', 'WAIT'], cycle: 0.35 });
    pt(3, 'SCOPE', 'sample_rate', 'Hz', ':ACQ:SRAT?', { nom: 1e9, noise: 0 });
    cm(2, 'SCOPE', 'command autoscale ":AUT"');
    cm(2, 'SCOPE', 'command measure ch=1..4 what=vpp|freq|mean|duty ":MEAS:ITEM? {what},CHAN{ch}" -> value');
    cm(2, 'SCOPE', 'command run ":RUN"');
    cm(2, 'SCOPE', 'command stop ":STOP"');
    cm(3, 'SCOPE', 'command single ":SING"');
    cm(3, 'SCOPE', 'command timebase t=0.000001..10s ":TIM:SCAL {t}"');
    cm(3, 'SCOPE', 'command channel_scale ch=1..4 v=0.001..10V ":CHAN{ch}:SCAL {v}"');

    pt(2, 'LOGIC', 'uart_frames', '-', 'count uart', { count: 38 });
    pt(2, 'LOGIC', 'uart_errors', '-', 'count uart errors', { count: 0.01, y: '0..2', r: '0..10' });
    pt(2, 'LOGIC', 'i2c_naks', '-', 'count i2c nak', { count: 0.02 });
    pt(2, 'LOGIC', 'state', '-', 'state', { vals: ['ARMED'] });
    pt(3, 'LOGIC', 'spi_frames', '-', 'count spi', { count: 120 });
    pt(3, 'LOGIC', 'i2c_frames', '-', 'count i2c', { count: 64 });
    pt(3, 'LOGIC', 'capture_fill', '%', 'fill', { saw: 90, y: '0..80', r: '0..95' });
    cm(2, 'LOGIC', 'command arm proto=uart|i2c|spi rate "arm {proto} {rate}"');
    cm(2, 'LOGIC', 'command read "read" -> text');
    cm(3, 'LOGIC', 'command stop "stop"');
    cm(3, 'LOGIC', 'command set_trigger pin=0..7 edge=rise|fall "trig {pin} {edge}"');

    pt(1, 'MAIN', 'state', '-', 'status?', { fn: 'state' });
    pt(2, 'MAIN', 'fw_version', '-', 'version?', { vals: ['1.4.2'] });
    pt(2, 'MAIN', 'uptime', 's', 'status?', { fn: 'uptime' });
    pt(1, 'MAIN', 'rail_3v3', 'V', 'status?', { nom: 3.302, noise: 0.004, y: '3.2..3.4', r: '3.1..3.5', ex: { every: 45, dur: 4, to: 'yellow', dir: -1 } });
    pt(2, 'MAIN', 'rail_5v', 'V', 'status?', { nom: 5.03, noise: 0.006, y: '4.85..5.15', r: '4.75..5.25' });
    pt(2, 'MAIN', 'rail_24v', 'V', 'status?', { fn: 'rail24', y: '22.5..25.5', r: '21..27' });
    pt(2, 'MAIN', 'vref', 'V', 'status?', { nom: 2.5, noise: 0.0005, y: '2.49..2.51', r: '2.48..2.52' });
    pt(1, 'MAIN', 'temp', '°C', 'status?', { fn: 'temp', y: '0..45', r: '0..60' });
    pt(2, 'MAIN', 'temp_ambient', '°C', 'status?', { nom: 22.4, noise: 0.05, wander: 0.4 });
    pt(2, 'MAIN', 'humidity', '%', 'status?', { nom: 41, noise: 0.2, wander: 1.5 });
    pt(2, 'MAIN', 'setpoint', '°C', 'status?', { fn: 'setpoint' });
    pt(1, 'MAIN', 'relay1', '-', 'status?', { fn: 'relay', n: 0 });
    pt(2, 'MAIN', 'relay2', '-', 'status?', { fn: 'relay', n: 1 });
    pt(2, 'MAIN', 'fan_rpm', 'rpm', 'status?', { fn: 'fan', y: '0..3200', r: '0..3600' });
    pt(2, 'MAIN', 'display_brightness', '%', 'status?', { nom: 80, noise: 0 });
    pt(2, 'MAIN', 'wifi_rssi', 'dBm', 'status?', { nom: -71, noise: 1.2, wander: 3, y: '-70..0', r: '-85..0' });
    pt(2, 'MAIN', 'heap_free', 'B', 'status?', { nom: 48200, noise: 120, y: '16000..', r: '8000..' });
    pt(2, 'MAIN', 'cpu_load', '%', 'status?', { nom: 34, noise: 4, wander: 6, y: '0..80', r: '0..95' });
    pt(2, 'MAIN', 'reset_cause', '-', 'status?', { vals: ['POWER_ON'] });
    pt(2, 'MAIN', 'log_level', '-', 'status?', { vals: ['info'] });
    for (let i = 0; i < 12; i++) pt(3, 'MAIN', 'adc' + i, 'V', 'adc? ' + i, { nom: 0.4 + i * 0.21, noise: 0.003 });
    for (let z = 1; z <= 8; z++) pt(3, 'MAIN', 'zone' + z + '_temp', '°C', 'zone? ' + z, { nom: 20 + z * 0.6, noise: 0.05, wander: 0.8, y: '5..35', r: '0..40' });
    ['crc_errors', 'i2c_retries', 'watchdog_kicks', 'brownouts'].forEach((n, i) => pt(3, 'MAIN', n, '-', 'counters?', { count: [0.004, 0.05, 1, 0][i] }));
    ['ui', 'ctrl', 'net', 'log'].forEach((n, i) => pt(3, 'MAIN', 'stack_' + n, 'B', 'tasks?', { nom: [612, 1340, 288, 900][i], noise: 0, y: '256..', r: '128..' }));
    cm(1, 'MAIN', 'command relay n=1..2 state=on|off "relay {n} {state}"');
    cm(1, 'MAIN', 'command set_point t=5..35°C "setpoint {t}"');
    cm(1, 'MAIN', 'command reboot "reboot"');
    cm(2, 'MAIN', 'command fan speed=0..100% "fan {speed}"');
    cm(2, 'MAIN', 'command display b=0..100% "bright {b}"');
    cm(2, 'MAIN', 'command wifi state=on|off "wifi {state}"');
    cm(2, 'MAIN', 'command log level=error|warn|info|debug "log {level}"');
    cm(2, 'MAIN', 'command factory_reset "factory"');
    cm(3, 'MAIN', 'command adc_cal ch=0..11 "cal {ch}"');
    cm(3, 'MAIN', 'command zone_enable z=1..8 state=on|off "zone {z} {state}"');
    cm(3, 'MAIN', 'command inject fault=none|brownout|sensor_open|stuck_relay "fault {fault}"');
    cm(3, 'MAIN', 'command dump_tasks "tasks" -> text');

    pt(2, 'RELAY', 'state', '-', 'can 0x2A0 pb 0 enum OFF|STANDBY|ACTIVE|FAULT', { fn: 'rstate' });
    pt(2, 'RELAY', 'heartbeat_age', 's', 'can 0x7A0 age', { nom: 0.1, noise: 0.012, y: '0..0.5', r: '0..1.5' });
    pt(2, 'RELAY', 'board_temp', '°C', 'can 0x2A1 pb 0 ×0.5', { nom: 31, noise: 0.25, wander: 1, y: '0..40', r: '0..55', ex: { every: 80, dur: 10, to: 'yellow' } });
    pt(2, 'RELAY', 'bus_v', 'V', 'can 0x2A1 pb 1 ×0.1', { fn: 'rail24', y: '22..26', r: '20..28' });
    pt(3, 'RELAY', 'mcu_temp', '°C', 'can 0x2A1 pb 2', { nom: 36, noise: 0.3 });
    for (let c = 1; c <= 8; c++) {
      pt(c <= 4 ? 2 : 3, 'RELAY', 'coil' + c, '-', 'can 0x2A0 pb 1 bit ' + (c - 1) + ' enum OPEN|CLOSED', { fn: 'coil', n: c - 1 });
      pt(3, 'RELAY', 'coil' + c + '_current', 'A', 'can 0x2A2 pb ' + (c - 1) + ' ×0.01', { fn: 'coilI', n: c - 1, y: '0..0.12', r: '0..0.16', ex: c === 3 ? { every: 70, dur: 3, to: 'red' } : null });
      pt(3, 'RELAY', 'coil' + c + '_voltage', 'V', 'can 0x2A3 pb ' + (c - 1) + ' ×0.1', { fn: 'coilV', n: c - 1 });
    }
    cm(2, 'RELAY', 'command coil n=1..8 state=on|off "can 0x220 {n} {state}"');
    cm(2, 'RELAY', 'command all_off "can 0x220 ff 0"');
    cm(2, 'RELAY', 'command identify "can 0x221 1"');
    cm(3, 'RELAY', 'command set_heartbeat ms=100..5000 "can 0x222 {ms}"');
    cm(3, 'RELAY', 'command reset_faults "can 0x223 1"');

    for (let c = 1; c <= 16; c++) pt(3, 'DAQ', 'tc' + c, '°C', 'MEAS:TEMP? (@' + (100 + c) + ')', { nom: 21 + (c % 5) * 2.2, noise: 0.06, wander: 0.5 });
    for (let c = 1; c <= 16; c++) pt(3, 'DAQ', 'ai' + c, 'V', 'MEAS:VOLT? (@' + (200 + c) + ')', { nom: (c % 4) * 1.1 + 0.05, noise: 0.002 });
    cm(3, 'DAQ', 'command scan rate=1..100Hz "ROUT:SCAN:RATE {rate}"');
    cm(3, 'DAQ', 'command zero ch=1..16 "CAL:ZERO (@{ch})"');
    cm(3, 'DAQ', 'command configure_tc ch=1..16 type=K|J|T "CONF:TEMP TC,{type},(@{ch})"');
  })();
  const SIZES = { small: 1, medium: 2, large: 3 };
  function defsFor(size) {
    const lv = SIZES[size];
    let out = '# Smart Thermostat bench (made-up demo, ' + size + ')\n';
    TARGETS.filter((t) => t.lv <= lv).forEach((t) => {
      out += '\ntarget ' + t.n + ' "' + t.title + '"\n  interface ' + t.iface + '\n';
      CMDS.filter((c) => c.t === t.n && c.lv <= lv).forEach((c) => { out += '  ' + c.line + '\n'; });
      PTS.filter((p) => p.t === t.n && p.lv <= lv).forEach((p) => { out += '  telemetry ' + p.name + ' ' + p.unit + ' "' + p.q + '"' + (p.y ? ' yellow ' + p.y : '') + (p.r ? ' red ' + p.r : '') + '\n'; });
    });
    return out;
  }
  const HINT = {}; PTS.forEach((p, i) => { HINT[p.t + '.' + p.name] = Object.assign({ ph: (i * 0.618) % 1, per: 25 + (i * 37) % 70 }, p); });

  // A few made-up tests, so a point's details can say which tests use it.
  const SCRIPT = `test PWR-01 Powers up at 24 V
  PSU.set_current_limit 500 mA
  PSU.set_voltage 24 V
  PSU.output on
  wait until MAIN.state == "RUN" within 5 s
  check MAIN.rail_3v3 3.3 V ±3%
test PWR-02 Idle current
  check PSU.ch1_current 0 .. 120 mA
  check PSU.ch1_power 0 .. 3 W
test PWR-03 Rails under load
  RELAY.coil 1 on
  check MAIN.rail_5v 5 V ±3%
  check MAIN.rail_24v 22.5 .. 25.5 V
  check RELAY.bus_v 22 .. 26 V
test RLY-01 Relays switch
  MAIN.relay 1 on
  check MAIN.relay1 == "closed"
  MAIN.relay 2 on
  check MAIN.relay2 == "closed"
  check PSU.ch1_current 80 .. 300 mA
test RLY-02 CAN relay node answers
  wait until RELAY.state == "STANDBY" within 3 s
  check RELAY.heartbeat_age 0 .. 500 ms
  RELAY.coil 3 on
  check RELAY.coil3 == "CLOSED"
  check RELAY.coil3_current 0 .. 120 mA
test THM-01 Temperature reads
  check MAIN.temp 10 .. 45 °C
  check MAIN.temp_ambient 15 .. 30 °C
  MAIN.set_point 22 °C
  check MAIN.setpoint 22 °C ±0.5
test SIG-01 Clock and ripple
  check SCOPE.ch2_freq 20 kHz ±1%
  check SCOPE.ch1_vpp 0 .. 40 mV
  check LOGIC.uart_errors 0 .. 1`;
  function usedBy(key, isCmd) {
    const [tn, name] = key.split('.');
    const re = new RegExp('\\b' + tn + '\\.' + name + '\\b'), out = new Set();
    let test = null;
    SCRIPT.split('\n').forEach((l) => {
      const m = /^test\s+(\S+)/.exec(l); if (m) { test = m[1]; return; }
      if (!re.test(l)) return;
      const isC = !/^\s*(check|wait)\b/.test(l);
      if (isC === !!isCmd && test) out.add(test);
    });
    return [...out];
  }

  /* ---------- Simulation ---------- */

  const sim = {
    psu: { on: true, v: 24, ilim: 2 }, bootAt: now() - 400000, relays: [false, false], coils: [false, false, false, false, false, false, false, false],
    setpoint: 21, fan: 40, fault: 'none',
    powered() { return this.psu.on && this.psu.v >= 7.5; },
    state(t) { return !this.powered() ? 'OFF' : t - this.bootAt < 1200 ? 'BOOT' : 'RUN'; },
    load() { return 1.5 + this.relays.filter(Boolean).length * 0.84 + this.coils.filter(Boolean).length * 0.55 + this.fan * 0.004; }
  };
  const EPOCH = 1e8 + Date.now() % 1e7;
  const noise = (s) => (Math.random() + Math.random() + Math.random() - 1.5) * s;
  const FN = {
    psuV: (t) => (sim.psu.on ? sim.psu.v - FN.psuI(t) * 0.05 + noise(0.002) : 0),
    psuI: (t) => (!sim.psu.on || sim.psu.v <= 0 ? 0 : Math.min(sim.psu.ilim, (sim.state(t) === 'BOOT' ? 2.6 : sim.load() * (1 + 0.025 * Math.sin(t / 7000) + 0.01 * Math.sin(t / 1300))) / sim.psu.v + noise(0.0003))),
    psuP: (t) => FN.psuV(t) * FN.psuI(t),
    psuOut: () => (sim.psu.on ? 'ON' : 'OFF'),
    state: (t) => sim.state(t),
    uptime: (t) => Math.max(0, (t - sim.bootAt) / 1000),
    rail24: (t) => (sim.powered() ? sim.psu.v - 0.35 - sim.load() * 0.04 + noise(0.02) : 0),
    temp: (t) => 24 + Math.min(12, (t - sim.bootAt) / 1000 * 0.05) + sim.relays.filter(Boolean).length * 1.5 + 0.35 * Math.sin(t / 23000) + noise(0.03),
    setpoint: () => sim.setpoint,
    relay: (t, h) => (sim.relays[h.n] && !(sim.fault === 'stuck_relay' && h.n === 1) ? 'closed' : 'open'),
    fan: () => sim.fan * 30 + noise(12),
    rstate: () => (sim.fault === 'stuck_relay' ? 'FAULT' : sim.coils.some(Boolean) ? 'ACTIVE' : 'STANDBY'),
    coil: (t, h) => (sim.coils[h.n] ? 'CLOSED' : 'OPEN'),
    coilI: (t, h) => (sim.coils[h.n] ? 0.085 + h.n * 0.002 + noise(0.002) : Math.abs(noise(0.0004))),
    coilV: (t, h) => (sim.coils[h.n] ? FN.rail24(t) - 0.6 + noise(0.03) : Math.abs(noise(0.01)))
  };
  function simRead(key, t) {
    const h = HINT[key]; if (!h) throw new Error('No such point');
    const tg = h.t;
    if ((tg === 'MAIN' || tg === 'RELAY') && sim.state(t) === 'OFF') throw new Error(tg + ' didn’t answer within 500 ms');
    let v;
    const ts = (t + EPOCH) / 1000; // seconds, never negative, and not the same phase on every reload
    if (h.fn) v = FN[h.fn](t, h);
    else if (h.vals) return h.vals[h.cycle ? Math.floor(ts / h.cycle + h.ph * 7) % h.vals.length : 0];
    else if (h.count != null) return Math.floor(h.count * (ts % 86400) + h.ph * 40);
    else if (h.saw) v = ((ts / 40 + h.ph) % 1) * h.saw;
    else {
      const w = h.wander != null ? h.wander : Math.abs(h.nom) * 0.003;
      v = h.nom + w * Math.sin(2 * Math.PI * (ts / h.per + h.ph)) + noise(h.noise != null ? h.noise : Math.abs(h.nom) * 0.002);
    }
    if (h.ex) { // now and then the point strays past a limit, so the severities show
      const ph = (ts + h.ph * h.ex.every) % h.ex.every;
      if (ph < h.ex.dur) {
        const y = parseRange(h.y), r = parseRange(h.r), dir = h.ex.dir || 1;
        const goal = h.ex.to === 'red' ? (dir > 0 ? r[1] * 1.12 : r[0] - Math.abs(r[0]) * 0.02) : (dir > 0 ? (y[1] + r[1]) / 2 : (y[0] + r[0]) / 2);
        const k = Math.sin(Math.PI * ph / h.ex.dur);
        v = v + (goal - v) * Math.min(1, k * 1.6);
      }
    }
    return v;
  }
  function simCommand(tn, name, vals) {
    const n = (x) => +x;
    if (tn === 'PSU') {
      if (name === 'output') { const was = sim.powered(); sim.psu.on = vals.state === 'on'; if (!was && sim.powered()) sim.bootAt = now(); }
      if (name === 'set_voltage') { const was = sim.powered(); sim.psu.v = n(vals.v); if (!was && sim.powered()) sim.bootAt = now(); }
      if (name === 'set_current_limit') sim.psu.ilim = n(vals.i);
      return 'OK';
    }
    if (tn === 'MAIN' || tn === 'RELAY') { if (sim.state(now()) === 'OFF') throw new Error(tn + ' didn’t answer within 500 ms'); }
    if (tn === 'MAIN') {
      if (name === 'relay') sim.relays[n(vals.n) - 1] = vals.state === 'on';
      if (name === 'set_point') sim.setpoint = n(vals.t);
      if (name === 'reboot') sim.bootAt = now();
      if (name === 'fan') sim.fan = n(vals.speed);
      if (name === 'inject') sim.fault = vals.fault;
      if (name === 'dump_tasks') return 'ui 612 B free\nctrl 1340 B free\nnet 288 B free\nlog 900 B free';
      return 'OK';
    }
    if (tn === 'RELAY') {
      if (name === 'coil') sim.coils[n(vals.n) - 1] = vals.state === 'on';
      if (name === 'all_off') sim.coils.fill(false);
      return 'sent';
    }
    if (tn === 'SCOPE' && name === 'measure') { const k = 'SCOPE.ch' + vals.ch + '_' + vals.what; return HINT[k] ? simRead(k, now()) : 0.0242; }
    if (tn === 'LOGIC' && name === 'read') return '12.004 ms  RX  "rails ok 3V3=3.30"\n12.910 ms  RX  "self-test OK"';
    return 'OK';
  }

  /* ---------- Recording: a ring buffer per point (from app.js) ---------- */

  const RATE = 10, RING = 6000; // 10 minutes at 10 Hz
  function ring() { return { t: new Float64Array(RING), v: new Float32Array(RING), head: 0, len: 0, dict: [], text: false }; }
  function ringPush(r, t, v) {
    let x = v;
    if (typeof v === 'string') { r.text = true; x = r.dict.indexOf(v); if (x < 0) { r.dict.push(v); x = r.dict.length - 1; } }
    else if (v == null || typeof v !== 'number') x = NaN;
    r.t[r.head] = t; r.v[r.head] = x; r.head = (r.head + 1) % RING; if (r.len < RING) r.len++;
  }
  const ringAt = (r, i) => (r.head - r.len + i + RING) % RING;
  function ringFirstAfter(r, t) {
    let lo = 0, hi = r.len;
    while (lo < hi) { const m = (lo + hi) >> 1; if (r.t[ringAt(r, m)] < t) lo = m + 1; else hi = m; }
    return lo;
  }
  const RINGS = {}, ERR = {};
  function sampleAll(t) {
    Object.keys(HINT).forEach((key) => {
      let v; try { v = simRead(key, t); delete ERR[key]; } catch (e) { v = null; ERR[key] = e.message; }
      ringPush(RINGS[key] = RINGS[key] || ring(), t, v);
    });
  }
  { const t1 = now(); for (let t = t1 - 180000; t < t1; t += 1000 / RATE) sampleAll(t); } // three minutes of history
  setInterval(() => { sampleAll(now()); P.dirty = true; }, 1000 / RATE);
  function lastVal(key) {
    const r = RINGS[key]; if (!r || !r.len) return undefined;
    const v = r.v[ringAt(r, r.len - 1)];
    return isNaN(v) ? null : r.text ? r.dict[v] : v;
  }

  /* ---------- State and preferences ---------- */

  const PREF_KEY = 'plumb.lab.layouts';
  let PREF = {}; try { PREF = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (e) { PREF = {}; }
  const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(PREF)); } catch (e) { /* storage off */ } };
  const S = { layout: 'two', size: 'medium', defs: null, sel: null, tq: '', cq: '', cmdVals: {}, sent: {}, sheet: false, drawer: innerWidth > 900, dashCmds: true };
  const DEFAULT_FAVS = ['PSU.ch1_voltage', 'PSU.ch1_current', 'MAIN.state', 'MAIN.rail_3v3', 'MAIN.temp', 'RELAY.state', 'RELAY.board_temp', 'MAIN.cpu_load'];
  const DEFAULT_PLOT = ['PSU.ch1_current', 'MAIN.rail_3v3', 'MAIN.temp', 'MAIN.state'];
  function bench() {
    PREF.bench = PREF.bench || {};
    return (PREF.bench[S.size] = PREF.bench[S.size] || {});
  }
  const has = (key) => { const [tn, k] = key.split('.'); const tg = S.defs.targets[tn]; return !!(tg && tg.telemetry[k]); };
  const tlm = (key) => { const [tn, k] = key.split('.'); const tg = S.defs.targets[tn]; return tg && tg.telemetry[k]; };
  const favs = () => (bench().favs || DEFAULT_FAVS).filter(has);

  /* ---------- Parts: values, sparklines, gauges ---------- */

  function valText(key) {
    const t = tlm(key), v = lastVal(key);
    if (v === undefined) return { txt: '–', st: 'none' };
    if (v === null) return { txt: 'no answer', st: 'none', err: true };
    const st = limitState(t, v);
    return { txt: (GLYPH[st] || '') + (typeof v === 'number' ? fmtQty(v, t.unit) : v), st };
  }
  const liveSpan = (key, cls) => '<span class="' + (cls || 'lt-v') + '" data-live="' + key + '">–</span>';
  const spark = (key, w, h) => '<canvas class="lt-spark" data-spark="' + key + '" width="' + (w || 64) + '" height="' + (h || 18) + '" style="width:' + (w || 64) + 'px;height:' + (h || 18) + 'px"></canvas>';
  const CSS = () => { const c = getComputedStyle(document.documentElement); const g = (n) => c.getPropertyValue(n).trim(); return { text: g('--text'), text2: g('--text-2'), text3: g('--text-3'), hair: g('--hair'), hair2: g('--hair-2'), warn: g('--warn'), issue: g('--issue'), accent: g('--accent'), pass: g('--pass'), mono: g('--mono') }; };
  let C = null;
  function drawSpark(cv) {
    const key = cv.dataset.spark, r = RINGS[key], t = tlm(key); if (!r || !t) return;
    // The CSS size, kept apart from the backing store (setting cv.width rewrites the width attribute).
    if (!cv.dataset.w) { cv.dataset.w = cv.getAttribute('width'); cv.dataset.h = cv.getAttribute('height'); }
    const w = +cv.dataset.w, h = +cv.dataset.h, dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const end = now(), span = 60000, start = end - span;
    const i0 = ringFirstAfter(r, start);
    if (r.text) { // a strip: each value its own shade, a tick where it changes
      let last = null, x0 = 0;
      for (let i = i0; i <= r.len; i++) {
        const j = i < r.len ? ringAt(r, i) : -1, v = j >= 0 ? r.v[j] : NaN, x = j >= 0 ? (r.t[j] - start) / span * w : w;
        if (i === r.len || v !== last) {
          if (last != null && !isNaN(last)) { g.fillStyle = C.accent; g.globalAlpha = 0.15 + 0.22 * (last % 3); g.fillRect(x0, 3, x - x0, h - 6); g.globalAlpha = 1; g.fillStyle = C.text3; g.fillRect(x0, 3, 1, h - 6); }
          last = v; x0 = x;
        }
      }
      return;
    }
    let mn = Infinity, mx = -Infinity;
    for (let i = i0; i < r.len; i++) { const v = r.v[ringAt(r, i)]; if (!isNaN(v)) { if (v < mn) mn = v; if (v > mx) mx = v; } }
    if (mn === Infinity) return;
    if (mx - mn < Math.abs(mx) * 1e-4 + 1e-9) { mn -= 1; mx += 1; }
    const yOf = (v) => h - 2 - (v - mn) / (mx - mn) * (h - 4);
    // A limit inside the range: a short dashed line, yellow dotted and red dashed, as on the plot.
    [['yellow', C.warn, [1, 2]], ['red', C.issue, [4, 2]]].forEach(([k, col, d]) => { (t[k] || []).forEach((v) => { if (isFinite(v) && v > mn && v < mx) { g.save(); g.strokeStyle = col; g.setLineDash(d); g.beginPath(); g.moveTo(0, yOf(v)); g.lineTo(w, yOf(v)); g.stroke(); g.restore(); } }); });
    g.strokeStyle = C.text2; g.lineWidth = 1.2; g.beginPath();
    let first = true, col = -1, sum = 0, n = 0;
    const flush = () => { if (n) { const y = yOf(sum / n); if (first) { g.moveTo(col, y); first = false; } else g.lineTo(col, y); } };
    for (let i = i0; i < r.len; i++) { const j = ringAt(r, i), v = r.v[j]; if (isNaN(v)) continue; const c = Math.round((r.t[j] - start) / span * w); if (c !== col) { flush(); col = c; sum = 0; n = 0; } sum += v; n++; }
    flush(); g.stroke();
    const lv = lastVal(key);
    if (typeof lv === 'number') { const st = limitState(t, lv); g.fillStyle = st === 'red' ? C.issue : st === 'yellow' ? C.warn : C.text; g.beginPath(); g.arc(w - 2, yOf(lv), 2, 0, 7); g.fill(); }
  }
  // A gauge: the scale between the red limits, with hatched bands for yellow (dotted) and red (striped) beyond them,
  // and a marker at the value. Points without limits get none.
  function gaugeSpan(t) {
    const lo = [t.red && t.red[0], t.yellow && t.yellow[0]].filter((x) => x != null && isFinite(x));
    const hi = [t.red && t.red[1], t.yellow && t.yellow[1]].filter((x) => x != null && isFinite(x));
    if (!lo.length && !hi.length) return null;
    let a = lo.length ? Math.min(...lo) : null, b = hi.length ? Math.max(...hi) : null;
    if (a == null) a = Math.min(0, b * 0.5); if (b == null) b = a + Math.abs(a) * 2 + 1;
    const m = (b - a) * 0.12;
    return [a === 0 ? 0 : a - m, b + m];
  }
  function gaugeHtml(key, mini) {
    const t = tlm(key), sp = t && gaugeSpan(t); if (!sp) return '';
    const [a, b] = sp, pc = (v) => Math.max(0, Math.min(100, (v - a) / (b - a) * 100));
    const band = (x0, x1, cls) => (x1 > x0 ? '<i class="' + cls + '" style="left:' + pc(x0) + '%;width:' + (pc(x1) - pc(x0)) + '%"></i>' : '');
    const r = t.red || [-Infinity, Infinity], y = t.yellow || r;
    const r0 = Math.max(a, isFinite(r[0]) ? r[0] : a), r1 = Math.min(b, isFinite(r[1]) ? r[1] : b), y0 = Math.max(a, isFinite(y[0]) ? y[0] : a), y1 = Math.min(b, isFinite(y[1]) ? y[1] : b);
    return '<div class="lt-gauge' + (mini ? ' mini' : '') + '" title="' + esc(limText(t)) + '">' + band(a, r0, 'g-red') + band(r0, y0, 'g-yel') + band(y0, y1, 'g-ok') + band(y1, r1, 'g-yel') + band(r1, b, 'g-red') +
      '<b data-gauge="' + key + '" data-a="' + a + '" data-b="' + b + '"></b></div>' + (mini ? '' :
      '<div class="lt-gauge-ends"><span>' + fmtQty(a, t.unit) + '</span><span>' + fmtQty(b, t.unit) + '</span></div>');
  }
  function limText(t) {
    const f = (r) => (r ? (isFinite(r[0]) ? fmtQty(r[0], t.unit) : '−∞') + ' to ' + (isFinite(r[1]) ? fmtQty(r[1], t.unit) : '∞') : 'none');
    return 'Yellow ' + f(t.yellow) + ' · Red ' + f(t.red);
  }

  function tick() { // the live values, gauges, and the sparklines on screen
    $$('[data-live]').forEach((el) => {
      const v = valText(el.dataset.live);
      el.textContent = v.txt;
      el.classList.toggle('st-red', v.st === 'red'); el.classList.toggle('st-yellow', v.st === 'yellow'); el.classList.toggle('lt-err', !!v.err);
      const row = el.closest('[data-row]'); if (row) row.dataset.st = v.st;
    });
    $$('[data-gauge]').forEach((el) => {
      const v = lastVal(el.dataset.gauge); el.hidden = typeof v !== 'number'; if (el.hidden) return;
      const a = +el.dataset.a, b = +el.dataset.b; el.style.left = Math.max(0, Math.min(100, (v - a) / (b - a) * 100)) + '%';
    });
    SPARKS.forEach((cv) => { if (cv.isConnected) drawSpark(cv); else SPARKS.delete(cv); });
    const d = $('[data-stats]'); if (d && S.sel && S.sel.k === 't') d.innerHTML = statsHtml(S.sel.key);
  }
  const SPARKS = new Set();
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { SPARKS.add(e.target); drawSpark(e.target); } else SPARKS.delete(e.target); }));
  function watchSparks(root) { $$('canvas[data-spark]', root).forEach((cv) => io.observe(cv)); }

  /* ---------- Parts: lists and details ---------- */

  const hit = (q) => { q = (q || '').trim().toLowerCase(); return (s) => !q || s.toLowerCase().includes(q); };
  function groupHead(tg, extra) {
    const err = tg.order.some((k) => ERR[tg.name + '.' + k]);
    return '<div class="lt-gh"><b>' + esc(tg.name) + '</b><span>' + esc(tg.title) + '</span>' + (extra || '') + '<span class="lt-ifc">' + esc(ifaceLabel(tg.iface)) + (err ? ' · <span class="lt-err">not answering</span>' : '') + '</span></div>';
  }
  // The telemetry list. opts: spark (a sparkline column), dense (no group subtitles), max (rows a group shows before
  // "Show all"), only (a set of keys).
  function tlmListHtml(opts) {
    opts = opts || {};
    const f = hit(opts.noFilter ? '' : S.tq), fv = favs(), plotted = P.plotted;
    let h = '';
    Object.values(S.defs.targets).forEach((tg) => {
      if (opts.only && tg.name !== opts.only) return;
      let ks = tg.order.filter((k) => f(tg.name + '.' + k) || f(tg.title));
      if (!ks.length) return;
      const more = opts.max && !(S.tq && !opts.noFilter) && !(S.open || {})[tg.name] && ks.length > opts.max ? ks.length - opts.max : 0;
      if (more) ks = ks.slice(0, opts.max);
      h += '<div class="lt-group">' + (opts.noHead ? '' : groupHead(tg, opts.headExtra ? opts.headExtra(tg) : '')) + ks.map((k) => {
        const key = tg.name + '.' + k, t = tg.telemetry[k], sel = S.sel && S.sel.k === 't' && S.sel.key === key;
        return '<div class="lt-row' + (sel ? ' sel' : '') + '" data-row data-sel-t="' + key + '" draggable="true" data-drag="' + key + '" title="' + esc(key + (t.unit ? ' · ' + t.unit : '') + ' · drag onto the plot') + '">' +
          '<input type="checkbox" data-plot="' + key + '"' + (plotted.includes(key) ? ' checked' : '') + ' title="Plot ' + key + '">' +
          '<button class="lt-star' + (fv.includes(key) ? ' on' : '') + '" data-fav="' + key + '" title="' + (fv.includes(key) ? 'Remove from favorites' : 'Favorite: show as a tile') + '">' + (fv.includes(key) ? '★' : '☆') + '</button>' +
          '<span class="lt-n">' + esc(k) + '</span>' + (opts.spark ? spark(key) : '') + liveSpan(key) + '</div>';
      }).join('') + (more ? '<button class="lt-more" data-open-group="' + tg.name + '">Show all ' + tg.order.length + '</button>' : '') + '</div>';
    });
    return h || '<p class="lt-none">' + (opts.only ? 'No telemetry.' : 'No telemetry matches.') + '</p>';
  }
  function sig(c) { return c.params.map((p) => (p.kind === 'choice' ? p.choices.join('|') : p.kind === 'range' ? p.name + (p.unit ? ' (' + p.unit + ')' : '') : p.name)).join(' '); }
  function cmdListHtml(opts) {
    opts = opts || {};
    const f = hit(S.cq);
    let h = '';
    Object.values(S.defs.targets).forEach((tg) => {
      const cs = tg.corder.filter((n) => f(tg.name + '.' + n) || f(tg.title));
      if (!cs.length) return;
      h += '<div class="lt-group">' + groupHead(tg) + (opts.quick && !S.cq ? quickHtml(tg) : '') + cs.map((n) => {
        const key = tg.name + '.' + n, c = tg.commands[n], sel = S.sel && S.sel.k === 'c' && S.sel.key === key;
        return '<div class="lt-row cmd' + (sel ? ' sel' : '') + '" data-sel-c="' + key + '"><span class="lt-ic">›</span><span class="lt-n">' + esc(n) + '</span><span class="lt-sig">' + esc(sig(c)) + '</span></div>';
      }).join('') + '</div>';
    });
    return h || '<p class="lt-none">No command matches.</p>';
  }
  const usedHtml = (u) => (u.length ? u.map((x) => '<span class="tb-req">' + esc(x) + '</span>').join(' ') : '<span class="tb-dim">no test yet</span>');
  function cmdHtml(key) {
    const [tn, n] = key.split('.'), tg = S.defs.targets[tn], c = tg && tg.commands[n];
    if (!c) return '';
    const vals = S.cmdVals[key] || {};
    const input = (p) => {
      const v = vals[p.name];
      if (p.kind === 'choice') {
        if (p.choices.length <= 4) return '<span class="seg lt-seg" data-cp="' + p.name + '" data-v="' + esc(v || p.choices[0]) + '">' + p.choices.map((x) => '<button data-cv="' + esc(x) + '" class="' + ((v || p.choices[0]) === x ? 'on' : '') + '">' + esc(x) + '</button>').join('') + '</span>';
        return '<select class="tb-select" data-cp="' + p.name + '">' + p.choices.map((x) => '<option' + (x === v ? ' selected' : '') + '>' + esc(x) + '</option>').join('') + '</select>';
      }
      const def = p.kind === 'range' ? (isFinite(p.range[0]) ? p.range[0] : 0) + (p.unit ? ' ' + p.unit : '') : '';
      return '<input class="tb-pin" data-cp="' + p.name + '" value="' + esc(v != null ? v : def) + '"' + (p.kind === 'range' ? ' title="' + esc(p.range[0] + ' to ' + p.range[1] + ' ' + p.unit) + '"' : '') + '>';
    };
    return '<div class="lt-dh"><span class="tb-kind">' + esc(tn) + ' · command</span><b>' + esc(n) + '</b></div>' +
      '<table class="tb-dt lt-dt"><tbody>' +
      c.params.map((p) => '<tr><td>' + esc(p.name) + '<div class="lt-rng">' + (p.kind === 'range' ? esc(trimNum(p.range[0]) + ' to ' + trimNum(p.range[1]) + (p.unit ? ' ' + p.unit : '')) : p.kind === 'any' ? 'any text' : '') + '</div></td><td>' + input(p) + '</td></tr>').join('') +
      (c.returns ? '<tr><td>Returns</td><td>' + esc(c.returns) + '</td></tr>' : '') +
      '<tr><td>On the wire</td><td><code data-wire></code></td></tr>' +
      '<tr><td>As a step</td><td><code data-step></code></td></tr>' +
      '<tr><td>Used by</td><td>' + usedHtml(usedBy(key, true)) + '</td></tr></tbody></table>' +
      '<div class="tb-dsend"><button class="btn btn-primary" data-send="' + key + '">Send</button><span class="tb-sent' + (S.sent[key] && S.sent[key][1] ? ' bad' : '') + '" data-sent>' + esc(S.sent[key] ? S.sent[key][0] : '') + '</span></div>';
  }
  function statsHtml(key) {
    const t = tlm(key), r = RINGS[key]; if (!t || !r) return '';
    const span = P.win * 1000, end = P.end || now(), i0 = ringFirstAfter(r, end - span);
    if (r.text) {
      let ch = 0, last = null; for (let i = i0; i < r.len; i++) { const v = r.v[ringAt(r, i)]; if (last != null && v !== last) ch++; last = v; }
      return 'Last ' + winText(P.win) + ': ' + ch + ' change' + (ch === 1 ? '' : 's') + ' · values seen ' + r.dict.map(esc).join(', ');
    }
    let mn = Infinity, mx = -Infinity, sum = 0, n = 0;
    for (let i = i0; i < r.len; i++) { const j = ringAt(r, i); if (r.t[j] > end) break; const v = r.v[j]; if (isNaN(v)) continue; mn = Math.min(mn, v); mx = Math.max(mx, v); sum += v; n++; }
    return n ? 'Last ' + winText(P.win) + ': min ' + fmtQty(mn, t.unit) + ' · mean ' + fmtQty(sum / n, t.unit) + ' · max ' + fmtQty(mx, t.unit) + ' <span class="tb-dim">(' + n + ')</span>' : 'No samples yet';
  }
  function pointHtml(key) {
    const t = tlm(key), [tn, k] = key.split('.'), tg = S.defs.targets[tn]; if (!t) return '';
    const on = P.plotted.includes(key), fav = favs().includes(key);
    const lim = (r) => (r ? (isFinite(r[0]) ? fmtQty(r[0], t.unit) : '−∞') + ' to ' + (isFinite(r[1]) ? fmtQty(r[1], t.unit) : '∞') : '–');
    const sugg = t.red || t.yellow ? 'check ' + key + ' ' + (isFinite((t.yellow || t.red)[0]) ? fmtQty((t.yellow || t.red)[0], t.unit) : '') + ' .. ' + (isFinite((t.yellow || t.red)[1]) ? fmtQty((t.yellow || t.red)[1], t.unit) : '') : t.unit ? 'check ' + key + ' … ' + t.unit : 'check ' + key + ' == "…"';
    return '<div class="lt-dh"><span class="tb-kind">' + esc(tn) + ' · telemetry</span><b>' + esc(k) + '</b>' + liveSpan(key, 'lt-big') + '</div>' +
      (gaugeHtml(key) ? '<div class="lt-dgauge">' + gaugeHtml(key) + '</div>' : '') +
      '<div class="lt-dspark"><span class="tb-dim">Last minute</span>' + spark(key, 240, 36) + '</div>' +
      '<table class="tb-dt lt-dt"><tbody>' +
      '<tr><td>Read with</td><td><code>' + esc(t.query) + '</code><div class="tb-dim">' + esc(ifaceLabel(tg.iface)) + '</div></td></tr>' +
      '<tr><td>Unit</td><td>' + esc(t.unit || 'none (text)') + '</td></tr>' +
      (t.yellow || t.red ? '<tr><td><i class="tb-lim st-yellow">▲</i> Yellow</td><td>' + lim(t.yellow) + '</td></tr><tr><td><i class="tb-lim st-red">✕</i> Red</td><td>' + lim(t.red) + '</td></tr>' : '<tr><td>Limits</td><td class="tb-dim">none</td></tr>') +
      '<tr><td>Stats</td><td data-stats>' + statsHtml(key) + '</td></tr>' +
      (ERR[key] ? '<tr><td>Last error</td><td class="lt-err">' + esc(ERR[key]) + '</td></tr>' : '') +
      '<tr><td>Used by</td><td>' + usedHtml(usedBy(key, false)) + '</td></tr>' +
      '<tr><td>As a step</td><td><code>' + esc(sugg) + '</code></td></tr></tbody></table>' +
      '<div class="tb-dsend"><button class="btn ' + (on ? '' : 'btn-primary') + '" data-plot-btn="' + key + '">' + (on ? 'Remove from plot' : 'Plot') + '</button>' +
      (on ? '<button class="btn" data-own-lane="' + key + '">Own lane</button>' : '') +
      '<button class="btn btn-plain" data-fav="' + key + '">' + (fav ? '★ Unfavorite' : '☆ Favorite') + '</button></div>';
  }
  function detailsHtml(empty) {
    if (S.sel && S.sel.k === 't' && has(S.sel.key)) return pointHtml(S.sel.key);
    if (S.sel && S.sel.k === 'c') { const h = cmdHtml(S.sel.key); if (h) return h; }
    return '<p class="lt-none">' + (empty || 'Click a point for its limits, query, stats, and tests, or a command to fill in and send it.') + '</p>';
  }
  function cmdPreview(box) {
    if (!S.sel || S.sel.k !== 'c') return;
    const [tn, n] = S.sel.key.split('.'), c = S.defs.targets[tn].commands[n], vals = cmdArgs(box, c);
    const w = $('[data-wire]', box), st = $('[data-step]', box);
    if (w) w.textContent = c.wire ? c.wire.replace(/\{(\w+)\}/g, (m, k) => (vals.wire[k] != null ? vals.wire[k] : m)) : '(no text: ' + n + ')';
    if (st) st.textContent = S.sel.key + (vals.text.length ? ' ' + vals.text.join(' ') : '');
  }
  function cmdArgs(box, c) {
    const wire = {}, text = [], raw = {};
    c.params.forEach((p) => {
      const el = $('[data-cp="' + p.name + '"]', box); const v = el ? (el.dataset.v != null && el.tagName === 'SPAN' ? el.dataset.v : el.value).trim() : '';
      raw[p.name] = v; text.push(p.kind !== 'range' && /\s/.test(v) ? '"' + v + '"' : v);
      const q = p.kind === 'range' && parseQty(v); wire[p.name] = q ? trimNum(q.v, 6) : v;
    });
    return { wire, text, raw };
  }
  function send(key, box, fixed) {
    const [tn, n] = key.split('.'), c = S.defs.targets[tn].commands[n];
    let args;
    try {
      const raw = fixed || cmdArgs(box, c).raw;
      args = {};
      c.params.forEach((p) => {
        const v = String(raw[p.name] == null ? '' : raw[p.name]).trim();
        if (p.kind === 'range') {
          const q = parseQty(v.includes(' ') || !p.unit || /[a-zA-Z°%]$/.test(v) ? v : v + ' ' + p.unit);
          if (!q || isNaN(q.v)) throw new Error(p.name + ': type a number' + (p.unit ? ' in ' + p.unit : ''));
          if (q.v < p.range[0] || q.v > p.range[1]) throw new Error(p.name + ' must be ' + trimNum(p.range[0]) + ' to ' + trimNum(p.range[1]) + (p.unit ? ' ' + p.unit : ''));
          args[p.name] = q.v;
        } else if (p.kind === 'choice' && !p.choices.includes(v)) throw new Error(p.name + ': pick one of ' + p.choices.join(', '));
        else args[p.name] = v;
      });
      const r = simCommand(tn, n, args);
      const text = key + (c.params.length ? ' ' + c.params.map((p) => raw[p.name]).join(' ') : '');
      S.sent[key] = ['Sent ' + text + (r != null && r !== '' ? ' → ' + (typeof r === 'number' ? fmtQty(r, '') : String(r).split('\n')[0] + (String(r).includes('\n') ? ' …' : '')) : ''), false];
      P.marks.push({ t: now(), label: text });
    } catch (e) { S.sent[key] = [e.message, true]; }
    $$('[data-sent]').forEach((el) => { if (el.closest('[data-details]') && S.sel && S.sel.key === key) { el.textContent = S.sent[key][0]; el.classList.toggle('bad', S.sent[key][1]); } });
    flash(S.sent[key][0], S.sent[key][1]);
    P.dirty = true;
  }
  function flash(msg, bad) {
    const el = document.createElement('div'); el.className = 'toast lt-toast' + (bad ? ' bad' : ''); el.textContent = msg;
    document.body.appendChild(el); setTimeout(() => el.remove(), 2600);
  }

  // Quick controls for a target card: a command with no parameters is a button; one with a single short choice is
  // a button per choice; one indexed command (n=1..8 state=on|off) is a row of toggles; anything else opens the
  // sender. Nothing per target: it's all read from the command's parameters.
  function quickHtml(tg) {
    return '<div class="lt-quick">' + tg.corder.map((n) => {
      const c = tg.commands[n], key = tg.name + '.' + n, ps = c.params;
      if (!ps.length) return '<button class="btn lt-q" data-quick="' + key + '" data-args="{}">' + esc(n) + '</button>';
      if (ps.length === 1 && ps[0].kind === 'choice' && ps[0].choices.length <= 3) return '<span class="lt-qg"><span>' + esc(n) + '</span>' + ps[0].choices.map((x) => '<button class="btn lt-q" data-quick="' + key + '" data-args="' + esc(JSON.stringify({ [ps[0].name]: x })) + '">' + esc(x) + '</button>').join('') + '</span>';
      if (ps.length === 2 && ps[0].kind === 'range' && ps[0].range[1] - ps[0].range[0] <= 7 && Number.isInteger(ps[0].range[0]) && ps[1].kind === 'choice' && ps[1].choices.length === 2) {
        const idx = []; for (let i = ps[0].range[0]; i <= ps[0].range[1]; i++) idx.push(i);
        return '<span class="lt-qg"><span>' + esc(n) + '</span>' + idx.map((i) => '<button class="btn lt-q lt-qi" data-quick="' + key + '" data-toggle="' + esc(JSON.stringify([ps[0].name, i, ps[1].name, ps[1].choices])) + '" title="' + esc(n + ' ' + i) + '">' + i + '</button>').join('') + '</span>';
      }
      return '<button class="btn btn-plain lt-q" data-sel-c="' + key + '">' + esc(n) + '…</button>';
    }).join('') + '</div>';
  }
  const TOG = {};

  /* ---------- The plot (drawPlot from app.js, as one instance any layout mounts) ---------- */

  const COLORS = ['#0a84ff', '#e07800', '#30b0c7', '#bf5af2', '#8e8e93', '#ff9f0a'];
  const DASH = [[], [6, 4], [2, 3], [10, 3, 2, 3]];
  function niceStep(span, n) { const raw = span / n, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p; return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p; }
  const winText = (s) => (s >= 60 ? trimNum(s / 60, 3) + ' min' : trimNum(s, 3) + ' s');
  const axisText = (s) => (s >= 120 && Math.abs(s / 60 - Math.round(s / 60)) < 1e-6 ? Math.round(s / 60) + ' min' : s >= 60 ? Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0') : trimNum(s, 3) + ' s');
  const P = {
    plotted: [], lane: {}, stack: 'lanes', ydef: 'auto', ymode: {}, yhold: {}, win: 120, end: null, hover: null, marks: [], dirty: true,
    el: null, fill: false, drop: null, boxes: [], drag: null, lastDraw: 0, drawMs: 0
  };
  function loadPlot() {
    const b = bench();
    P.plotted = (b.plotted || DEFAULT_PLOT).filter(has);
    P.lane = b.lane || {}; P.stack = b.stack || 'lanes'; P.win = b.win || 120; P.ydef = b.ydef || 'auto'; P.ymode = b.ymode || {}; P.yhold = {};
  }
  function savePlot() { Object.assign(bench(), { plotted: P.plotted, lane: P.lane, stack: P.stack, win: P.win, ydef: P.ydef, ymode: P.ymode }); savePrefs(); }
  const laneId = (key, unit) => P.lane[key] || (P.stack === 'unit' ? 'u:' + unit : 'k:' + key);
  function lanes() {
    const num = {}, bands = [];
    P.plotted.forEach((key, i) => {
      const t = tlm(key), r = RINGS[key]; if (!t) return;
      const s = { key, t, r, color: COLORS[i % COLORS.length], dash: DASH[Math.floor(i / COLORS.length) % DASH.length] };
      if (!t.unit || (r && r.text)) bands.push(s);
      else { const id = laneId(key, t.unit); (num[id] = num[id] || []).push(s); }
    });
    Object.values(num).forEach((arr) => arr.forEach((s, i) => { s.dash = DASH[i % DASH.length]; }));
    return { num: Object.entries(num), bands };
  }
  const PLOT_HELP = 'Wheel: zoom in time\nDrag: look back (pan)\nDouble-click: back to live\nShift+wheel on a lane: scale it, and hold it\nClick a lane\'s axis: Auto, Limits, Hold\nDrop a point on a lane to overlay it';
  function plotHtml(opts) {
    opts = opts || {};
    return '<div class="lt-plot' + (opts.fill ? ' fill' : '') + '" data-plot-root>' +
      '<div class="tb-plot-head lt-phead">' +
      (opts.title ? '<b class="lt-ptitle">Plot</b>' : '') +
      '<span class="seg" data-pset="stack" title="A lane per point, or the points with one unit on one lane"><button data-v="lanes">Lanes</button><button data-v="unit">By unit</button></span>' +
      '<span class="seg" data-pset="ydef" title="How each lane\'s scale is set; click a lane\'s axis to set that lane alone"><button data-v="auto">Auto</button><button data-v="limits">Limits</button><button data-v="hold">Hold</button></span>' +
      '<span class="seg" data-pset="win"><button data-v="30">30 s</button><button data-v="120">2 min</button><button data-v="600">10 min</button></span>' +
      '<button class="btn lt-live" data-pact="live"></button>' +
      '<button class="btn btn-plain" data-pact="clear">Clear</button>' +
      '<span class="lt-help" tabindex="0" title="' + esc(PLOT_HELP) + '">?</span>' +
      '<span class="tb-legend lt-legend" data-legend></span></div>' +
      '<div class="tb-plot-wrap lt-pwrap" data-pwrap><canvas></canvas><div class="tb-plot-tip" data-ptip hidden></div>' +
      '<div class="tb-plot-empty" data-pempty>Tick a point, or drag one here, to plot it. Points with one unit can share a lane; text points like a state draw as a band.</div></div>' +
      '</div>';
  }
  function plotSync() { // the header's buttons and legend
    const root = P.el; if (!root) return;
    $$('[data-pset]', root).forEach((s) => $$('button', s).forEach((b) => b.classList.toggle('on', String(P[s.dataset.pset]) === b.dataset.v)));
    const lv = $('[data-pact="live"]', root); lv.textContent = P.end ? 'Back to live' : '● Live'; lv.classList.toggle('btn-primary', !!P.end); lv.title = P.end ? 'Follow new samples again' : 'Following new samples; drag the plot to look back';
    const { num, bands } = lanes();
    const all = num.flatMap(([, s]) => s).concat(bands);
    $('[data-legend]', root).innerHTML = all.map((s) => '<span class="tb-lg" draggable="true" data-drag="' + s.key + '"><svg width="22" height="8"><line x1="1" y1="4" x2="21" y2="4" stroke="' + s.color + '" stroke-width="2" stroke-dasharray="' + s.dash.join(' ') + '"/></svg><a data-sel-t="' + s.key + '">' + esc(s.key) + '</a>' +
      (s.t.unit && !(s.r && s.r.text) ? '<button data-own-lane="' + s.key + '" title="' + (P.lane[s.key] === 'k:' + s.key ? 'Back to the default lane' : 'Its own lane') + '">' + (P.lane[s.key] === 'k:' + s.key ? '⇲' : '⇱') + '</button>' : '') +
      '<button data-unplot="' + s.key + '" title="Remove">×</button></span>').join('');
    $('[data-pempty]', root).hidden = P.plotted.length > 0;
    P.dirty = true;
  }
  function mountPlot(host, opts) {
    host.innerHTML = plotHtml(opts);
    P.el = $('[data-plot-root]', host); P.fill = !!(opts && opts.fill);
    const wrap = $('[data-pwrap]', P.el), cv = $('canvas', wrap);
    plotSync();
    const pos = (e) => { const b = wrap.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top, w: b.width }; };
    const geo = () => { const w = wrap.clientWidth; return { L: 62, R: 12, w }; };
    const viewEnd = () => P.end || now();
    cv.addEventListener('pointermove', (e) => {
      const p = pos(e); P.hover = p;
      if (P.drag) {
        const { L, R, w } = geo(), dt = (p.x - P.drag.x) / (w - L - R) * P.win * 1000;
        let end = P.drag.end - dt; const oldest = oldestT();
        end = Math.max(end, oldest + P.win * 1000 * 0.25);
        P.end = end >= now() - 50 ? null : end; plotSync();
      }
      P.dirty = true;
    });
    cv.addEventListener('pointerleave', () => { P.hover = null; P.dirty = true; });
    cv.addEventListener('pointerdown', (e) => {
      const p = pos(e), { L } = geo();
      if (p.x < L) { // a click on a lane's axis cycles its scale
        const lb = P.boxes.find((b) => !b.band && p.y >= b.y && p.y <= b.y + b.h);
        if (lb) { const m = P.ymode[lb.id] || P.ydef, nx = m === 'auto' ? 'limits' : m === 'limits' ? 'hold' : 'auto'; P.ymode[lb.id] = nx; if (nx === 'hold') P.yhold[lb.id] = [lb.mn, lb.mx]; savePlot(); P.dirty = true; }
        return;
      }
      P.drag = { x: p.x, end: viewEnd() }; cv.setPointerCapture(e.pointerId); cv.classList.add('panning');
    });
    const up = () => { P.drag = null; cv.classList.remove('panning'); };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('dblclick', () => { P.end = null; plotSync(); });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = pos(e), { L, R, w } = geo(), k = e.deltaY > 0 ? 1.25 : 0.8;
      if (e.shiftKey) { // scale one lane's values about the cursor, and hold it there
        const lb = P.boxes.find((b) => !b.band && p.y >= b.y && p.y <= b.y + b.h); if (!lb) return;
        const vc = lb.mx - (p.y - lb.y) / lb.h * (lb.mx - lb.mn);
        P.yhold[lb.id] = [vc - (vc - lb.mn) * k, vc + (lb.mx - vc) * k]; P.ymode[lb.id] = 'hold'; savePlot(); P.dirty = true; return;
      }
      const frac = Math.max(0, Math.min(1, (p.x - L) / (w - L - R)));
      const end = viewEnd(), start = end - P.win * 1000, tc = start + frac * P.win * 1000;
      const nw = Math.max(3, Math.min(600, P.win * k));
      if (P.end) { const ns = tc - frac * nw * 1000; const ne = ns + nw * 1000; P.end = ne >= now() ? null : ne; }
      P.win = nw; savePlot(); plotSync();
    }, { passive: false });
    wrap.addEventListener('dragover', (e) => {
      if (![...e.dataTransfer.types].includes('text/x-plumb-point')) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
      const p = pos(e); P.drop = { y: p.y }; P.dirty = true;
    });
    wrap.addEventListener('dragleave', () => { P.drop = null; P.dirty = true; });
    wrap.addEventListener('drop', (e) => {
      const key = e.dataTransfer.getData('text/x-plumb-point'); if (!key || !has(key)) return;
      e.preventDefault();
      const p = pos(e), t = tlm(key);
      const lb = P.boxes.find((b) => !b.band && p.y >= b.y && p.y <= b.y + b.h);
      if (!P.plotted.includes(key)) P.plotted.push(key);
      if (lb && t.unit && lb.unit === t.unit) P.lane[key] = lb.id; else if (t.unit) P.lane[key] = 'k:' + key;
      P.drop = null; afterPlotChange();
    });
  }
  function oldestT() { let o = now(); P.plotted.forEach((k) => { const r = RINGS[k]; if (r && r.len) o = Math.min(o, r.t[ringAt(r, 0)]); }); return o; }
  function afterPlotChange() { savePlot(); plotSync(); $$('[data-plot]').forEach((c) => { c.checked = P.plotted.includes(c.dataset.plot); }); renderDetails(); }
  function setPlotted(key, on) {
    const i = P.plotted.indexOf(key);
    if (on && i < 0) P.plotted.push(key); if (!on && i >= 0) { P.plotted.splice(i, 1); delete P.lane[key]; }
    afterPlotChange();
  }

  function drawPlot() {
    const root = P.el; if (!root || !root.isConnected) return;
    const wrap = $('[data-pwrap]', root), cv = $('canvas', wrap), tip = $('[data-ptip]', wrap);
    const t0 = performance.now();
    const { num, bands } = lanes();
    if (!P.fill) { const want = Math.max(240, num.length * 110 + bands.length * 26 + 40) + 'px'; if (wrap.style.height !== want) wrap.style.height = want; }
    const W = wrap.clientWidth, H = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = W + 'px'; cv.style.height = H + 'px'; }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    P.boxes = [];
    if (!P.plotted.length) return;
    const L = 62, R = 12, T = 8, B = 22;
    const end = P.end || now(), start = end - P.win * 1000;
    const xOf = (t) => L + (t - start) / (end - start) * (W - L - R);
    const bandH = 22, gap = 10;
    const numH = num.length ? Math.max(30, (H - T - B - bands.length * (bandH + 4) - gap * (num.length - 1)) / num.length) : 0;
    g.font = '11px ' + C.mono; g.textBaseline = 'middle';
    let y = T;
    num.forEach(([id, series]) => {
      const unit = series[0].t.unit, mode = P.ymode[id] || P.ydef;
      let mn = Infinity, mx = -Infinity;
      series.forEach((s) => { const r = s.r; if (!r) return; for (let i = ringFirstAfter(r, start); i < r.len; i++) { const j = ringAt(r, i); if (r.t[j] > end) break; const v = r.v[j]; if (!isNaN(v)) { if (v < mn) mn = v; if (v > mx) mx = v; } } });
      if (mn === Infinity) { mn = 0; mx = 1; }
      if (mode === 'limits') series.forEach((s) => ['yellow', 'red'].forEach((k) => (s.t[k] || []).forEach((v) => { if (isFinite(v)) { mn = Math.min(mn, v); mx = Math.max(mx, v); } })));
      if (mx - mn < Math.abs(mx) * 1e-3 + 1e-9) { const d = Math.abs(mx) * 0.01 + 1e-6; mn -= d; mx += d; }
      const pad = (mx - mn) * 0.08; mn -= pad; mx += pad;
      if (mode === 'hold') { if (!P.yhold[id]) P.yhold[id] = [mn, mx]; [mn, mx] = P.yhold[id]; } else delete P.yhold[id];
      const yOf = (v) => y + numH - (v - mn) / (mx - mn) * numH;
      const dropHere = P.drop && P.drop.y >= y && P.drop.y <= y + numH;
      g.fillStyle = dropHere ? C.accent : C.hair; g.globalAlpha = dropHere ? 0.12 : 1; g.fillRect(L, y, W - L - R, numH); g.globalAlpha = 1;
      const st = niceStep(mx - mn, numH > 140 ? 5 : 3);
      g.strokeStyle = C.hair2; g.lineWidth = 1; g.fillStyle = C.text3; g.textAlign = 'right';
      for (let v = Math.ceil(mn / st) * st; v <= mx; v += st) { const yy = Math.round(yOf(v)) + 0.5; g.beginPath(); g.moveTo(L, yy); g.lineTo(W - R, yy); g.stroke(); g.fillText(fmtQty(v, unit), L - 6, yy); }
      // The lane's scale mode, as a word under its axis, so a held lane is never a surprise.
      if (mode !== 'auto' || P.ymode[id]) { g.fillStyle = mode === 'hold' ? C.accent : C.text3; g.textAlign = 'left'; g.fillText(mode === 'hold' ? 'held' : mode, 4, y + 8); }
      series.forEach((s) => [['yellow', C.warn, [2, 3]], ['red', C.issue, [8, 4]]].forEach(([k, col, d]) => {
        const lim = s.t[k]; if (!lim) return;
        lim.forEach((v) => { if (!isFinite(v) || v === 0 || v < mn || v > mx) return; g.save(); g.strokeStyle = col; g.setLineDash(d); g.globalAlpha = 0.8; g.beginPath(); g.moveTo(L, yOf(v)); g.lineTo(W - R, yOf(v)); g.stroke(); g.restore(); });
      }));
      g.save(); g.beginPath(); g.rect(L, y, W - L - R, numH); g.clip();
      series.forEach((s) => {
        const r = s.r; if (!r) return;
        const segs = []; let cur = null, col = -1, cmn = 0, cmx = 0, sum = 0, n = 0;
        const flush = () => { if (col < 0) return; if (!cur) { cur = []; segs.push(cur); } cur.push(col + 0.5, yOf(cmn), yOf(cmx), yOf(sum / n)); };
        for (let i = Math.max(0, ringFirstAfter(r, start) - 1); i < r.len; i++) {
          const j = ringAt(r, i), t = r.t[j]; if (t > end) break;
          const v = r.v[j];
          if (isNaN(v)) { flush(); col = -1; cur = null; continue; }
          const c = Math.floor(xOf(t));
          if (c !== col) { flush(); col = c; cmn = cmx = sum = v; n = 1; } else { if (v < cmn) cmn = v; if (v > cmx) cmx = v; sum += v; n++; }
        }
        flush();
        g.fillStyle = s.color; g.globalAlpha = 0.28;
        segs.forEach((a) => { if (a.length < 8) return; g.beginPath(); g.moveTo(a[0], a[2]); for (let k = 4; k < a.length; k += 4) g.lineTo(a[k], a[k + 2]); for (let k = a.length - 4; k >= 0; k -= 4) g.lineTo(a[k], a[k + 1] + 0.5); g.fill(); });
        g.globalAlpha = 1; g.strokeStyle = s.color; g.lineWidth = 1.6; g.setLineDash(s.dash); g.beginPath();
        segs.forEach((a) => { g.moveTo(a[0], a[3]); for (let k = 4; k < a.length; k += 4) g.lineTo(a[k], a[k + 3]); });
        g.stroke(); g.setLineDash([]);
      });
      g.restore();
      g.textAlign = 'left';
      let lx = L + 6; series.forEach((s) => { g.fillStyle = s.color; g.fillText(s.key, lx, y + 9); lx += g.measureText(s.key).width + 14; });
      P.boxes.push({ id, y, h: numH, series, yOf, mn, mx, unit });
      y += numH + gap;
    });
    bands.forEach((s) => {
      const r = s.r;
      g.fillStyle = C.hair; g.fillRect(L, y, W - L - R, bandH);
      g.fillStyle = C.text3; g.textAlign = 'right'; g.fillText(s.key.split('.')[1], L - 6, y + bandH / 2);
      if (r && r.len) {
        g.save(); g.beginPath(); g.rect(L, y, W - L - R, bandH); g.clip();
        let segStart = null, segV = null, busy = null;
        const seg = (t1) => {
          if (segStart == null) return;
          const x0 = Math.max(L, xOf(segStart)), x1 = Math.min(W - R, xOf(t1)); if (x1 <= x0) return;
          const k = isNaN(segV) ? -1 : segV, txt = k < 0 ? '' : r.dict[k];
          if (k >= 0) { g.fillStyle = s.color; g.globalAlpha = 0.14 + 0.16 * (k % 3); g.fillRect(x0, y + 2, x1 - x0, bandH - 4); }
          g.globalAlpha = 1; g.strokeStyle = s.color; g.beginPath(); g.moveTo(x0 + 0.5, y + 2); g.lineTo(x0 + 0.5, y + bandH - 2); g.stroke();
          if (txt && x1 - x0 > g.measureText(txt).width + 8) { g.fillStyle = C.text; g.textAlign = 'left'; g.fillText(txt, x0 + 4, y + bandH / 2); }
        };
        const drawBusy = (t1) => { const x0 = Math.max(L, xOf(busy)), x1 = Math.min(W - R, xOf(t1)); g.fillStyle = s.color; g.globalAlpha = 0.4; for (let x = x0; x < x1; x += 4) g.fillRect(x, y + 2, 1.5, bandH - 4); g.globalAlpha = 1; busy = null; };
        for (let i = Math.max(0, ringFirstAfter(r, start) - 1); i < r.len; i++) {
          const j = ringAt(r, i), t = r.t[j]; if (t > end) break;
          const v = r.v[j];
          if (segStart == null) { segStart = t; segV = v; continue; }
          if (v === segV || (isNaN(v) && isNaN(segV))) continue;
          if (xOf(t) - xOf(segStart) < 2) { if (busy == null) busy = segStart; } else { if (busy != null) drawBusy(segStart); seg(t); }
          segStart = t; segV = v;
        }
        if (busy != null) drawBusy(segStart);
        seg(end); g.restore();
      }
      P.boxes.push({ y, h: bandH, series: [s], band: true });
      y += bandH + 4;
    });
    if (P.drop && !P.boxes.some((b) => !b.band && P.drop.y >= b.y && P.drop.y <= b.y + b.h)) { g.strokeStyle = C.accent; g.setLineDash([4, 3]); g.strokeRect(L + 0.5, T + 0.5, W - L - R - 1, H - T - B - 1); g.setLineDash([]); }
    g.fillStyle = C.text3; g.textAlign = 'center';
    const tst = niceStep(P.win, Math.max(3, Math.floor((W - L - R) / 110)));
    for (let s = 0; s <= P.win + 1e-6; s += tst) { const x = xOf(end - s * 1000); g.fillText(s === 0 ? (P.end ? '−' + axisText(Math.round((now() - end) / 1000)) : 'now') : '−' + axisText(s + (P.end ? Math.round((now() - end) / 1000) : 0)), x, H - B / 2 + 2); }
    P.marks.forEach((m) => {
      if (m.t < start || m.t > end) return;
      const x = Math.round(xOf(m.t)) + 0.5;
      g.save(); g.strokeStyle = C.accent; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x, T); g.lineTo(x, H - B); g.stroke(); g.restore();
      g.fillStyle = C.accent; g.textAlign = 'left'; g.fillText(m.label, x + 3, T + 6);
    });
    if (P.hover && P.hover.x >= L && P.hover.x <= W - R && !P.drag) {
      const t = start + (P.hover.x - L) / (W - L - R) * (end - start);
      g.strokeStyle = C.text; g.globalAlpha = 0.5; g.beginPath(); g.moveTo(P.hover.x + 0.5, T); g.lineTo(P.hover.x + 0.5, H - B); g.stroke(); g.globalAlpha = 1;
      const rows = [];
      P.boxes.forEach((lb) => lb.series.forEach((s) => {
        const r = s.r; if (!r || !r.len) return;
        let i = ringFirstAfter(r, t); if (i >= r.len) i = r.len - 1;
        if (i > 0 && Math.abs(r.t[ringAt(r, i - 1)] - t) < Math.abs(r.t[ringAt(r, i)] - t)) i--;
        const v = r.v[ringAt(r, i)];
        const st = r.text || isNaN(v) ? 'none' : limitState(s.t, v);
        const txt = isNaN(v) ? 'no answer' : r.text ? r.dict[v] : (GLYPH[st] || '') + fmtQty(v, s.t.unit);
        rows.push('<div><i style="background:' + s.color + '"></i>' + esc(s.key) + ' <b>' + esc(txt) + '</b></div>');
        if (!lb.band && !isNaN(v)) { g.fillStyle = s.color; g.beginPath(); g.arc(P.hover.x, lb.yOf(v), 3, 0, 7); g.fill(); }
      }));
      const ago = (now() - t) / 1000;
      tip.innerHTML = '<div class="tb-dim">' + (ago < 0.15 ? 'now' : '−' + trimNum(ago, 3) + ' s') + '</div>' + rows.join('');
      tip.hidden = false;
      const tw = tip.offsetWidth;
      tip.style.left = (P.hover.x + 14 + tw > W ? P.hover.x - tw - 14 : P.hover.x + 14) + 'px';
      tip.style.top = Math.min(H - tip.offsetHeight - 4, Math.max(4, P.hover.y - 20)) + 'px';
    } else tip.hidden = true;
    P.drawMs = P.drawMs * 0.9 + (performance.now() - t0) * 0.1;
  }
  function loop() {
    const t = now();
    if (P.el && P.el.isConnected) {
      const w = $('[data-pwrap]', P.el).clientWidth;
      const every = Math.max(33, P.win * 1000 / Math.max(200, w - 74));
      if ((P.dirty || P.hover) && (P.hover || P.drop || t - P.lastDraw >= every || P.drag)) { P.dirty = false; P.lastDraw = t; drawPlot(); }
    }
    if (t - (S.lastTick || 0) >= 500) { S.lastTick = t; tick(); }
    requestAnimationFrame(loop);
  }

  /* ---------- Layouts ---------- */

  const LAYOUTS = {
    two: {
      name: 'Two columns',
      about: 'Today\'s tab: commands on the left with the sender on top; telemetry on the right with the plot folding out above the list. Details open under a point\'s row.',
      html: () => '<div class="lt-two">' +
        '<section class="tb-card lt-col lt-sticky"><div class="tb-card-head"><b>Commands</b><span class="tb-dim">Pick one, fill it in, send it.</span></div>' +
        '<div class="lt-pad lt-cmdpanel" data-details="c"></div><input class="tb-ex-q" data-filter="c" type="search" placeholder="Filter commands"><div class="lt-list lt-scroll" data-list="c"></div></section>' +
        '<section class="tb-card lt-col"><div class="tb-card-head"><b>Telemetry</b><span class="tb-dim">Live values. Tick a point to plot it.</span></div>' +
        '<div class="lt-pinplot" data-plot-host></div><input class="tb-ex-q" data-filter="t" type="search" placeholder="Filter telemetry"><div class="lt-list" data-list="t" data-inline-details></div></section></div>',
      plot: {}
    },
    dash: {
      name: 'Dashboard',
      about: 'Favorites (★) as tiles and gauges on top, then the plot, then every point in a dense table with sparklines. Commands and details sit in a rail on the right.',
      html: () => '<div class="lt-dash' + (S.dashCmds ? '' : ' nocmd') + '"><div class="lt-dmain">' +
        '<div class="lt-tiles" data-tiles></div>' +
        '<section class="tb-card" data-plot-host></section>' +
        '<section class="tb-card"><div class="tb-card-head"><b>All telemetry</b><span class="tb-dim" data-count></span><input class="tb-ex-q lt-hq" data-filter="t" type="search" placeholder="Filter"></div><div class="lt-dense" data-list="t" data-spark></div></section></div>' +
        '<aside class="lt-rail"><section class="tb-card lt-railcard"><div class="tb-card-head"><b>Details</b></div><div class="lt-pad" data-details></div></section>' +
        '<section class="tb-card lt-railcard lt-railcmds"><div class="tb-card-head"><b>Commands</b><button class="btn btn-plain" data-act="dash-cmds">' + (S.dashCmds ? 'Hide' : 'Show') + '</button></div>' + (S.dashCmds ? '<input class="tb-ex-q" data-filter="c" type="search" placeholder="Filter commands"><div class="lt-list" data-list="c"></div>' : '') + '</section></aside></div>',
      plot: { title: true }
    },
    dock: {
      name: 'Three panes',
      about: 'Commands, telemetry, and the plot side by side in the window, each pane resizable (drag the gutters) and collapsible. Details open at the bottom of their pane. Below 1000 px the panes stack and fold.',
      html: () => {
        const d = bench().dock || {}, col = d.col || {};
        const pane = (id, title, body, extra) => '<section class="tb-card lt-pane' + (col[id] ? ' folded' : '') + '" data-pane="' + id + '"><div class="tb-card-head"><button class="lt-fold" data-fold="' + id + '" title="' + (col[id] ? 'Open' : 'Fold') + ' ' + title + '">' + (col[id] ? '▸' : '▾') + '</button><b>' + title + '</b>' + (extra || '') + '</div>' + (col[id] ? '' : body) + '</section>';
        return '<div class="lt-dock" style="--w1:' + (col.c ? 34 : d.w1 || 300) + 'px;--w2:' + (col.t ? 34 : d.w2 || 380) + 'px">' +
          pane('c', 'Commands', '<input class="tb-ex-q" data-filter="c" type="search" placeholder="Filter commands"><div class="lt-list lt-grow" data-list="c"></div><div class="lt-pad lt-dockdet" data-details="c"></div>') +
          '<div class="lt-split" data-split="w1" title="Drag to resize"></div>' +
          pane('t', 'Telemetry', '<input class="tb-ex-q" data-filter="t" type="search" placeholder="Filter telemetry"><div class="lt-list lt-grow" data-list="t" data-spark></div><div class="lt-pad lt-dockdet" data-details="t"></div>') +
          '<div class="lt-split" data-split="w2" title="Drag to resize"></div>' +
          pane('p', 'Plot', '<div class="lt-grow lt-flex" data-plot-host></div>') + '</div>';
      },
      plot: { fill: true }
    },
    plotfirst: {
      name: 'Plot first',
      about: 'The plot fills the tab, with favorites as small tiles over it. Telemetry and commands are in a drawer on the left that folds to a rail (a bottom sheet when the tab is narrow); details open in the drawer.',
      html: () => {
        const open = S.drawer !== false, w = bench().pfw || 340, n = counts();
        const tab = (v, label, k) => '<button data-v="' + v + '" class="' + ((S.pftab === 'c') === (v === 'c') ? 'on' : '') + '">' + label + ' <span class="count">' + k + '</span></button>';
        const drawer = '<aside class="tb-card lt-pfdrawer">' +
          '<div class="tb-card-head"><span class="seg" data-act-seg="pftab">' + tab('t', 'Telemetry', n.points) + tab('c', 'Commands', n.cmds) + '</span><button class="icon-btn lt-pffold" data-act="drawer" title="Fold the drawer">' + FOLD_ICON + '</button></div>' +
          (S.pftab === 'c' ? '<input class="tb-ex-q" data-filter="c" type="search" placeholder="Filter commands"><div class="lt-list lt-grow" data-list="c" data-quick-list></div>' : '<input class="tb-ex-q" data-filter="t" type="search" placeholder="Filter telemetry"><div class="lt-list lt-grow" data-list="t"></div>') +
          '<div class="lt-pfdet' + (S.sel ? '' : ' empty') + '"><button class="icon-btn lt-detx" data-act="unselect" title="Close the details (Esc)">×</button><div class="lt-pad" data-details></div></div></aside>' +
          '<div class="lt-split lt-pfsplit" data-pfsplit title="Drag to resize the drawer"></div>';
        const rail = '<nav class="lt-pfrail" aria-label="Open the drawer">' +
          '<button class="icon-btn" data-act="drawer" title="Open the drawer">' + UNFOLD_ICON + '</button>' +
          '<button class="lt-railtab" data-act="drawer-t" title="Telemetry">Telemetry <span>' + n.points + '</span></button>' +
          '<button class="lt-railtab" data-act="drawer-c" title="Commands">Commands <span>' + n.cmds + '</span></button></nav>';
        return '<div class="lt-pf' + (open ? '' : ' closed') + '" style="--pfw:' + w + 'px">' + (open ? drawer : rail) +
          '<div class="lt-pfmain"><div class="lt-strip"><button class="btn lt-drawerbtn" data-act="drawer">☰ Points and commands</button><div class="lt-tiles mini" data-tiles="mini"></div></div><section class="tb-card lt-grow lt-flex" data-plot-host></section></div></div>';
      },
      plot: { fill: true }
    },
    targets: {
      name: 'By target',
      about: 'One card per target, like an instrument panel: its state, quick controls made from its commands (buttons, choices, and numbered toggles), and its points with sparklines. The plot is docked at the bottom; details slide in from the right.',
      html: () => '<div class="lt-tg"><div class="lt-cards">' + Object.values(S.defs.targets).map((tg) => '<section class="tb-card lt-tcard">' +
          groupHead(tg) + quickHtml(tg) + '<div class="lt-list" data-list="t" data-target="' + tg.name + '" data-spark></div></section>').join('') + '</div>' +
        '<div class="lt-bottom' + (S.bottom === false ? ' folded' : '') + '"><div class="lt-bottombar"><button class="lt-fold" data-act="bottom">' + (S.bottom === false ? '▴ Plot' : '▾ Plot') + '</button></div>' + (S.bottom === false ? '' : '<div class="lt-flex lt-bottomplot" data-plot-host></div>') + '</div></div>',
      plot: { fill: true },
      drawer: true
    }
  };

  const FOLD_ICON = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="2.5" y="3.5" width="15" height="13" rx="2.5"/><path d="M7.5 3.5v13"/><path d="M13.5 8l-2 2 2 2" stroke-linecap="round"/></svg>';
  const UNFOLD_ICON = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="2.5" y="3.5" width="15" height="13" rx="2.5"/><path d="M7.5 3.5v13"/><path d="M11.5 8l2 2-2 2" stroke-linecap="round"/></svg>';
  const counts = () => { const tg = Object.values(S.defs.targets); return { points: tg.reduce((a, t) => a + t.order.length, 0), cmds: tg.reduce((a, t) => a + t.corder.length, 0), targets: tg.length }; };
  function renderLists(root) {
    $$('[data-list]', root).forEach((el) => {
      if (el.dataset.list === 'c') { el.innerHTML = cmdListHtml({ quick: el.hasAttribute('data-quick-list') }); return; }
      if (el.dataset.target) { el.innerHTML = tlmListHtml({ spark: true, max: 8, noHead: true, only: el.dataset.target, noFilter: true }); return; }
      el.innerHTML = tlmListHtml({ spark: el.hasAttribute('data-spark') });
      if (el.hasAttribute('data-inline-details') && S.sel && S.sel.k === 't') {
        const row = $('[data-sel-t="' + S.sel.key + '"]', el);
        if (row) row.insertAdjacentHTML('afterend', '<div class="tb-ex-open lt-inline" data-details="t">' + pointHtml(S.sel.key) + '</div>');
      }
    });
    const n = $('[data-count]'); if (n) n.textContent = Object.values(S.defs.targets).reduce((a, tg) => a + tg.order.length, 0) + ' points';
    watchSparks(root); tick();
  }
  function renderTiles(root) {
    $$('[data-tiles]', root).forEach((el) => {
      const mini = el.dataset.tiles === 'mini', fv = favs();
      el.innerHTML = fv.map((key) => {
        const t = tlm(key), g = !mini && gaugeHtml(key);
        return '<div class="lt-tile' + (S.sel && S.sel.key === key ? ' sel' : '') + '" data-row data-sel-t="' + key + '" draggable="true" data-drag="' + key + '" title="' + esc(key + ' · drag onto the plot') + '">' +
          '<div class="lt-tn"><span>' + esc(key) + '</span><button class="lt-star on" data-fav="' + key + '" title="Remove from favorites">★</button></div>' +
          liveSpan(key, 'lt-tv') + (mini ? gaugeHtml(key, true) : g || '<div class="lt-tspark">' + spark(key, 150, 26) + '</div>') + '</div>';
      }).join('') + (mini ? '' : '<div class="lt-tile add"><span>☆ Star a point in the table to add a tile.</span>' + (t0Hint()) + '</div>');
    });
    watchSparks(root);
  }
  const t0Hint = () => '<span class="tb-dim">Tiles with limits show a gauge; the rest a sparkline.</span>';
  function renderDetails() {
    $$('[data-details]').forEach((el) => {
      if (el.classList.contains('lt-inline')) return;
      const want = el.dataset.details; // 'c' or 't' panes show only their kind
      if (want === 'c' && !(S.sel && S.sel.k === 'c')) { el.innerHTML = '<p class="lt-none">Pick a command to fill in its parameters and send it.</p>'; el.classList.add('empty'); return; }
      if (want === 't' && !(S.sel && S.sel.k === 't')) { el.innerHTML = '<p class="lt-none">Click a point for its limits, query, stats, and tests.</p>'; el.classList.add('empty'); return; }
      el.classList.remove('empty');
      const pd = el.closest('.lt-pfdet'); if (pd) pd.classList.toggle('empty', !S.sel);
      el.innerHTML = detailsHtml();
      cmdPreview(el);
      watchSparks(el);
    });
    tick();
  }
  function render() {
    const L = LAYOUTS[S.layout];
    $$('#lt-layout button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.layout));
    $$('#lt-size button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.size));
    $('#lt-about').textContent = L.about;
    document.body.dataset.layout = S.layout;
    const st = $('#lt-stage');
    $$('[data-filter]').forEach((x) => x.blur());
    st.innerHTML = L.html();
    $$('[data-filter]', st).forEach((x) => { x.value = x.dataset.filter === 'c' ? S.cq : S.tq; });
    renderLists(st); renderTiles(st);
    const host = $('[data-plot-host]', st);
    if (host) mountPlot(host, L.plot); else P.el = null;
    $('#lt-drawer').hidden = !(L.drawer && S.sel);
    renderDetails();
    measure();
  }
  function select(k, key) {
    S.sel = !k || (S.sel && S.sel.k === k && S.sel.key === key && S.layout === 'two' && k === 't') ? null : { k, key };
    if (S.layout === 'two' || S.layout === 'targets') renderLists($('#lt-stage'));
    $$('.lt-row, .lt-tile').forEach((r) => r.classList.toggle('sel', !!S.sel && (r.dataset.selT === S.sel.key || r.dataset.selC === S.sel.key)));
    if (LAYOUTS[S.layout].drawer) $('#lt-drawer').hidden = !S.sel;
    const pd = $('.lt-pfdet'); if (pd) pd.classList.toggle('empty', !S.sel);
    if (S.layout === 'plotfirst' && S.drawer === false && S.sel) { S.drawer = true; render(); return; }
    renderDetails();
  }

  /* ---------- Events ---------- */

  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-act],[data-fav],[data-plot-btn],[data-own-lane],[data-unplot],[data-send],[data-quick],[data-pact],[data-pset] button,[data-cv],[data-fold],[data-open-group],[data-act-seg] button,[data-sel-t],[data-sel-c]');
    if (!a || e.target.matches('input[type=checkbox]')) return;
    const d = a.dataset;
    if (d.fav) { const f = favs(), i = f.indexOf(d.fav); if (i < 0) f.push(d.fav); else f.splice(i, 1); bench().favs = f; savePrefs(); renderTiles(document); renderLists($('#lt-stage')); renderDetails(); return; }
    if (d.plotBtn) { setPlotted(d.plotBtn, !P.plotted.includes(d.plotBtn)); return; }
    if (d.ownLane) { if (P.lane[d.ownLane] === 'k:' + d.ownLane) delete P.lane[d.ownLane]; else P.lane[d.ownLane] = 'k:' + d.ownLane; afterPlotChange(); return; }
    if (d.unplot) { setPlotted(d.unplot, false); return; }
    if (d.send) { send(d.send, a.closest('[data-details]')); return; }
    if (d.quick) {
      if (d.toggle) { const [pn, i, sn, ch] = JSON.parse(d.toggle), k = d.quick + i, on = !TOG[k]; TOG[k] = on; a.classList.toggle('on', on); send(d.quick, null, { [pn]: String(i), [sn]: on ? ch[0] : ch[1] }); }
      else send(d.quick, null, JSON.parse(d.args));
      return;
    }
    if (d.pact === 'live') { P.end = null; plotSync(); return; }
    if (d.pact === 'clear') { P.plotted = []; P.lane = {}; afterPlotChange(); return; }
    if (a.parentElement && a.parentElement.dataset.pset) { const k = a.parentElement.dataset.pset; P[k] = k === 'win' ? +a.dataset.v : a.dataset.v; if (k === 'ydef') { P.ymode = {}; P.yhold = {}; } if (k === 'stack') P.lane = {}; savePlot(); plotSync(); return; }
    if (d.cv) { const s = a.parentElement; s.dataset.v = d.cv; $$('button', s).forEach((b) => b.classList.toggle('on', b === a)); const box = a.closest('[data-details]'); keepVals(box); cmdPreview(box); return; }
    if (d.fold) { const dk = bench().dock = bench().dock || {}; dk.col = dk.col || {}; dk.col[d.fold] = !dk.col[d.fold]; savePrefs(); render(); return; }
    if (d.openGroup) { S.open = S.open || {}; S.open[d.openGroup] = true; renderLists($('#lt-stage')); return; }
    if (a.parentElement && a.parentElement.dataset.actSeg === 'pftab') { S.pftab = a.dataset.v; PREF.pftab = S.pftab; savePrefs(); render(); return; }
    if (d.act === 'close-drawer') { S.sel = null; $('#lt-drawer').hidden = true; select(); return; }
    if (d.act === 'drawer') { S.drawer = S.drawer === false; if (!document.body.classList.contains('w900')) { PREF.pfDrawer = S.drawer; savePrefs(); } render(); return; }
    if (d.act === 'drawer-t' || d.act === 'drawer-c') { S.drawer = true; S.pftab = d.act.slice(-1); PREF.pfDrawer = true; PREF.pftab = S.pftab; savePrefs(); render(); return; }
    if (d.act === 'unselect') { select(); return; }
    if (d.act === 'nav') { toggleNav(); return; }
    if (d.act === 'bottom') { S.bottom = S.bottom === false; render(); return; }
    if (d.act === 'dash-cmds') { S.dashCmds = !S.dashCmds; render(); return; }
    if (d.selT) { select('t', d.selT); return; }
    if (d.selC) { select('c', d.selC); }
  });
  document.addEventListener('change', (e) => { const c = e.target.closest('[data-plot]'); if (c) setPlotted(c.dataset.plot, c.checked); });
  function keepVals(box) {
    if (!box || !S.sel || S.sel.k !== 'c') return;
    const v = S.cmdVals[S.sel.key] = {};
    $$('[data-cp]', box).forEach((x) => { v[x.dataset.cp] = x.tagName === 'SPAN' ? x.dataset.v : x.value; });
  }
  document.addEventListener('input', (e) => {
    const f = e.target.closest('[data-filter]');
    if (f) { if (f.dataset.filter === 'c') S.cq = f.value; else S.tq = f.value; $$('[data-filter="' + f.dataset.filter + '"]').forEach((x) => { if (x !== f) x.value = f.value; }); renderLists($('#lt-stage')); return; }
    const box = e.target.closest('[data-details]'); if (box && e.target.matches('[data-cp]')) { keepVals(box); cmdPreview(box); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if ($('#app').classList.contains('nav-open')) { $('#app').classList.remove('nav-open'); return; } if (S.sel) select(); return; }
    if (e.key === '[' && !e.target.closest('input, textarea, select')) { e.preventDefault(); toggleNav(); return; }
    if (e.key === 'Enter' && e.target.matches('[data-cp]')) { const box = e.target.closest('[data-details]'); const b = box && $('[data-send]', box); if (b) b.click(); }
  });
  document.addEventListener('dragstart', (e) => {
    const r = e.target.closest && e.target.closest('[data-drag]'); if (!r) return;
    e.dataTransfer.setData('text/x-plumb-point', r.dataset.drag); e.dataTransfer.setData('text/plain', r.dataset.drag); e.dataTransfer.effectAllowed = 'copy';
  });
  // Plot first's drawer gutter.
  document.addEventListener('pointerdown', (e) => {
    const sp = e.target.closest('[data-pfsplit]'); if (!sp) return;
    const pf = sp.closest('.lt-pf'), x0 = e.clientX, w0 = parseFloat(getComputedStyle(pf).getPropertyValue('--pfw')) || 340;
    sp.setPointerCapture(e.pointerId); document.body.classList.add('lt-resizing');
    const mv = (ev) => { pf.style.setProperty('--pfw', Math.max(260, Math.min(620, w0 + ev.clientX - x0)) + 'px'); P.dirty = true; };
    const up = () => { sp.removeEventListener('pointermove', mv); sp.removeEventListener('pointerup', up); document.body.classList.remove('lt-resizing'); bench().pfw = parseFloat(pf.style.getPropertyValue('--pfw')); savePrefs(); measure(); };
    sp.addEventListener('pointermove', mv); sp.addEventListener('pointerup', up);
  });
  // Plumb's sidebar, as in the tool: a wide window folds it away (kept), a narrow one slides it over the page.
  function toggleNav() {
    const app = $('#app');
    if (innerWidth <= 860) { app.classList.toggle('nav-open'); return; }
    app.classList.toggle('side-collapsed'); PREF.sideCollapsed = app.classList.contains('side-collapsed'); savePrefs();
  }
  $('#app').addEventListener('click', (e) => { if (e.target === $('#app') && $('#app').classList.contains('nav-open')) { e.stopPropagation(); $('#app').classList.remove('nav-open'); } }, true);
  function renderBenches() {
    const ring = (pct) => { const st = 3.5, r = (26 - st) / 2, c = 2 * Math.PI * r, h = 13; return '<div class="ring" style="width:26px;height:26px"><svg width="26" height="26"><circle class="ring-track" cx="' + h + '" cy="' + h + '" r="' + r + '" fill="none" stroke-width="' + st + '"/><circle class="ring-val" cx="' + h + '" cy="' + h + '" r="' + r + '" fill="none" stroke-width="' + st + '" stroke-linecap="round" stroke-dasharray="' + c + '" stroke-dashoffset="' + c * (1 - pct / 100) + '"/></svg></div>'; };
    const n = counts();
    const item = (name, sub, pct, cur) => '<button class="proj' + (cur ? ' active' : '') + '" title="' + esc(name) + '">' + ring(pct) + '<span class="proj-body"><span class="proj-name">' + esc(name) + '</span><span class="proj-sub">' + esc(sub) + '</span></span></button>';
    const grp = (g, items) => '<div class="side-group"><button class="side-group-head" aria-expanded="true"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="side-group-name">' + g + '</span><span class="side-group-count">' + items.length + '</span></button>' + items.join('') + '</div>';
    $('#lt-benches').innerHTML = grp('Smart Thermostat', [item('Main PCBA bench', '7 tests · ' + n.targets + ' targets', 71, true), item('Display & Sensor Board bench', '4 tests · 3 targets', 100)]) +
      grp('Zone Controller', [item('Zone Controller harness', '3 tests · 2 targets', 0)]);
    $('#lt-benchsub').textContent = n.targets + ' targets · ' + n.points + ' telemetry points · ' + n.cmds + ' commands';
  }
  // The dock's gutters: drag to size the commands and telemetry panes (the plot takes the rest).
  document.addEventListener('pointerdown', (e) => {
    const sp = e.target.closest('[data-split]'); if (!sp) return;
    const dock = sp.closest('.lt-dock'), k = sp.dataset.split, x0 = e.clientX, w0 = parseFloat(getComputedStyle(dock).getPropertyValue('--' + k)) || 300;
    sp.setPointerCapture(e.pointerId); document.body.classList.add('lt-resizing');
    const mv = (ev) => { const w = Math.max(200, Math.min(700, w0 + ev.clientX - x0)); dock.style.setProperty('--' + k, w + 'px'); P.dirty = true; };
    const up = () => { sp.removeEventListener('pointermove', mv); sp.removeEventListener('pointerup', up); document.body.classList.remove('lt-resizing'); const dk = bench().dock = bench().dock || {}; dk[k] = parseFloat(dock.style.getPropertyValue('--' + k)); savePrefs(); };
    sp.addEventListener('pointermove', mv); sp.addEventListener('pointerup', up);
  });
  // The layouts narrow by the tab's own width (the stage), not the window's, so folding Plumb's sidebar widens them as
  // it would in the tool. The full-height layouts size from where the stage starts in the scrolling main pane.
  function measure() {
    const st = $('#lt-stage'), main = $('#main'), w = st.clientWidth, b = document.body;
    [900, 1000, 1100].forEach((n) => b.classList.toggle('w' + n, w < n));
    const y = st.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    const r = document.documentElement.style;
    r.setProperty('--lt-top', $('#toolbar').offsetHeight + 'px');
    r.setProperty('--lt-stage-top', y + 'px');
    r.setProperty('--lt-left', main.getBoundingClientRect().left + 'px');
    P.dirty = true;
  }
  new ResizeObserver(measure).observe($('#main'));

  /* ---------- Page ---------- */

  const ICON = {
    moon: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M16.2 12.4A6.6 6.6 0 017.6 3.8a6.6 6.6 0 108.6 8.6z"/></svg>',
    sun: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="10" cy="10" r="3.4"/><path d="M10 2v1.8M10 16.2V18M2 10h1.8M16.2 10H18M4.3 4.3l1.3 1.3M14.4 14.4l1.3 1.3M15.7 4.3l-1.3 1.3M5.6 14.4l-1.3 1.3"/></svg>'
  };
  function setTheme(v, keep) {
    document.documentElement.dataset.theme = v;
    $('#lt-theme').innerHTML = v === 'dark' ? ICON.sun : ICON.moon; $('#lt-theme').title = v === 'dark' ? 'Light mode' : 'Dark mode';
    if (keep) { try { const st = JSON.parse(localStorage.getItem('signoff.v1.settings') || '{}') || {}; st.theme = v; localStorage.setItem('signoff.v1.settings', JSON.stringify(st)); } catch (e) { /* storage off */ } }
    C = CSS(); P.dirty = true; tick();
  }
  function setSize(size) {
    S.size = size; S.defs = parseDefs(defsFor(size)); S.sel = null; S.open = {};
    loadPlot();
  }
  function fromHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (LAYOUTS[h.get('layout')]) S.layout = h.get('layout');
    if (SIZES[h.get('bench')]) S.size = h.get('bench');
  }
  const toHash = () => { history.replaceState(null, '', '#layout=' + S.layout + '&bench=' + S.size); PREF.layout = S.layout; PREF.size = S.size; savePrefs(); };

  $('#lt-layout').innerHTML = Object.entries(LAYOUTS).map(([k, L]) => '<button data-v="' + k + '" role="tab">' + L.name + '</button>').join('');
  $('#lt-layout').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; S.layout = b.dataset.v; toHash(); render(); });
  $('#lt-size').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; setSize(b.dataset.v); renderBenches(); toHash(); render(); });
  $('#lt-theme').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true));
  window.addEventListener('hashchange', () => { const l = S.layout, s = S.size; fromHash(); if (s !== S.size) setSize(S.size); if (l !== S.layout || s !== S.size) render(); });

  S.layout = PREF.layout && LAYOUTS[PREF.layout] ? PREF.layout : 'plotfirst';
  S.size = PREF.size && SIZES[PREF.size] ? PREF.size : 'medium';
  fromHash();
  if (PREF.sideCollapsed) $('#app').classList.add('side-collapsed');
  S.drawer = innerWidth > 900 && PREF.pfDrawer !== false; // a narrow tab starts with the sheet down S.pftab = PREF.pftab || 't';
  let theme = null; try { theme = (JSON.parse(localStorage.getItem('signoff.v1.settings') || '{}') || {}).theme; } catch (e) { /* storage off */ }
  setTheme(theme === 'dark' || theme === 'light' ? theme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  setSize(S.size);
  renderBenches();
  toHash();
  render();
  requestAnimationFrame(loop);
  window.PLUMB_LAB = { S, P, sim, RINGS }; // for poking from the console
})();
